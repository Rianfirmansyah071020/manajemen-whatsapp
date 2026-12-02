const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode');
const wweb = require('whatsapp-web.js');
const { Client, LocalAuth, MessageMedia, Location, Poll } = wweb;
const db = require('../config/db');
const QueueService = require('./QueueService');
const WebhookService = require('./WebhookService');
const MessageComposer = require('./MessageComposerService');
const { appendFileLog } = require('../utils/logger');
const mediaStore = require('../utils/mediaStore');

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{2,64}$/;
const MAX_INBOUND_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_OUTBOUND_MEDIA_FETCH_BYTES = 25 * 1024 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveExecutablePath() {
  const configured = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (configured && fs.existsSync(configured)) {
    return configured;
  }

  try {
    const puppeteer = require('puppeteer');
    const bundled = puppeteer.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fallback to OS browser discovery when bundled Chromium is absent.
  }

  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

function normalizePhoneDigits(raw) {
  let digits = String(raw || '').replace(/[^\d]/g, '');
  if (digits.startsWith('0')) {
    digits = `62${digits.slice(1)}`;
  }
  return digits;
}

class SessionManager {
  constructor() {
    this.io = null;
    this.clients = new Map();
    this.states = new Map();
    this.initLocks = new Map();
    this.sessionGenerations = new Map();
    this.reconnectTimers = new Map();
    this.autoReplyCooldowns = new Map();
    this.numberIdCache = new Map();
    this.lidPhoneCache = new Map();
    this.gatewaySentWaIds = new Map();
    this.inFlightInboundWaIds = new Set();
    this.activeOutboundSends = new Map();
    this.shuttingDown = false;
  }

  _bumpGeneration(sessionId) {
    const next = (this.sessionGenerations.get(sessionId) || 0) + 1;
    this.sessionGenerations.set(sessionId, next);
    return next;
  }

  _isCurrentGeneration(sessionId, expectedGen) {
    return (this.sessionGenerations.get(sessionId) || 0) === expectedGen;
  }

  _trackGatewaySentWaId(waMessageId) {
    if (!waMessageId) return;
    const now = Date.now();
    if (this.gatewaySentWaIds.size > 2000) {
      for (const [id, exp] of this.gatewaySentWaIds.entries()) {
        if (exp <= now) this.gatewaySentWaIds.delete(id);
      }
      if (this.gatewaySentWaIds.size > 2000) {
        this.gatewaySentWaIds.clear();
      }
    }
    this.gatewaySentWaIds.set(waMessageId, now + 5 * 60 * 1000);
  }

  setSocketIO(io) {
    this.io = io;
    QueueService.setSocketIO(io);
    WebhookService.setSocketIO(io);
  }

  isValidSessionId(sessionId) {
    return typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId);
  }

  getAuthBasePath() {
    return path.resolve(process.env.WA_AUTH_PATH || './.wwebjs_auth');
  }

  getState(sessionId) {
    return (
      this.states.get(sessionId) || {
        status: 'disconnected',
        qrDataUrl: null,
        loadingPercent: 0,
        qrRetries: 0,
        reconnectAttempts: 0,
        lastError: null,
        manualStop: false,
      }
    );
  }

  _setState(sessionId, patch) {
    const prev = this.getState(sessionId);
    const next = { ...prev, ...patch };
    this.states.set(sessionId, next);
    return next;
  }

  _emit(eventName, payload) {
    if (this.io) {
      this.io.emit(eventName, payload);
    }
  }

  _emitLog(sessionId, level, message, extra = {}) {
    appendFileLog(level, `[${sessionId}] ${message}`);
    this._emit('session:log', {
      session_id: sessionId,
      level,
      message,
      timestamp: new Date().toISOString(),
      ...extra,
    });
  }

  _emitStatus(sessionId, status, extra = {}) {
    const session = db.getSessionById(sessionId);
    const state = this.getState(sessionId);
    this._emit('session:status', {
      session_id: sessionId,
      status,
      phone_number: session?.phone_number || null,
      account_name: session?.account_name || null,
      category: session?.category || null,
      messages_sent: session?.messages_sent || 0,
      last_active: session?.last_active || null,
      loadingPercent: state.loadingPercent || 0,
      lastError: state.lastError || null,
      hasQr: Boolean(state.qrDataUrl),
      ...extra,
    });
  }

  _clearReconnectTimer(sessionId) {
    const timer = this.reconnectTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(sessionId);
    }
  }

  async _buildMessageMedia(spec = {}) {
    const rawUrl = spec.mediaUrl || (spec.url && !String(spec.url).startsWith('local://') ? spec.url : null);
    const rawRef = spec.mediaRef || (spec.url && String(spec.url).startsWith('local://') ? spec.url : null);
    const rawBase64 = spec.mediaBase64 || spec.base64;

    if (rawUrl) {
      try {
        const fetched = await WebhookService._fetchBufferWithSsrfGuard(rawUrl, {
          maxBytes: MAX_OUTBOUND_MEDIA_FETCH_BYTES,
          timeoutMs: 20000,
        });
        const guessedMime =
          spec.mimetype ||
          fetched.mimetype ||
          mediaStore.inferMimeFromFilename(spec.filename || rawUrl) ||
          'application/octet-stream';
        return new MessageMedia(
          guessedMime,
          fetched.buffer.toString('base64'),
          spec.filename || 'attachment'
        );
      } catch (fetchErr) {
        if (fetchErr?.nonRetryable === undefined && /diblokir|tidak diizinkan|valid/i.test(fetchErr?.message || '')) {
          fetchErr.nonRetryable = true;
        }
        throw fetchErr;
      }
    }
    if (rawRef) {
      const resolvedPath = mediaStore.resolveLocalMediaPath(rawRef);
      if (!resolvedPath) {
        const err = new Error('File media lampiran sudah kedaluwarsa atau tidak ditemukan');
        err.nonRetryable = true;
        throw err;
      }
      const buffer = await fs.promises.readFile(resolvedPath);
      return new MessageMedia(
        spec.mimetype || 'application/octet-stream',
        buffer.toString('base64'),
        spec.filename || path.basename(resolvedPath)
      );
    }
    if (rawBase64 && spec.mimetype) {
      return new MessageMedia(spec.mimetype, rawBase64, spec.filename || 'attachment');
    }
    return null;
  }

  _collectMediaSpecs(payload = {}) {
    if (Array.isArray(payload.mediaItems) && payload.mediaItems.length > 0) {
      return payload.mediaItems;
    }
    if (payload.mediaUrl || payload.mediaRef || (payload.mediaBase64 && payload.mimetype)) {
      return [
        {
          mediaUrl: payload.mediaUrl,
          mediaRef: payload.mediaRef,
          mediaBase64: payload.mediaBase64,
          mimetype: payload.mimetype,
          filename: payload.filename,
        },
      ];
    }
    return [];
  }

  async _destroyClientInstance(sessionId, targetClient = null) {
    const client = targetClient || this.clients.get(sessionId);
    if (!client) return;

    if (!targetClient || this.clients.get(sessionId) === client) {
      this.clients.delete(sessionId);
    }
    try {
      client.removeAllListeners();
    } catch {
      // Ignore listener teardown errors.
    }

    // Reject on timeout so the catch block always forces SIGKILL on hung Chromium processes.
    try {
      await Promise.race([
        client.destroy(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Destroy timeout')), 6000)),
      ]);
    } catch {
      try {
        const proc = client.pupBrowser?.process();
        if (proc && !proc.killed) {
          proc.kill('SIGKILL');
        }
      } catch {
        // Ignore forced process kill failures.
      }
    }
  }

  async _removeAuthDirectory(sessionId) {
    const targetDir = path.join(this.getAuthBasePath(), `session-${sessionId}`);
    if (!fs.existsSync(targetDir)) return;

    // Brief retry handles Windows EBUSY locks right after Chromium terminates.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fs.promises.rm(targetDir, { recursive: true, force: true });
        return;
      } catch {
        await sleep(350 * (attempt + 1));
      }
    }
  }

  _cleanStaleBrowserLocks(sessionId) {
    const sessionDir = path.join(this.getAuthBasePath(), `session-${sessionId}`);
    if (!fs.existsSync(sessionDir)) return 0;

    let cleaned = 0;
    const lockNames = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
    for (const dir of [sessionDir, path.join(sessionDir, 'Default')]) {
      if (!fs.existsSync(dir)) continue;
      for (const lockName of lockNames) {
        const lockPath = path.join(dir, lockName);
        try {
          if (fs.existsSync(lockPath)) {
            fs.unlinkSync(lockPath);
            cleaned += 1;
          }
        } catch {
          // Ignore EBUSY when another active browser legitimately owns the lock.
        }
      }
    }
    return cleaned;
  }

  async _getCachedNumberId(sessionId, client, digits) {
    const cacheKey = `${sessionId}:${digits}`;
    const now = Date.now();
    const cached = this.numberIdCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { _serialized: cached.serialized };
    }

    const numberId = await client.getNumberId(digits);
    if (numberId && numberId._serialized) {
      if (this.numberIdCache.size >= 2000) {
        const firstKey = this.numberIdCache.keys().next().value;
        if (firstKey) this.numberIdCache.delete(firstKey);
      }
      this.numberIdCache.set(cacheKey, {
        serialized: numberId._serialized,
        expiresAt: now + 15 * 60 * 1000,
      });
    }
    return numberId;
  }

  _createWhatsAppClient(sessionId) {
    const executablePath = resolveExecutablePath();
    return new Client({
      authStrategy: new LocalAuth({
        clientId: sessionId,
        dataPath: this.getAuthBasePath(),
      }),
      puppeteer: {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-accelerated-2d-canvas',
          '--no-first-run',
          '--no-zygote',
          '--disable-gpu',
          '--disable-extensions',
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--mute-audio',
          '--js-flags=--max-old-space-size=256',
        ],
      },
    });
  }

  async _resolvePhoneFromJid(client, jid) {
    const raw = String(jid || '').trim();
    if (!raw) return '';
    if (!raw.endsWith('@lid')) {
      return normalizePhoneDigits(raw.split('@')[0]);
    }
    const cached = this.lidPhoneCache.get(raw);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.phone;
    }
    try {
      if (client && typeof client.getContactLidAndPhone === 'function') {
        const mappings = await Promise.race([
          client.getContactLidAndPhone([raw]),
          new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
        ]);
        const entry = Array.isArray(mappings) ? mappings[0] : null;
        const pn = entry?.pn ? normalizePhoneDigits(String(entry.pn).split('@')[0]) : '';
        if (pn.length >= 8 && pn.length <= 16) {
          if (this.lidPhoneCache.size >= 2000) this.lidPhoneCache.clear();
          this.lidPhoneCache.set(raw, { phone: pn, expiresAt: Date.now() + 30 * 60 * 1000 });
          return pn;
        }
      }
      if (client && typeof client.getContactById === 'function') {
        const contact = await Promise.race([
          client.getContactById(raw),
          new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
        ]);
        const pn = normalizePhoneDigits(contact?.number || contact?.phoneNumber || '');
        if (pn.length >= 8 && pn.length <= 16) {
          if (this.lidPhoneCache.size >= 2000) this.lidPhoneCache.clear();
          this.lidPhoneCache.set(raw, { phone: pn, expiresAt: Date.now() + 30 * 60 * 1000 });
          return pn;
        }
      }
    } catch {
      // Fallback gracefully when LID resolution is unsupported.
    }
    return '';
  }

  _formatInboundPreview(msg) {
    if (!msg) return '';
    if (msg.body) return msg.body;
    if (msg.type === 'location' && msg.location) {
      const label = msg.location.description || msg.location.name || msg.location.address || '';
      const coords =
        msg.location.latitude !== undefined && msg.location.longitude !== undefined
          ? `${msg.location.latitude},${msg.location.longitude}`
          : '';
      return `[Lokasi${label ? `: ${label}` : ''}${coords ? ` (${coords})` : ''}]`;
    }
    if (msg.type === 'vcard' || msg.type === 'multi_vcard') {
      const count = Array.isArray(msg.vCards) ? msg.vCards.length : 1;
      return `[Kontak vCard${count > 1 ? ` (${count})` : ''}]`;
    }
    if (msg.type === 'poll_creation') {
      const title = msg.pollName || msg._data?.pollName || '';
      return `[Polling${title ? `: ${title}` : ''}]`;
    }
    if (msg.hasMedia) {
      return `[Media: ${msg.type || 'file'}]`;
    }
    return msg.type ? `[${msg.type}]` : '';
  }

  _bindClientEvents(sessionId, client, expectedGen = null) {
    const gen = expectedGen ?? (this.sessionGenerations.get(sessionId) || 0);
    const maxQrRetries = Number(process.env.MAX_QR_RETRIES ?? 8);
    const maxReconnectRetries = Number(process.env.MAX_RECONNECT_RETRIES ?? 3);
    let pupDisconnectBound = false;

    const bindPupDisconnect = () => {
      if (
        pupDisconnectBound ||
        !client.pupBrowser ||
        typeof client.pupBrowser.once !== 'function'
      ) {
        return;
      }
      pupDisconnectBound = true;
      client.pupBrowser.once('disconnected', () => {
        if (!this._isCurrentGeneration(sessionId, gen)) return;
        const st = this.getState(sessionId);
        if (st.manualStop || this.shuttingDown || this.clients.get(sessionId) !== client) return;
        this._emitLog(
          sessionId,
          'warn',
          'Proses browser Chromium terhenti mendadak; memulihkan sesi...'
        );
        client.emit('disconnected', 'BROWSER_CRASH');
      });
    };

    client.on('qr', async (qr) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      bindPupDisconnect();
      const state = this.getState(sessionId);
      const nextRetries = (state.qrRetries || 0) + 1;

      if (maxQrRetries > 0 && nextRetries > maxQrRetries) {
        this._setState(sessionId, {
          status: 'qr_timeout',
          qrDataUrl: null,
          qrRetries: nextRetries,
          lastError: 'QR tidak dipindai hingga batas percobaan',
          manualStop: true,
        });
        db.updateSessionStatus(sessionId, 'qr_timeout');
        this._emitStatus(sessionId, 'qr_timeout');
        this._emitLog(
          sessionId,
          'warn',
          'Batas refresh QR tercapai. Browser dihentikan untuk menghemat memori.'
        );
        await this._destroyClientInstance(sessionId, client);
        return;
      }

      try {
        const qrDataUrl = await qrcode.toDataURL(qr, { width: 320, margin: 2 });
        if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
          return;
        }
        const qrIntervalSeconds = 20;
        const expiresAt = new Date(Date.now() + qrIntervalSeconds * 1000).toISOString();
        this._setState(sessionId, {
          status: 'qr_ready',
          qrDataUrl,
          qrRetries: nextRetries,
          qrMaxAttempts: maxQrRetries,
          qrExpiresAt: expiresAt,
          lastError: null,
        });
        const session = db.updateSessionStatus(sessionId, 'qr_ready');
        this._emit('session:qr', {
          session_id: sessionId,
          qrDataUrl,
          attempt: nextRetries,
          maxAttempts: maxQrRetries,
          qrIntervalSeconds,
          expiresAt,
        });
        this._emitStatus(sessionId, 'qr_ready', {
          qrAttempt: nextRetries,
          qrMaxAttempts: maxQrRetries,
          qrExpiresAt: expiresAt,
        });
        this._emitLog(sessionId, 'info', `QR Code siap dipindai (percobaan ${nextRetries})`);
        WebhookService.dispatch(session, 'session.qr', { attempt: nextRetries, expiresAt }).catch(() => {});
      } catch (err) {
        this._emitLog(sessionId, 'error', `Gagal membuat QR Code: ${err.message}`);
      }
    });

    client.on('loading_screen', (percent, message) => {
      if (!this._isCurrentGeneration(sessionId, gen)) return;
      bindPupDisconnect();
      const pct = Number(percent) || 0;
      this._setState(sessionId, { loadingPercent: pct });
      this._emit('session:loading', {
        session_id: sessionId,
        percent: pct,
        message: message || 'Memuat data WhatsApp',
      });
    });

    client.on('authenticated', () => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      bindPupDisconnect();
      this._setState(sessionId, {
        status: 'authenticated',
        qrDataUrl: null,
        qrRetries: 0,
        lastError: null,
      });
      const session = db.updateSessionStatus(sessionId, 'authenticated');
      this._emitStatus(sessionId, 'authenticated');
      this._emitLog(sessionId, 'info', 'Autentikasi berhasil, sinkronisasi sesi dimulai');
      WebhookService.dispatch(session, 'session.authenticated', {}).catch(() => {});
    });

    client.on('auth_failure', async (msg) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const reason = msg || 'Autentikasi gagal';
      this._setState(sessionId, {
        status: 'auth_failed',
        qrDataUrl: null,
        lastError: reason,
        manualStop: true,
      });
      const session = db.updateSessionStatus(sessionId, 'auth_failed');
      this._emitStatus(sessionId, 'auth_failed');
      this._emitLog(sessionId, 'error', `Autentikasi gagal: ${reason}`);
      WebhookService.dispatch(session, 'session.auth_failure', { reason }).catch(() => {});
      await this._destroyClientInstance(sessionId, client);
    });

    client.on('ready', () => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const phoneNumber = client.info?.wid?.user || null;
      const pushname = client.info?.pushname || null;
      const platform = client.info?.platform || null;

      this._setState(sessionId, {
        status: 'connected',
        qrDataUrl: null,
        qrExpiresAt: null,
        loadingPercent: 100,
        qrRetries: 0,
        reconnectAttempts: 0,
        lastError: null,
        manualStop: false,
      });

      const session = db.updateSessionStatus(sessionId, 'connected', {
        phone_number: phoneNumber,
        device_platform: platform,
        device_pushname: pushname,
        touchLastActive: true,
      });

      QueueService.ensureSessionQueue(sessionId);
      QueueService.resumeSessionQueue(sessionId, { onlyIfAutoPaused: true }).catch(() => {});
      bindPupDisconnect();
      this._emit('session:ready', {
        session_id: sessionId,
        phone_number: phoneNumber,
        pushname,
        platform,
      });
      this._emitStatus(sessionId, 'connected', { pushname, platform });
      this._emitLog(sessionId, 'success', `Terhubung sebagai ${phoneNumber || sessionId}`);
      WebhookService.dispatch(session, 'session.ready', {
        phone_number: phoneNumber,
        pushname,
        platform,
      }).catch(() => {});

      if (String(process.env.DISABLE_AUTO_HISTORY_SYNC || '').toLowerCase() !== 'true') {
        this.syncSessionHistory(sessionId, { chatLimit: 12, messagesPerChat: 15, silent: true }).catch(() => {});
      }
    });

    client.on('message', async (msg) => {
      if (!msg || msg.from === 'status@broadcast') return;
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }

      const waMessageId = msg.id?._serialized || null;
      if (waMessageId) {
        const flightKey = `${sessionId}:${waMessageId}`;
        if (this.inFlightInboundWaIds.has(flightKey)) return;
        if (typeof db.getMessageLogByWaId === 'function' && db.getMessageLogByWaId(waMessageId, sessionId)) {
          return;
        }
        this.inFlightInboundWaIds.add(flightKey);
      }

      try {
        const session = db.getSessionById(sessionId);
        const isGroup = String(msg.from || '').endsWith('@g.us');
        const contentPreview = this._formatInboundPreview(msg);
        const declaredSize = Number(msg._data?.size || 0);

        let storedMedia = null;
        if (
          msg.hasMedia &&
          typeof msg.downloadMedia === 'function' &&
          (declaredSize === 0 || declaredSize <= MAX_INBOUND_MEDIA_BYTES)
        ) {
          try {
            const media = await Promise.race([
              msg.downloadMedia(),
              new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
            ]);
            if (media && media.data) {
              const rawBytesEstimate = Math.floor((media.data.length * 3) / 4);
              if (rawBytesEstimate <= MAX_INBOUND_MEDIA_BYTES) {
                storedMedia = await mediaStore.storeBase64MediaAsync({
                  base64: media.data,
                  mimetype: media.mimetype || 'application/octet-stream',
                  filename: media.filename || `inbound_${msg.type || 'file'}`,
                  subdir: 'inbound',
                });
              }
            }
          } catch {
            // Keep placeholder log entry if inbound media download fails.
          }
        }

        if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return;
        if (waMessageId && typeof db.getMessageLogByWaId === 'function' && db.getMessageLogByWaId(waMessageId, sessionId)) {
          return;
        }

        let quotedWaId = null;
        if (msg.hasQuotedMsg && typeof msg.getQuotedMessage === 'function') {
          try {
            const quotedMsg = await Promise.race([
              msg.getQuotedMessage(),
              new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
            ]);
            quotedWaId = quotedMsg?.id?._serialized || null;
          } catch {}
        }

        const resolvedPhone = isGroup ? '' : await this._resolvePhoneFromJid(client, msg.from);
        const storedTarget = !isGroup && resolvedPhone ? resolvedPhone : msg.from;
        const logEntry = db.createMessageLog({
          session_id: sessionId,
          direction: 'inbound',
          target_number: storedTarget,
          sender_jid: msg.author || (!isGroup && resolvedPhone && resolvedPhone !== msg.from ? msg.from : null),
          message_type: msg.type || 'text',
          content: contentPreview,
          media_url: storedMedia?.mediaRef || null,
          media_mime: storedMedia?.mimetype || null,
          media_filename: storedMedia?.filename || null,
          quoted_message_id: quotedWaId,
          status: 'received',
          wa_message_id: waMessageId,
        });
        db.touchSessionActivity(sessionId);

        this._emit('message:received', logEntry);
        this._emitLog(
          sessionId,
          'info',
          `Pesan masuk dari ${resolvedPhone || msg.from}: ${String(contentPreview).slice(0, 80)}`
        );

        if (session) {
          WebhookService.dispatch(session, 'message.received', {
            id: waMessageId,
            logId: logEntry.id,
            from: msg.from,
            resolvedPhone: resolvedPhone || null,
            author: msg.author || null,
            isGroup,
            notifyName: msg._data?.notifyName || null,
            body: msg.body || '',
            preview: contentPreview,
            type: msg.type || 'chat',
            hasMedia: Boolean(msg.hasMedia),
            hasQuotedMsg: Boolean(msg.hasQuotedMsg),
            quotedMessageId: quotedWaId,
            mediaMime: storedMedia?.mimetype || null,
            mediaRef: storedMedia?.mediaRef || null,
            mediaUrl: storedMedia?.mediaRef ? `/api/messages/media/${logEntry.id}` : null,
            timestamp: msg.timestamp,
          }).catch(() => {});
        }

        if (!isGroup && !msg.fromMe && msg.body) {
          this._handleInboundAutomation(sessionId, msg.from, msg.body, { resolvedPhone }).catch(() => {});
        }
      } finally {
        if (waMessageId) {
          this.inFlightInboundWaIds.delete(`${sessionId}:${waMessageId}`);
        }
      }
    });

    client.on('message_create', async (msg) => {
      if (!msg || !msg.fromMe) return;
      if (msg.from === 'status@broadcast' || msg.to === 'status@broadcast') return;
      if (!this._isCurrentGeneration(sessionId, gen)) return;

      const waMessageId = msg.id?._serialized || null;
      // Wait slightly (and while a gateway send is actively in-flight) so sendMessage registers waMessageId first.
      await sleep(180);
      for (let waitPass = 0; waitPass < 6; waitPass += 1) {
        if ((this.activeOutboundSends.get(sessionId) || 0) <= 0) break;
        await sleep(120);
      }
      if (
        this.shuttingDown ||
        !this._isCurrentGeneration(sessionId, gen) ||
        (typeof db.isDbOpen === 'function' && !db.isDbOpen())
      ) {
        return;
      }

      if (waMessageId) {
        if (this.gatewaySentWaIds.has(waMessageId)) return;
        if (typeof db.getMessageLogByWaId === 'function' && db.getMessageLogByWaId(waMessageId, sessionId)) {
          return;
        }
      }

      const targetJid = msg.to || msg.from;
      if (!targetJid || targetJid === 'status@broadcast') return;

      const logEntry = db.createMessageLog({
        session_id: sessionId,
        direction: 'outbound',
        target_number: targetJid,
        sender_jid: null,
        message_type: msg.type || 'text',
        content: this._formatInboundPreview(msg),
        status: 'sent',
        wa_message_id: waMessageId,
        triggered_by: 'phone_sync',
      });
      this._emit('message:status', logEntry);
    });

    client.on('message_ack', (msg, ack) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const ackMap = {
        '1': 'sent',
        '2': 'delivered',
        '3': 'read',
        '4': 'played',
        '-1': 'failed',
      };
      const mapped = ackMap[String(ack)];
      const waMessageId = msg?.id?._serialized;
      if (!mapped || !waMessageId) return;

      const updated = db.updateMessageLogByWaId(waMessageId, mapped, sessionId);
      if (updated) {
        this._emit('message:status', updated);
        const session = db.getSessionById(sessionId);
        if (session) {
          WebhookService.dispatch(session, 'message.ack', {
            id: waMessageId,
            ack: Number(ack),
            status: mapped,
            from: msg?.from || null,
            to: msg?.to || updated.target_number || null,
          }).catch(() => {});
        }
      }
    });

    client.on('message_reaction', (reaction) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const targetWaId = reaction?.msgId?._serialized || reaction?.msgId;
      if (!targetWaId) return;
      const reactorJid = reaction?.senderId || reaction?.id?.participant || '';
      const emoji = reaction?.reaction || '';
      const updated =
        typeof db.updateMessageLogReaction === 'function'
          ? db.updateMessageLogReaction({ waMessageId: targetWaId, sessionId, reactorJid, emoji })
          : null;
      if (updated) {
        this._emit('message:status', updated);
      }
      const session = db.getSessionById(sessionId);
      if (session) {
        WebhookService.dispatch(session, 'message.reaction', {
          id: targetWaId,
          emoji,
          reactor: reactorJid,
        }).catch(() => {});
      }
    });

    client.on('message_revoke_everyone', (_after, revokedMsg) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const waMessageId = revokedMsg?.id?._serialized || _after?.id?._serialized || null;
      if (!waMessageId) return;
      const updated = typeof db.markMessageLogRevoked === 'function' ? db.markMessageLogRevoked(waMessageId, sessionId) : null;
      if (updated) {
        this._emit('message:status', updated);
      }
      const session = db.getSessionById(sessionId);
      if (session) {
        WebhookService.dispatch(session, 'message.revoked', { id: waMessageId, scope: 'everyone' }).catch(() => {});
      }
    });

    client.on('message_revoke_me', (msg) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const waMessageId = msg?.id?._serialized || null;
      if (!waMessageId) return;
      const updated = typeof db.markMessageLogRevoked === 'function' ? db.markMessageLogRevoked(waMessageId, sessionId) : null;
      if (updated) {
        this._emit('message:status', updated);
      }
      const session = db.getSessionById(sessionId);
      if (session) {
        WebhookService.dispatch(session, 'message.revoked', {
          id: waMessageId,
          scope: 'me',
          logId: updated?.id || null,
        }).catch(() => {});
      }
    });

    client.on('message_edit', (msg, newBody) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const waMessageId = msg?.id?._serialized || null;
      if (!waMessageId) return;
      const bodyStr = String(newBody ?? msg?.body ?? '');
      const updated =
        typeof db.markMessageLogEdited === 'function'
          ? db.markMessageLogEdited(waMessageId, bodyStr, sessionId)
          : null;
      if (updated) {
        this._emit('message:status', updated);
      }
      const session = db.getSessionById(sessionId);
      if (session) {
        WebhookService.dispatch(session, 'message.edited', {
          id: waMessageId,
          newBody: bodyStr,
          logId: updated?.id || null,
        }).catch(() => {});
      }
    });

    client.on('vote_update', (vote) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const payload = {
        parentMessageId: vote?.parentMessage?.id?._serialized || null,
        voter: vote?.voter || null,
        selectedOptions: Array.isArray(vote?.selectedOptions) ? vote.selectedOptions : [],
        interactedAtTs: vote?.interactedAtTs || null,
      };
      this._emit('poll:vote', { session_id: sessionId, ...payload });
      const session = db.getSessionById(sessionId);
      if (session) {
        WebhookService.dispatch(session, 'poll.vote', payload).catch(() => {});
      }
    });

    client.on('change_state', (waState) => {
      if (!this._isCurrentGeneration(sessionId, gen)) return;
      this._emit('session:state', { session_id: sessionId, waState });
    });

    client.on('call', (call) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      const session = db.getSessionById(sessionId);
      if (session) {
        WebhookService.dispatch(session, 'call.incoming', {
          id: call?.id || null,
          from: call?.from || null,
          isVideo: Boolean(call?.isVideo),
          isGroup: Boolean(call?.isGroup),
          timestamp: call?.timestamp || null,
        }).catch(() => {});
      }
    });

    client.on('disconnected', async (reason) => {
      if (!this._isCurrentGeneration(sessionId, gen)) return;
      const initialState = this.getState(sessionId);
      if (initialState.manualStop || this.shuttingDown) {
        return;
      }

      await this._destroyClientInstance(sessionId, client);
      const state = this.getState(sessionId);
      if (
        !this._isCurrentGeneration(sessionId, gen) ||
        state.manualStop ||
        this.shuttingDown ||
        (typeof db.isDbOpen === 'function' && !db.isDbOpen())
      ) {
        return;
      }

      const reasonStr = String(reason || 'UNKNOWN');
      const isLogout = reasonStr.toUpperCase() === 'LOGOUT';
      const nextStatus = isLogout ? 'logged_out' : 'disconnected';

      QueueService.pauseSessionQueue(sessionId, { auto: true }).catch(() => {});

      this._setState(sessionId, {
        status: nextStatus,
        qrDataUrl: null,
        qrExpiresAt: null,
        lastError: reasonStr,
      });
      const session = db.updateSessionStatus(sessionId, nextStatus);
      this._emitStatus(sessionId, nextStatus);
      this._emitLog(sessionId, 'warn', `Sesi terputus: ${reasonStr}`);
      WebhookService.dispatch(session, 'session.disconnected', { reason: reasonStr }).catch(
        () => {}
      );

      if (!isLogout && (state.reconnectAttempts || 0) < maxReconnectRetries) {
        this._scheduleReconnect(sessionId, gen, maxReconnectRetries);
      }
    });
  }

  _scheduleReconnect(sessionId, expectedGen, maxReconnectRetries = Number(process.env.MAX_RECONNECT_RETRIES ?? 3)) {
    const state = this.getState(sessionId);
    const currentAttempts = state.reconnectAttempts || 0;
    if (currentAttempts >= maxReconnectRetries) return false;
    const nextAttempt = currentAttempts + 1;
    this._setState(sessionId, { reconnectAttempts: nextAttempt });
    const baseBackoff = Math.min(5000 * (2 ** (nextAttempt - 1)), 60000);
    const backoffMs = baseBackoff + Math.floor(Math.random() * 1200);
    this._emitLog(
      sessionId,
      'info',
      `Menjadwalkan sambung ulang (${nextAttempt}/${maxReconnectRetries}) dalam ${backoffMs}ms`
    );
    this._clearReconnectTimer(sessionId);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(sessionId);
      if (!this.shuttingDown && this._isCurrentGeneration(sessionId, expectedGen)) {
        this.startSession(sessionId, { isAutoReconnect: true }).catch(() => {});
      }
    }, backoffMs);
    this.reconnectTimers.set(sessionId, timer);
    return true;
  }

  async _handleInboundAutomation(sessionId, fromJid, rawBody, { resolvedPhone = null } = {}) {
    const text = String(rawBody || '').trim();
    if (!text) return null;

    const rawPrefix = String(fromJid || '').split('@')[0];
    const isLid = String(fromJid || '').endsWith('@lid');
    const phone = resolvedPhone || (isLid ? '' : normalizePhoneDigits(rawPrefix));

    const autoOptOut = db.getGatewaySetting('auto_optout_enabled', 'true') === 'true';
    if (autoOptOut) {
      const keywords = String(db.getGatewaySetting('auto_optout_keywords', 'STOP,BERHENTI,UNSUB,UNSUBSCRIBE'))
        .split(',')
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean);
      const upper = text.toUpperCase();
      if (keywords.includes(upper)) {
        if (phone && phone.length >= 8 && phone.length <= 16) {
          const existing = db.getSessionContactByPhone(sessionId, phone);
          if (existing) {
            db.setContactOptOutByPhone(sessionId, phone, true);
          } else {
            db.upsertSessionContact({
              session_id: sessionId,
              phone_number: phone,
              is_opted_out: true,
              source: 'auto_optout',
            });
          }
          this._emitLog(sessionId, 'info', `Kontak ${phone} ditandai opt-out (${upper})`);
          const session = db.getSessionById(sessionId);
          WebhookService.dispatch(session, 'contact.opted_out', { phone_number: phone, keyword: upper }).catch(() => {});
          return { optedOut: true, phone };
        }
      }
    }

    return this._handleAutoReply(sessionId, fromJid, text, { resolvedPhone: phone });
  }

  async _handleAutoReply(sessionId, fromJid, rawBody, { resolvedPhone = null } = {}) {
    const text = String(rawBody || '').trim();
    if (!text) return null;

    const rules = db.getActiveAutoReplies(sessionId);
    if (!rules || rules.length === 0) return null;

    const isLid = String(fromJid || '').endsWith('@lid');
    const phone = resolvedPhone || (isLid ? '' : normalizePhoneDigits(String(fromJid || '').split('@')[0]));
    const lowerBody = text.toLowerCase();
    const nowMs = Date.now();

    const matched = rules.find((rule) => {
      const kw = String(rule.keyword || '').trim().toLowerCase();
      if (!kw) return false;
      const matches = rule.match_type === 'exact' ? lowerBody === kw : lowerBody.includes(kw);
      if (!matches) return false;

      if (rule.active_start && rule.active_end) {
        if (!MessageComposer.isWithinActiveWindow(rule.active_start, rule.active_end)) {
          return false;
        }
      }

      const cooldownSec = Number(rule.cooldown_seconds || 0);
      if (cooldownSec > 0) {
        const key = `${sessionId}:${phone || fromJid}:${rule.id}`;
        let lastMs = this.autoReplyCooldowns.get(key) || 0;
        if (!lastMs && typeof db.getAutoReplyCooldown === 'function') {
          lastMs = db.getAutoReplyCooldown(key, nowMs);
          if (lastMs) this.autoReplyCooldowns.set(key, lastMs);
        }
        if (nowMs - lastMs < cooldownSec * 1000) {
          return false;
        }
      }
      return true;
    });

    if (!matched) return null;

    const session = db.getSessionById(sessionId);
    const contact = phone ? db.getSessionContactByPhone(sessionId, phone) : null;
    const composedReply = MessageComposer.composeMessage({
      body: matched.reply_text,
      variables: {
        nama: contact?.name || '',
        nomor: phone,
        ...(contact?.custom_fields || {}),
      },
      session,
    });

    const hasMedia = Boolean(matched.media_url);
    const isLocalMedia = hasMedia && String(matched.media_url).startsWith('local://');
    const storedTarget = !isLid && phone ? phone : fromJid;
    const logPayload = {
      session_id: sessionId,
      direction: 'outbound',
      target_number: storedTarget,
      message_type: hasMedia ? 'media' : 'text',
      content: composedReply,
      media_url: hasMedia ? matched.media_url : null,
      status: 'queued',
      triggered_by: `autoreply:${matched.id}`,
    };

    let logEntry;
    if (session && typeof db.reserveDailyQuotaAndInsertLogs === 'function') {
      const effectiveDailyLimit = db.getSessionEffectiveDailyLimit(session);
      const resv = db.reserveDailyQuotaAndInsertLogs({
        sessionId,
        dailyLimit: effectiveDailyLimit,
        requestedCount: 1,
        entries: [logPayload],
      });
      if (!resv.ok) {
        this._emitLog(
          sessionId,
          'warn',
          `Auto-reply "${matched.keyword}" dilewati: kuota harian sesi tercapai (${resv.usedToday}/${resv.dailyLimit})`
        );
        return null;
      }
      logEntry = resv.inserted[0];
    } else {
      logEntry = db.createMessageLog(logPayload);
    }

    if (Number(matched.cooldown_seconds || 0) > 0) {
      if (this.autoReplyCooldowns.size > 1500) {
        const expireCutoff = nowMs - 24 * 60 * 60 * 1000;
        for (const [k, ts] of this.autoReplyCooldowns.entries()) {
          if (ts < expireCutoff) this.autoReplyCooldowns.delete(k);
        }
        if (this.autoReplyCooldowns.size > 1500) {
          for (const k of this.autoReplyCooldowns.keys()) {
            this.autoReplyCooldowns.delete(k);
            if (this.autoReplyCooldowns.size <= 1000) break;
          }
        }
      }
      const key = `${sessionId}:${phone || fromJid}:${matched.id}`;
      this.autoReplyCooldowns.set(key, nowMs);
      if (typeof db.setAutoReplyCooldown === 'function') {
        try {
          db.setAutoReplyCooldown(key, nowMs, Number(matched.cooldown_seconds) * 1000);
        } catch {
          // Non-fatal if cooldown persistence fails under shutdown.
        }
      }
    }

    await QueueService.enqueue(sessionId, {
      logId: logEntry.id,
      to: fromJid,
      message: composedReply,
      respectQuietHours: true,
      ...(hasMedia
        ? {
            ...(isLocalMedia
              ? { mediaRef: matched.media_url }
              : { mediaUrl: matched.media_url }),
            caption: composedReply,
          }
        : {}),
    });

    this._emitLog(
      sessionId,
      'info',
      `Auto-reply "${matched.keyword}" membalas ke ${phone || fromJid}`
    );
    return { ruleId: matched.id, logId: logEntry.id };
  }

  async syncSessionContacts(sessionId) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);

    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }

    const contacts = await client.getContacts();
    const byPhone = new Map();
    for (const c of contacts || []) {
      if (!c || c.isGroup || c.isMe || !c.isUser) continue;
      const serializedId = String(c.id?._serialized || '');
      const rawPhone = c.number || c.phoneNumber || (serializedId.endsWith('@lid') ? '' : c.id?.user || '');
      if (!rawPhone) continue;
      const digits = normalizePhoneDigits(rawPhone);
      if (digits.length < 8 || digits.length > 16) continue;
      const label = String(c.name || c.pushname || c.shortName || '').trim();
      if (!byPhone.has(digits)) {
        byPhone.set(digits, { phone_number: digits, name: label });
      }
    }

    const items = Array.from(byPhone.values());
    const result = db.bulkUpsertSessionContacts(sessionId, items, { source: 'whatsapp_sync' });
    this._emitLog(sessionId, 'info', `Sinkronisasi ${result.upserted} kontak WhatsApp selesai`);
    return { syncedCount: result.upserted };
  }

  async syncSessionGroups(sessionId) {
    const groups = await this.getSessionGroups(sessionId);
    const result = db.upsertSessionGroups(sessionId, groups);
    const stored = db.listSessionGroups(sessionId);
    this._emitLog(sessionId, 'info', `Sinkronisasi ${result.upserted} grup WhatsApp selesai`);
    return { syncedCount: result.upserted, groups: stored };
  }

  async getSessionGroups(sessionId) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);

    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }

    const chats = await client.getChats();
    return chats
      .filter((chat) => chat && (chat.isGroup || String(chat.id?._serialized || '').endsWith('@g.us')))
      .map((chat) => ({
        id: chat.id?._serialized || '',
        name: chat.name || 'Grup WhatsApp',
        participantCount: Array.isArray(chat.participants) ? chat.participants.length : 0,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));
  }

  async startSession(sessionId, { isAutoReconnect = false } = {}) {
    if (this.shuttingDown) {
      throw new Error('Server sedang berhenti');
    }
    if (!this.isValidSessionId(sessionId)) {
      throw new Error('Invalid session_id format (allowed: a-z, A-Z, 0-9, _, -)');
    }

    const sessionRecord = db.getSessionById(sessionId);
    if (!sessionRecord) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    if (this.initLocks.has(sessionId)) {
      return this.initLocks.get(sessionId);
    }

    const currentState = this.getState(sessionId);
    if (this.clients.has(sessionId) && currentState.status === 'connected') {
      return sessionRecord;
    }

    const maxActive = Number(process.env.MAX_ACTIVE_SESSIONS || 0);
    if (maxActive > 0 && !this.clients.has(sessionId) && this.clients.size >= maxActive) {
      throw new Error(`Batas maksimum sesi browser aktif (${maxActive}) telah tercapai`);
    }

    this.launchingClients = this.launchingClients || new Map();
    const expectedGen = this._bumpGeneration(sessionId);
    const initPromise = (async () => {
      this._clearReconnectTimer(sessionId);
      const prevLaunch = this.launchingClients.get(sessionId);
      if (prevLaunch) {
        await prevLaunch.catch(() => {});
      }
      await this._destroyClientInstance(sessionId);
      if (!this._isCurrentGeneration(sessionId, expectedGen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return sessionRecord;
      }

      this._setState(sessionId, {
        status: 'connecting',
        qrDataUrl: null,
        loadingPercent: 0,
        qrRetries: 0,
        ...(isAutoReconnect ? {} : { reconnectAttempts: 0 }),
        lastError: null,
        manualStop: false,
      });

      const updated = db.updateSessionStatus(sessionId, 'connecting');
      this._emitStatus(sessionId, 'connecting');
      this._emitLog(sessionId, 'info', 'Memulai instance WhatsApp client');

      this._cleanStaleBrowserLocks(sessionId);
      const client = this._createWhatsAppClient(sessionId);
      if (!this._isCurrentGeneration(sessionId, expectedGen)) {
        return updated;
      }
      this.clients.set(sessionId, client);
      this._bindClientEvents(sessionId, client, expectedGen);

      const launchPromise = client
        .initialize()
        .then(async () => {
          if (!this._isCurrentGeneration(sessionId, expectedGen) || this.shuttingDown) {
            await this._destroyClientInstance(sessionId, client);
          }
        })
        .catch(async (err) => {
          if (!this._isCurrentGeneration(sessionId, expectedGen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
            await this._destroyClientInstance(sessionId, client);
            return;
          }
          this._setState(sessionId, {
            status: 'error',
            qrDataUrl: null,
            lastError: err.message || 'Initialization failed',
          });
          db.updateSessionStatus(sessionId, 'error');
          this._emitStatus(sessionId, 'error');
          this._emitLog(sessionId, 'error', `Gagal inisialisasi browser: ${err.message}`);
          await this._destroyClientInstance(sessionId, client);
          const stAfterFail = this.getState(sessionId);
          if (!this.shuttingDown && !stAfterFail.manualStop) {
            this._scheduleReconnect(sessionId, expectedGen);
          }
        })
        .finally(() => {
          if (this.launchingClients.get(sessionId) === launchPromise) {
            this.launchingClients.delete(sessionId);
          }
        });
      this.launchingClients.set(sessionId, launchPromise);

      return updated;
    })();

    this.initLocks.set(sessionId, initPromise);
    try {
      return await initPromise;
    } finally {
      if (this.initLocks.get(sessionId) === initPromise) {
        this.initLocks.delete(sessionId);
      }
    }
  }

  async logoutSession(sessionId) {
    this._bumpGeneration(sessionId);
    this._clearReconnectTimer(sessionId);
    this._setState(sessionId, {
      status: 'logged_out',
      qrDataUrl: null,
      manualStop: true,
      lastError: null,
    });

    if (this.initLocks.has(sessionId)) {
      await this.initLocks.get(sessionId).catch(() => {});
    }
    if (this.launchingClients?.has(sessionId)) {
      await Promise.race([
        this.launchingClients.get(sessionId).catch(() => {}),
        sleep(3000),
      ]);
    }

    const client = this.clients.get(sessionId);
    if (client) {
      try {
        await Promise.race([
          client.logout(),
          new Promise((resolve) => setTimeout(resolve, 4000)),
        ]);
      } catch {
        // Proceed with forced browser teardown if logout times out.
      }
    }

    await this._destroyClientInstance(sessionId);
    await this._removeAuthDirectory(sessionId);

    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      return null;
    }
    const updated = db.updateSessionStatus(sessionId, 'logged_out', { phone_number: null });
    this._emitStatus(sessionId, 'logged_out');
    this._emitLog(sessionId, 'info', 'Sesi keluar dan kredensial lokal dibersihkan');
    return updated;
  }

  async deleteSession(sessionId) {
    this._bumpGeneration(sessionId);
    this._clearReconnectTimer(sessionId);
    this._setState(sessionId, { manualStop: true, qrDataUrl: null });

    if (this.initLocks.has(sessionId)) {
      await this.initLocks.get(sessionId).catch(() => {});
    }
    if (this.launchingClients?.has(sessionId)) {
      await Promise.race([
        this.launchingClients.get(sessionId).catch(() => {}),
        sleep(3000),
      ]);
    }

    await QueueService.removeSessionQueue(sessionId, { obliterate: true });
    await this._destroyClientInstance(sessionId);
    await this._removeAuthDirectory(sessionId);

    this.states.delete(sessionId);
    this.sessionGenerations.delete(sessionId);
    this.activeOutboundSends.delete(sessionId);
    for (const k of Array.from(this.numberIdCache.keys())) {
      if (k.startsWith(`${sessionId}:`)) this.numberIdCache.delete(k);
    }
    for (const k of Array.from(this.autoReplyCooldowns.keys())) {
      if (k.startsWith(`${sessionId}:`)) this.autoReplyCooldowns.delete(k);
    }
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      return false;
    }
    const sessionMediaRefs =
      typeof db.getSessionLocalMediaRefs === 'function' ? db.getSessionLocalMediaRefs(sessionId) : [];
    const deleted = db.deleteSessionById(sessionId);
    if (deleted && sessionMediaRefs.length > 0) {
      const orphanRefs = sessionMediaRefs.filter(
        (ref) => typeof db.isLocalMediaRefReferencedAnywhere !== 'function' || !db.isLocalMediaRefReferencedAnywhere(ref)
      );
      if (orphanRefs.length > 0) {
        mediaStore.deleteLocalMediaFiles(orphanRefs, null, { allowSubdirs: ['outbound', 'inbound'] });
      }
    }
    this._emit('session:deleted', { session_id: sessionId });
    return deleted;
  }

  async restoreAllSessions() {
    const restorable = db.getRestorableSessions();
    if (restorable.length === 0) {
      this._emitLog('system', 'info', 'Tidak ada sesi tersimpan untuk dipulihkan');
      return { restoredCount: 0 };
    }

    const delayMs = Number(process.env.SESSION_RESTORE_DELAY_MS ?? 4000);
    this._emitLog(
      'system',
      'info',
      `Memulihkan ${restorable.length} sesi secara bertahap (jeda ${delayMs}ms per sesi)`
    );

    let count = 0;
    for (let i = 0; i < restorable.length; i += 1) {
      if (this.shuttingDown) break;
      const session = restorable[i];
      try {
        await this.startSession(session.session_id);
        count += 1;
      } catch (err) {
        this._emitLog(session.session_id, 'error', `Gagal restore sesi: ${err.message}`);
      }

      if (i < restorable.length - 1 && delayMs > 0 && !this.shuttingDown) {
        await sleep(delayMs);
      }
    }

    return { restoredCount: count };
  }

  async _resolveRecipientChatId(sessionId, client, rawTo) {
    let chatId = String(rawTo || '').trim();
    let resolvedDigits = '';
    if (!chatId.includes('@')) {
      const digits = normalizePhoneDigits(chatId);
      if (digits.length < 8 || digits.length > 16) {
        const err = new Error(`Format nomor tujuan tidak valid: ${rawTo}`);
        err.nonRetryable = true;
        throw err;
      }

      const numberId = await this._getCachedNumberId(sessionId, client, digits);
      if (!numberId) {
        const err = new Error(`Nomor ${digits} tidak terdaftar di WhatsApp`);
        err.nonRetryable = true;
        throw err;
      }
      resolvedDigits = digits;
      chatId = numberId._serialized;
    }
    return { chatId, resolvedDigits };
  }

  async sendMessage(sessionId, payload) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);

    if (!client || state.status !== 'connected') {
      const err = new Error(`Session "${sessionId}" belum terhubung (status: ${state.status})`);
      err.nonRetryable = state.status === 'logged_out' || state.status === 'auth_failed';
      throw err;
    }

    const rawTo = String(payload.to || '').trim();
    if (!rawTo) {
      const err = new Error('Target nomor tujuan kosong');
      err.nonRetryable = true;
      throw err;
    }

    const { chatId, resolvedDigits } = await this._resolveRecipientChatId(sessionId, client, rawTo);

    const previewText = payload.caption || payload.message || payload.text || '';
    const typingEnabled =
      payload.simulateTyping !== false &&
      (payload.simulateTyping === true ||
        db.getGatewaySetting('typing_simulation_enabled', 'true') === 'true');
    if (typingEnabled && previewText && typeof client.getChatById === 'function') {
      const typingMs =
        typeof payload.typingMs === 'number'
          ? payload.typingMs
          : MessageComposer.computeTypingDelayMs(previewText);
      if (typingMs > 0) {
        try {
          const chat = await client.getChatById(chatId);
          if (chat && typeof chat.sendStateTyping === 'function') {
            await chat.sendStateTyping();
            await sleep(typingMs);
            if (typeof chat.clearState === 'function') {
              await chat.clearState().catch(() => {});
            }
          }
        } catch {
          // Typing simulation is best-effort so chat initialization gaps never block sending.
        }
      }
    }

    let sentMsg;
    const sentIds = [];
    const existingLog =
      payload.logId && (typeof db.isDbOpen !== 'function' || db.isDbOpen())
        ? db.getMessageLogById(payload.logId)
        : null;
    const alreadySentMediaIds = Array.isArray(existingLog?.media_ids) ? existingLog.media_ids : [];
    const baseSendOptions = {};
    if (payload.quotedMessageId) baseSendOptions.quotedMessageId = String(payload.quotedMessageId);
    if (Array.isArray(payload.mentions) && payload.mentions.length > 0) {
      baseSendOptions.mentions = payload.mentions
        .map((m) => String(m || '').trim())
        .filter(Boolean)
        .map((m) => (m.includes('@') ? m : `${normalizePhoneDigits(m)}@c.us`));
    }
    if (typeof payload.sendSeen === 'boolean') baseSendOptions.sendSeen = payload.sendSeen;
    if (payload.sendAudioAsVoice === true) baseSendOptions.sendAudioAsVoice = true;
    if (payload.sendMediaAsDocument === true) baseSendOptions.sendMediaAsDocument = true;
    if (payload.sendMediaAsSticker === true) baseSendOptions.sendMediaAsSticker = true;

    const recordSentMsg = (msgRes) => {
      if (!sentMsg) sentMsg = msgRes;
      const serialized = msgRes?.id?._serialized;
      if (serialized) {
        sentIds.push(serialized);
        this._trackGatewaySentWaId(serialized);
      }
    };

    this.activeOutboundSends.set(sessionId, (this.activeOutboundSends.get(sessionId) || 0) + 1);
    try {
      const mediaSpecs = this._collectMediaSpecs(payload);
      if (mediaSpecs.length > 0) {
        const sharedCaption = payload.caption || payload.message || '';
        const resumeIdx =
          alreadySentMediaIds.length > 0 && alreadySentMediaIds.length < mediaSpecs.length
            ? alreadySentMediaIds.length
            : 0;
        if (resumeIdx > 0) {
          for (const prevId of alreadySentMediaIds) sentIds.push(prevId);
        }
        for (let i = resumeIdx; i < mediaSpecs.length; i += 1) {
          const spec = mediaSpecs[i];
          const media = await this._buildMessageMedia(spec);
          if (!media) {
            const err = new Error('Lampiran media tidak valid atau kosong');
            err.nonRetryable = true;
            throw err;
          }
          const itemCaption = spec.caption !== undefined ? spec.caption : i === 0 ? sharedCaption : '';
          const msgRes = await client.sendMessage(chatId, media, {
            ...baseSendOptions,
            caption: itemCaption,
          });
          recordSentMsg(msgRes);
          if (i < mediaSpecs.length - 1) {
            await sleep(350);
          }
        }
      } else if (
        payload.contact &&
        (payload.contact.vcard || (payload.contact.name && payload.contact.phone))
      ) {
        let vcardText = String(payload.contact.vcard || '').trim();
        if (!vcardText) {
          const cleanName = String(payload.contact.name).replace(/[\r\n]/g, ' ').trim();
          const cleanPhone = normalizePhoneDigits(payload.contact.phone);
          vcardText = [
            'BEGIN:VCARD',
            'VERSION:3.0',
            `FN:${cleanName}`,
            `TEL;type=CELL;type=VOICE;waid=${cleanPhone}:+${cleanPhone}`,
            'END:VCARD',
          ].join('\n');
        }
        const msgRes = await client.sendMessage(chatId, vcardText, {
          ...baseSendOptions,
          parseVCards: true,
        });
        recordSentMsg(msgRes);
      } else if (
        payload.location &&
        typeof Location === 'function' &&
        Number.isFinite(Number(payload.location.latitude)) &&
        Number.isFinite(Number(payload.location.longitude))
      ) {
        const loc = new Location(
          Number(payload.location.latitude),
          Number(payload.location.longitude),
          {
            name: payload.location.name || undefined,
            address: payload.location.address || payload.location.description || undefined,
          }
        );
        const msgRes = await client.sendMessage(
          chatId,
          loc,
          Object.keys(baseSendOptions).length > 0 ? baseSendOptions : undefined
        );
        recordSentMsg(msgRes);
      } else if (
        payload.poll &&
        typeof Poll === 'function' &&
        payload.poll.title &&
        Array.isArray(payload.poll.options) &&
        payload.poll.options.length >= 2
      ) {
        const pollObj = new Poll(
          String(payload.poll.title),
          payload.poll.options.slice(0, 12).map((o) => String(o)),
          { allowMultipleAnswers: Boolean(payload.poll.allowMultipleAnswers) }
        );
        const msgRes = await client.sendMessage(
          chatId,
          pollObj,
          Object.keys(baseSendOptions).length > 0 ? baseSendOptions : undefined
        );
        recordSentMsg(msgRes);
      } else {
        const text = String(payload.message || payload.text || '');
        if (!text) {
          const err = new Error('Isi pesan teks kosong');
          err.nonRetryable = true;
          throw err;
        }
        const msgRes = await client.sendMessage(
          chatId,
          text,
          Object.keys(baseSendOptions).length > 0 ? baseSendOptions : undefined
        );
        recordSentMsg(msgRes);
      }
    } catch (sendErr) {
      if (payload.logId && sentIds.length > 0 && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
        try {
          db.updateMessageLogStatus(payload.logId, { media_ids: sentIds });
        } catch {}
      }
      if (resolvedDigits) {
        this.numberIdCache.delete(`${sessionId}:${resolvedDigits}`);
      }
      throw sendErr;
    } finally {
      const rem = (this.activeOutboundSends.get(sessionId) || 1) - 1;
      if (rem <= 0) this.activeOutboundSends.delete(sessionId);
      else this.activeOutboundSends.set(sessionId, rem);
    }

    if (!String(chatId).endsWith('@g.us')) {
      const digits = normalizePhoneDigits(String(chatId).split('@')[0]);
      if (digits) {
        try {
          db.touchContactsLastMessaged(sessionId, [digits]);
        } catch {}
      }
    }

    return {
      waMessageId: sentIds[0] || sentMsg?.id?._serialized || null,
      waMessageIds: sentIds,
      to: chatId,
      timestamp: sentMsg?.timestamp || Math.floor(Date.now() / 1000),
    };
  }

  async reactToMessage(sessionId, waMessageId, emoji = '') {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function') {
      throw new Error('Fitur reaksi pesan tidak didukung versi WhatsApp client ini');
    }
    const msg = await client.getMessageById(waMessageId);
    if (!msg || typeof msg.react !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan di cache sesi');
    }
    await msg.react(String(emoji || ''));
    return { waMessageId, emoji: String(emoji || '') };
  }

  async revokeMessage(sessionId, waMessageId, everyone = true) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function') {
      throw new Error('Fitur tarik pesan tidak didukung versi WhatsApp client ini');
    }
    const msg = await client.getMessageById(waMessageId);
    if (!msg || typeof msg.delete !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan di cache sesi');
    }
    await msg.delete(Boolean(everyone));
    if (typeof db.markMessageLogRevoked === 'function') {
      const updated = db.markMessageLogRevoked(waMessageId);
      if (updated) this._emit('message:status', updated);
    }
    return { waMessageId, revokedForEveryone: Boolean(everyone) };
  }

  async editMessage(sessionId, waMessageId, newContent) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function') {
      throw new Error('Fitur edit pesan tidak didukung versi WhatsApp client ini');
    }
    const cleanText = String(newContent || '').trim();
    if (!cleanText) {
      throw new Error('Isi pesan baru tidak boleh kosong');
    }
    const msg = await client.getMessageById(waMessageId);
    if (!msg || typeof msg.edit !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan atau tidak mendukung pengeditan');
    }
    await msg.edit(cleanText);
    const updated =
      typeof db.markMessageLogEdited === 'function'
        ? db.markMessageLogEdited(waMessageId, cleanText, sessionId)
        : null;
    if (updated) this._emit('message:status', updated);
    const session = db.getSessionById(sessionId);
    if (session) {
      WebhookService.dispatch(session, 'message.edited', {
        id: waMessageId,
        newBody: cleanText,
        logId: updated?.id || null,
      }).catch(() => {});
    }
    return { waMessageId, editedText: cleanText, log: updated || null };
  }

  async forwardMessage(sessionId, waMessageId, targetNumber) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function') {
      throw new Error('Fitur teruskan pesan tidak didukung versi WhatsApp client ini');
    }
    const msg = await client.getMessageById(waMessageId);
    if (!msg || typeof msg.forward !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan di cache sesi');
    }
    const { chatId } = await this._resolveRecipientChatId(sessionId, client, targetNumber);
    await msg.forward(chatId);
    const preview = this._formatInboundPreview(msg) || '[Pesan Diteruskan]';
    const createdLog = db.createMessageLog({
      session_id: sessionId,
      direction: 'outbound',
      target_number: chatId,
      message_type: msg.type || 'text',
      content: preview,
      status: 'sent',
      triggered_by: 'forward',
    });
    const updatedSession = db.incrementMessagesSent(sessionId);
    if (updatedSession) this._emitSessionUpdated(updatedSession);
    this._emit('message:status', createdLog);
    return { waMessageId, forwardedTo: chatId, log: createdLog };
  }

  async requestPairingCode(sessionId, phoneNumber) {
    const digits = normalizePhoneDigits(phoneNumber);
    if (digits.length < 8 || digits.length > 16) {
      throw new Error('Nomor HP untuk pairing code harus 8-16 digit (contoh: 62812xxxx)');
    }
    let client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || ['disconnected', 'logged_out', 'auth_failed', 'qr_timeout', 'error'].includes(state.status)) {
      await this.startSession(sessionId);
      // Wait briefly until client.requestPairingCode is ready after pupPage initializes
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        client = this.clients.get(sessionId);
        if (client && client.pupPage && typeof client.requestPairingCode === 'function') {
          break;
        }
        await sleep(300);
      }
    }
    client = this.clients.get(sessionId);
    if (!client || typeof client.requestPairingCode !== 'function') {
      throw new Error('WhatsApp client belum siap membuat kode pairing. Coba beberapa detik lagi.');
    }
    const code = await client.requestPairingCode(digits, true);
    this._setState(sessionId, { pairingCode: code, pairingPhone: digits });
    this._emit('session:pairing_code', { session_id: sessionId, code, phone_number: digits });
    this._emitLog(sessionId, 'info', `Pairing code untuk ${digits} berhasil dibuat`);
    return { code, phone_number: digits };
  }

  async syncSessionHistory(sessionId, { chatLimit = 15, messagesPerChat = 20, silent = false } = {}) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getChats !== 'function') {
      return { syncedMessages: 0, chatsScanned: 0 };
    }
    const chats = await Promise.race([
      client.getChats(),
      new Promise((resolve) => setTimeout(() => resolve([]), 12000)),
    ]);
    const sliceChats = Array.isArray(chats) ? chats.slice(0, Math.min(Math.max(Number(chatLimit) || 15, 1), 50)) : [];
    const safeMsgLimit = Math.min(Math.max(Number(messagesPerChat) || 20, 1), 50);

    let syncedMessages = 0;
    const bulkRows = [];
    const fetchedByChat = [];
    const candidateWaIds = [];
    for (const chat of sliceChats) {
      if (!chat || typeof chat.fetchMessages !== 'function') continue;
      const chatJid = String(chat.id?._serialized || '');
      if (!chatJid || chatJid === 'status@broadcast') continue;
      let msgs = [];
      try {
        msgs = await Promise.race([
          chat.fetchMessages({ limit: safeMsgLimit }),
          new Promise((resolve) => setTimeout(() => resolve([]), 5000)),
        ]);
      } catch {
        continue;
      }
      if (!Array.isArray(msgs) || msgs.length === 0) continue;
      fetchedByChat.push({ chatJid, msgs });
      for (const m of msgs) {
        const waId = m?.id?._serialized;
        if (waId) candidateWaIds.push(waId);
      }
    }

    const existingWaIdsSet =
      candidateWaIds.length > 0 && typeof db.getExistingWaIdsSet === 'function'
        ? db.getExistingWaIdsSet(sessionId, candidateWaIds)
        : new Set();

    for (const { chatJid, msgs } of fetchedByChat) {
      for (const m of msgs) {
        const waId = m?.id?._serialized;
        if (!waId) continue;
        if (existingWaIdsSet.has(waId)) continue;
        if (this.inFlightInboundWaIds.has(`${sessionId}:${waId}`)) continue;
        existingWaIdsSet.add(waId);
        const tsSec = Number(m.timestamp || 0);
        const createdSql =
          tsSec > 0 ? new Date(tsSec * 1000).toISOString().slice(0, 19).replace('T', ' ') : undefined;
        bulkRows.push({
          session_id: sessionId,
          direction: m.fromMe ? 'outbound' : 'inbound',
          target_number: chatJid,
          sender_jid: m.author || null,
          message_type: m.type || 'text',
          content: this._formatInboundPreview(m),
          status: m.fromMe ? 'sent' : 'received',
          wa_message_id: waId,
          triggered_by: 'history_sync',
          ...(createdSql ? { created_at: createdSql, updated_at: createdSql } : {}),
        });
      }
    }
    if (bulkRows.length > 0 && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
      const inserted = db.createMessageLogsBulk(bulkRows);
      syncedMessages = inserted.length;
      if (syncedMessages > 0 && !silent) {
        this._emitLog(sessionId, 'info', `Sinkronisasi riwayat memulihkan ${syncedMessages} pesan offline`);
      }
    }
    return { syncedMessages, chatsScanned: sliceChats.length };
  }

  async getDeviceInfo(sessionId) {
    const client = this.clients.get(sessionId);
    const session = db.getSessionById(sessionId);
    const runtime = this.getState(sessionId);
    let battery = null;
    let waVersion = null;
    if (client && runtime.status === 'connected') {
      try {
        if (client.info && typeof client.info.getBatteryStatus === 'function') {
          battery = await Promise.race([
            client.info.getBatteryStatus(),
            new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
        }
        if (typeof client.getWWebVersion === 'function') {
          waVersion = await Promise.race([
            client.getWWebVersion(),
            new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
        }
      } catch {
        // non-fatal
      }
    }
    return {
      session_id: sessionId,
      runtime_status: runtime.status,
      phone_number: client?.info?.wid?.user || session?.phone_number || null,
      pushname: client?.info?.pushname || session?.device_pushname || null,
      platform: client?.info?.platform || session?.device_platform || null,
      battery: battery ? { level: battery.battery, plugged: Boolean(battery.plugged) } : null,
      wa_version: waVersion || null,
    };
  }

  async markPeerSeen(sessionId, rawPeer) {
    const client = this.clients.get(sessionId);
    if (!client || this.getState(sessionId).status !== 'connected' || typeof client.getChatById !== 'function') {
      return false;
    }
    try {
      const clean = String(rawPeer || '').trim();
      const jid = clean.includes('@') ? clean : `${normalizePhoneDigits(clean)}@c.us`;
      const chat = await client.getChatById(jid);
      if (chat && typeof chat.sendSeen === 'function') {
        await chat.sendSeen();
        return true;
      }
    } catch {
      // best-effort
    }
    return false;
  }

  async checkNumbersRegistered(sessionId, rawNumbers = []) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);

    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }

    const cleanList = Array.from(
      new Set(
        (rawNumbers || [])
          .map((n) => normalizePhoneDigits(n))
          .filter((d) => d.length >= 8 && d.length <= 16)
      )
    ).slice(0, 50);

    const results = [];
    for (const digits of cleanList) {
      try {
        const numberId = typeof client.getNumberId === 'function' ? await client.getNumberId(digits) : null;
        results.push({
          phone_number: digits,
          registered: Boolean(numberId),
          jid: numberId?._serialized || null,
        });
      } catch {
        results.push({ phone_number: digits, registered: false, jid: null });
      }
    }
    return results;
  }

  getSessionView(sessionRow, queueStatsMap = {}, { includeApiKey = true } = {}) {
    const runtime = this.getState(sessionRow.session_id);
    const base = { ...sessionRow };
    if (!includeApiKey) {
      base.api_key = null;
    }
    return {
      ...base,
      runtime_status: runtime.status,
      qrDataUrl: runtime.status === 'qr_ready' ? runtime.qrDataUrl : null,
      qrAttempt: runtime.qrRetries || 0,
      qrMaxAttempts: runtime.qrMaxAttempts || Number(process.env.MAX_QR_RETRIES ?? 8),
      qrExpiresAt: runtime.status === 'qr_ready' ? runtime.qrExpiresAt || null : null,
      loadingPercent: runtime.loadingPercent || 0,
      lastError: runtime.lastError || null,
      queue: queueStatsMap[sessionRow.session_id] || {
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        isProcessing: false,
      },
    };
  }

  getMetrics() {
    return {
      activeBrowsers: this.clients.size,
      launchingBrowsers: this.launchingClients?.size || 0,
    };
  }

  async shutdownAll() {
    this.shuttingDown = true;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.numberIdCache.clear();

    const activeIds = Array.from(this.clients.keys());
    const concurrency = 6;
    for (let i = 0; i < activeIds.length; i += concurrency) {
      const batch = activeIds.slice(i, i + concurrency);
      await Promise.allSettled(
        batch.map(async (sid) => {
          this._setState(sid, { manualStop: true });
          await this._destroyClientInstance(sid);
        })
      );
    }
  }
}

const sessionManager = new SessionManager();
QueueService.setSender((sessionId, payload) => sessionManager.sendMessage(sessionId, payload));

module.exports = sessionManager;
module.exports.SessionManager = SessionManager;
module.exports.normalizePhoneDigits = normalizePhoneDigits;
