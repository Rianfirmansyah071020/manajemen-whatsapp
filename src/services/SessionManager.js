const fs = require('fs');
const path = require('path');
const qrcode = require('qrcode');
const wweb = require('whatsapp-web.js');
const { Client, LocalAuth, MessageMedia, Location, Poll, ScheduledEvent } = wweb;
const db = require('../config/db');
const QueueService = require('./QueueService');
const WebhookService = require('./WebhookService');
const MessageComposer = require('./MessageComposerService');
const AutoReplySmartEngine = require('./AutoReplySmartEngine');
const FlowEngineService = require('./FlowEngineService');
const { appendFileLog } = require('../utils/logger');
const mediaStore = require('../utils/mediaStore');
const { buildVcardText } = require('../utils/richPayload');
const { WwebjsDriver } = require('./drivers/WwebjsDriver');
const { CloudApiDriver } = require('./drivers/CloudApiDriver');
const { getDriverCapabilities } = require('./drivers/WaTransportAdapter');
const RealtimeBus = require('./RealtimeBus');

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{2,64}$/;
const MAX_INBOUND_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_OUTBOUND_MEDIA_FETCH_BYTES = 25 * 1024 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function raceWithTimeout(promise, ms, fallbackValue, { rejectOnTimeout = false, errorMessage = 'Operation timeout' } = {}) {
  let timer = null;
  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (rejectOnTimeout) reject(new Error(errorMessage));
      else resolve(fallbackValue);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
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
    this.wakeLocks = new Map();
    this.sessionGenerations = new Map();
    this.reconnectTimers = new Map();
    this.authReadyTimers = new Map();
    this.initWatchdogTimers = new Map();
    this.autoReplyCooldowns = new Map();
    this.callReplyCooldowns = new Map();
    this.numberIdCache = new Map();
    this.lidPhoneCache = new Map();
    this.gatewaySentWaIds = new Map();
    this.apiEditedWaIds = new Map();
    this.inFlightInboundWaIds = new Set();
    this.inboundContextCache = new Map();
    this.inboundLastWaIdCache = new Map();
    this.recentInboundWaIdCache = new Map();
    this._ephemeralInboundSeq = 0;
    this.activeOutboundSends = new Map();
    this.wwebjsDriver = new WwebjsDriver();
    this.cloudApiDriver = new CloudApiDriver();
    this.shuttingDown = false;
    this.isRestoring = false;
    this.restoringPromise = null;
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

  _normalizeInboundCachePeer(rawPeer) {
    const clean = String(rawPeer || '').trim();
    if (!clean) return '';
    if (clean.endsWith('@g.us') || clean.endsWith('@lid')) return clean.toLowerCase();
    const base = clean.includes('@') ? clean.split('@')[0] : clean;
    const digits = normalizePhoneDigits(base);
    return digits.length >= 7 ? digits : clean.toLowerCase();
  }

  _isDuplicateInboundWaId(sessionId, waMessageId) {
    if (!sessionId || !waMessageId) return false;
    const key = `${sessionId}:${waMessageId}`;
    const exp = this.recentInboundWaIdCache.get(key);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this.recentInboundWaIdCache.delete(key);
      return false;
    }
    return true;
  }

  _recordEphemeralInboundMessage(sessionId, peerKey, { waMessageId = null, content = '', messageType = 'text', nowMs = Date.now() } = {}) {
    if (!sessionId) return null;
    if (waMessageId) {
      if (this.recentInboundWaIdCache.size > 2000) {
        for (const [k, exp] of this.recentInboundWaIdCache.entries()) {
          if (exp <= nowMs) this.recentInboundWaIdCache.delete(k);
        }
        if (this.recentInboundWaIdCache.size > 2000) this.recentInboundWaIdCache.clear();
      }
      this.recentInboundWaIdCache.set(`${sessionId}:${waMessageId}`, nowMs + 15 * 60 * 1000);
    }

    const cleanPeer = this._normalizeInboundCachePeer(peerKey);
    if (waMessageId && cleanPeer) {
      if (this.inboundLastWaIdCache.size > 2000) {
        const firstKey = this.inboundLastWaIdCache.keys().next().value;
        if (firstKey) this.inboundLastWaIdCache.delete(firstKey);
      }
      this.inboundLastWaIdCache.set(`${sessionId}:${cleanPeer}`, String(waMessageId));
    }

    const seq = ++this._ephemeralInboundSeq;
    const trimmed = String(content || '').trim();
    const msgTypeLower = String(messageType || 'text').toLowerCase();
    const isTextLike = !msgTypeLower || ['text', 'chat', 'extendedtextmessage', 'buttons_response', 'list_response'].includes(msgTypeLower);
    if (cleanPeer && trimmed && isTextLike) {
      const ctxKey = `${sessionId}:${cleanPeer}`;
      if (!this.inboundContextCache.has(ctxKey) && this.inboundContextCache.size > 1500) {
        const oldestKey = this.inboundContextCache.keys().next().value;
        if (oldestKey) this.inboundContextCache.delete(oldestKey);
      }
      const cutoff = nowMs - 60 * 60 * 1000;
      const existing = (this.inboundContextCache.get(ctxKey) || []).filter((item) => item.createdAtMs >= cutoff);
      existing.push({ seq, direction: 'inbound', content: trimmed, createdAtMs: nowMs });
      if (existing.length > 6) existing.splice(0, existing.length - 6);
      this.inboundContextCache.set(ctxKey, existing);
    }
    return seq;
  }

  _getEphemeralInboundContext(sessionId, peerKey, { excludeSeq = null, withinMinutes = 5, limit = 4 } = {}) {
    const cleanPeer = this._normalizeInboundCachePeer(peerKey);
    if (!sessionId || !cleanPeer) return [];
    const ctxKey = `${sessionId}:${cleanPeer}`;
    const list = this.inboundContextCache.get(ctxKey);
    if (!Array.isArray(list) || list.length === 0) return [];
    const safeMinutes = Math.min(Math.max(Number(withinMinutes) || 5, 1), 60);
    const safeLimit = Math.min(Math.max(Number(limit) || 4, 1), 10);
    const cutoff = Date.now() - safeMinutes * 60 * 1000;
    const valid = list.filter((item) => item.createdAtMs >= cutoff && (excludeSeq == null || item.seq !== excludeSeq));
    return valid.slice(-safeLimit).reverse().map((item) => ({
      id: item.seq,
      direction: 'inbound',
      content: item.content,
    }));
  }

  _getLatestEphemeralInboundWaId(sessionId, rawPeer) {
    if (!sessionId || !rawPeer) return null;
    const cleanPeer = this._normalizeInboundCachePeer(rawPeer);
    if (cleanPeer && this.inboundLastWaIdCache.has(`${sessionId}:${cleanPeer}`)) {
      return this.inboundLastWaIdCache.get(`${sessionId}:${cleanPeer}`);
    }
    const rawTrimmed = String(rawPeer).trim().toLowerCase();
    return this.inboundLastWaIdCache.get(`${sessionId}:${rawTrimmed}`) || null;
  }

  _clearSessionEphemeralInboundCaches(sessionId) {
    if (!sessionId) return;
    const prefix = `${sessionId}:`;
    for (const k of Array.from(this.inboundContextCache.keys())) {
      if (k.startsWith(prefix)) this.inboundContextCache.delete(k);
    }
    for (const k of Array.from(this.inboundLastWaIdCache.keys())) {
      if (k.startsWith(prefix)) this.inboundLastWaIdCache.delete(k);
    }
    for (const k of Array.from(this.recentInboundWaIdCache.keys())) {
      if (k.startsWith(prefix)) this.recentInboundWaIdCache.delete(k);
    }
    for (const k of Array.from(this.inFlightInboundWaIds.values())) {
      if (String(k).startsWith(prefix)) this.inFlightInboundWaIds.delete(k);
    }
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
    return path.resolve(process.env.WA_AUTH_PATH || process.env.WWEBJS_AUTH_PATH || './.wwebjs_auth');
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

  _emit(eventName, payload, opts = {}) {
    const out =
      (eventName === 'message:received' || eventName === 'message:status') && payload && typeof payload === 'object'
        ? mediaStore.annotateMediaAvailability(payload)
        : payload;
    const safeOut = RealtimeBus.sanitizePayload(out);
    if (this.io) {
      this.io.emit(eventName, safeOut, opts);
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

  syncExternalRuntimeEvent(eventName, payload = {}) {
    const sid = payload?.session_id ? String(payload.session_id) : '';
    if (!sid || !eventName) return;
    if (eventName === 'session:qr') {
      this._setState(sid, {
        status: 'qr_ready',
        qrDataUrl: payload.qrDataUrl || null,
        qrRetries: Number(payload.attempt || 0),
        qrMaxAttempts: Number(payload.maxAttempts || process.env.MAX_QR_RETRIES || 8),
        qrExpiresAt: payload.expiresAt || null,
        lastError: null,
      });
    } else if (eventName === 'session:loading') {
      this._setState(sid, {
        status: 'connecting',
        loadingPercent: Number(payload.percent || 0),
      });
    } else if (eventName === 'session:ready') {
      this._setState(sid, {
        status: 'connected',
        qrDataUrl: null,
        qrExpiresAt: null,
        loadingPercent: 100,
        lastError: null,
      });
    } else if (eventName === 'session:status' && payload.status) {
      this._setState(sid, {
        status: payload.status,
        ...(payload.status === 'qr_ready' ? {} : { qrDataUrl: null, qrExpiresAt: null }),
        ...(payload.loadingPercent !== undefined ? { loadingPercent: Number(payload.loadingPercent) || 0 } : {}),
        ...(payload.lastError !== undefined ? { lastError: payload.lastError || null } : {}),
      });
    } else if (eventName === 'session:state') {
      this._setState(sid, { waState: payload.waState || null });
    } else if (eventName === 'session:deleted') {
      this.states.delete(sid);
    }
  }

  _clearReconnectTimer(sessionId) {
    const timer = this.reconnectTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(sessionId);
    }
  }

  _clearInitWatchdogTimer(sessionId) {
    const timer = this.initWatchdogTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.initWatchdogTimers.delete(sessionId);
    }
  }

  _clearAuthReadyTimers(sessionId) {
    const entry = this.authReadyTimers.get(sessionId);
    if (entry) {
      if (entry.probeTimer) clearTimeout(entry.probeTimer);
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
      this.authReadyTimers.delete(sessionId);
    }
  }

  _handleSessionReady(sessionId, client, expectedGen, onBindExtra = null) {
    if (
      !this._isCurrentGeneration(sessionId, expectedGen) ||
      (typeof db.isDbOpen === 'function' && !db.isDbOpen())
    ) {
      return false;
    }
    const existingState = this.getState(sessionId);
    if (existingState.status === 'connected' && this.clients.get(sessionId) === client) {
      this._clearInitWatchdogTimer(sessionId);
      this._clearAuthReadyTimers(sessionId);
      return false;
    }

    this._clearInitWatchdogTimer(sessionId);
    this._clearAuthReadyTimers(sessionId);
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
    if (typeof onBindExtra === 'function') {
      onBindExtra();
    }
    this._emit('session:ready', {
      session_id: sessionId,
      phone_number: phoneNumber,
      pushname,
      platform,
    });
    this._emitStatus(sessionId, 'connected', {
      phone_number: phoneNumber || session?.phone_number || null,
      pushname,
      platform,
    });
    this._emitLog(sessionId, 'success', `Terhubung sebagai ${phoneNumber || sessionId}`);
    WebhookService.dispatch(session, 'session.ready', {
      phone_number: phoneNumber,
      pushname,
      platform,
    }).catch(() => {});

    // Auto history_sync disabled permanently to preserve user WhatsApp chat privacy.
    return true;
  }

  _scheduleAuthReadyWatchdog(sessionId, client, expectedGen, onBindExtra = null) {
    this._clearAuthReadyTimers(sessionId);
    const probeMs = Math.max(5000, Number(process.env.SESSION_AUTH_READY_PROBE_MS ?? 45000) || 45000);
    const timeoutMs = Math.max(probeMs + 5000, Number(process.env.SESSION_AUTH_READY_TIMEOUT_MS ?? 240000) || 240000);

    const probeTimer = setTimeout(async () => {
      if (
        this.shuttingDown ||
        !this._isCurrentGeneration(sessionId, expectedGen) ||
        this.clients.get(sessionId) !== client ||
        this.getState(sessionId).status !== 'authenticated'
      ) {
        return;
      }
      try {
        const waState =
          typeof client.getState === 'function'
            ? await Promise.race([client.getState(), sleep(5000).then(() => null)])
            : null;
        if (
          !this._isCurrentGeneration(sessionId, expectedGen) ||
          this.clients.get(sessionId) !== client ||
          this.getState(sessionId).status !== 'authenticated'
        ) {
          return;
        }
        if (waState === 'CONNECTED' && client.info?.wid?.user) {
          this._emitLog(sessionId, 'info', 'WhatsApp Web terdeteksi CONNECTED, menyinkronkan status terhubung');
          this._handleSessionReady(sessionId, client, expectedGen, onBindExtra);
        }
      } catch {
        // Ignore transient probe failures; full timeout watchdog handles persistent hangs.
      }
    }, probeMs);
    probeTimer.unref?.();

    const timeoutTimer = setTimeout(async () => {
      const entry = this.authReadyTimers.get(sessionId);
      if (entry?.timeoutTimer === timeoutTimer) {
        this.authReadyTimers.delete(sessionId);
      }
      if (
        this.shuttingDown ||
        !this._isCurrentGeneration(sessionId, expectedGen) ||
        this.clients.get(sessionId) !== client
      ) {
        return;
      }
      const st = this.getState(sessionId);
      if (st.status !== 'authenticated' || st.manualStop) {
        return;
      }
      this._emitLog(
        sessionId,
        'warn',
        `Sesi tertahan pada sinkronisasi setelah autentikasi melebihi ${Math.round(timeoutMs / 1000)} detik; memulihkan ulang`
      );
      this._setState(sessionId, {
        status: 'disconnected',
        lastError: 'Sinkronisasi setelah autentikasi melewati batas waktu',
      });
      if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
        db.updateSessionStatus(sessionId, 'disconnected');
      }
      this._emitStatus(sessionId, 'disconnected');
      await this._destroyClientInstance(sessionId, client);
      if (!this.shuttingDown && this._isCurrentGeneration(sessionId, expectedGen)) {
        this._scheduleReconnect(sessionId, expectedGen);
      }
    }, timeoutMs);
    timeoutTimer.unref?.();

    this.authReadyTimers.set(sessionId, { probeTimer, timeoutTimer });
  }

  async _buildMessageMediaWithMeta(spec = {}) {
    const rawUrl = spec.mediaUrl || (spec.url && !String(spec.url).startsWith('local://') ? spec.url : null);
    const rawRef = spec.mediaRef || (spec.url && String(spec.url).startsWith('local://') ? spec.url : null);
    const rawBase64 = spec.mediaBase64 || spec.base64;

    if (rawUrl) {
      try {
        const fetched = await WebhookService._fetchBufferWithSsrfGuard(rawUrl, {
          maxBytes: MAX_OUTBOUND_MEDIA_FETCH_BYTES,
          timeoutMs: 20000,
        });
        const fetchedMime = mediaStore.sanitizeMimeType(fetched.mimetype || '', '');
        if (
          fetchedMime &&
          fetchedMime !== 'application/octet-stream' &&
          !mediaStore.isAllowedMediaMime(fetchedMime)
        ) {
          const err = new Error(
            `URL media mengembalikan tipe konten tidak didukung (${fetchedMime}) dari ${fetched.url || rawUrl}. Pastikan URL langsung mengarah ke file media/dokumen (bukan halaman HTML/redirect).`
          );
          err.nonRetryable = true;
          throw err;
        }
        const urlExtractedName = mediaStore.extractFilenameFromUrl(fetched.url || rawUrl);
        const specMime = spec.mimetype ? mediaStore.sanitizeMimeType(spec.mimetype, '') : '';
        const rawSpecName = spec.filename ? mediaStore.sanitizeFilename(spec.filename, '') : '';
        const resolvedBaseName =
          rawSpecName && rawSpecName !== 'attachment' && rawSpecName !== urlExtractedName
            ? rawSpecName
            : fetched.filename || rawSpecName || urlExtractedName || '';
        const guessedMime =
          (specMime && specMime !== 'application/octet-stream' ? specMime : '') ||
          (fetchedMime && fetchedMime !== 'application/octet-stream' ? fetchedMime : '') ||
          mediaStore.inferMimeFromFilename(resolvedBaseName || fetched.url || rawUrl, '') ||
          specMime ||
          fetchedMime ||
          'application/octet-stream';
        const magicCheckMime = guessedMime === 'application/octet-stream' ? 'application/pdf' : guessedMime;
        if (!mediaStore.verifyMagicBytes(fetched.buffer, magicCheckMime, false)) {
          const err = new Error(
            `Konten file dari ${fetched.url || rawUrl} tidak valid atau berupa halaman HTML/eksekutabel yang diblokir.`
          );
          err.nonRetryable = true;
          throw err;
        }
        const effectiveFilename = mediaStore.ensureFilenameExtension(resolvedBaseName, guessedMime, 'attachment');
        return {
          media: new MessageMedia(
            guessedMime,
            fetched.buffer.toString('base64'),
            effectiveFilename
          ),
          fetchedBuffer: fetched.buffer,
          resolvedMime: guessedMime,
          resolvedFilename: effectiveFilename,
          originalUrl: rawUrl,
          isRemoteUrl: true,
        };
      } catch (fetchErr) {
        if (
          fetchErr?.nonRetryable === undefined &&
          (/diblokir|tidak diizinkan|valid/i.test(fetchErr?.message || '') ||
            (typeof WebhookService.isTlsCertificateError === 'function' && WebhookService.isTlsCertificateError(fetchErr)))
        ) {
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
      const specMime = spec.mimetype ? mediaStore.sanitizeMimeType(spec.mimetype, '') : '';
      const inferredMime =
        (specMime && specMime !== 'application/octet-stream' ? specMime : '') ||
        mediaStore.inferMimeFromFilename(spec.filename || resolvedPath, '') ||
        specMime ||
        'application/octet-stream';
      const effectiveFilename = mediaStore.ensureFilenameExtension(
        spec.filename || path.basename(resolvedPath),
        inferredMime,
        'attachment'
      );
      return {
        media: new MessageMedia(inferredMime, buffer.toString('base64'), effectiveFilename),
        fetchedBuffer: null,
        resolvedMime: inferredMime,
        resolvedFilename: effectiveFilename,
        originalUrl: rawRef,
        isRemoteUrl: false,
      };
    }
    if (rawBase64 && spec.mimetype) {
      const safeMime = mediaStore.sanitizeMimeType(spec.mimetype);
      const effectiveFilename = mediaStore.ensureFilenameExtension(spec.filename, safeMime, 'attachment');
      return {
        media: new MessageMedia(safeMime, rawBase64, effectiveFilename),
        fetchedBuffer: null,
        resolvedMime: safeMime,
        resolvedFilename: effectiveFilename,
        originalUrl: null,
        isRemoteUrl: false,
      };
    }
    return null;
  }

  async _buildMessageMedia(spec = {}) {
    const built = await this._buildMessageMediaWithMeta(spec);
    return built ? built.media : null;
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
    const isActiveClient = !targetClient || this.clients.get(sessionId) === client;
    if (isActiveClient) {
      this._clearInitWatchdogTimer(sessionId);
      this._clearAuthReadyTimers(sessionId);
    }
    if (!client) return;

    if (isActiveClient) {
      this.clients.delete(sessionId);
    }
    try {
      client.removeAllListeners();
    } catch {
      // Ignore listener teardown errors.
    }

    // Reject on timeout so the catch block always forces SIGKILL on hung Chromium processes.
    try {
      await raceWithTimeout(client.destroy(), 6000, null, {
        rejectOnTimeout: true,
        errorMessage: 'Destroy timeout',
      });
    } catch {
      try {
        const proc = client.pupBrowser?.process();
        if (proc && !proc.killed) {
          proc.kill('SIGKILL');
        }
      } catch {
        // Ignore forced process kill failures.
      }
      this._cleanStaleBrowserLocks(sessionId);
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
    const lockNames = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort', 'lockfile'];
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

  _createWhatsAppClient(sessionId, sessionRecord = null) {
    return this.wwebjsDriver.createClient({
      sessionId,
      dataPath: this.getAuthBasePath(),
      proxyUrl: sessionRecord?.driver_config?.proxyUrl || null,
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
        const mappings = await raceWithTimeout(client.getContactLidAndPhone([raw]), 2500, null);
        const entry = Array.isArray(mappings) ? mappings[0] : null;
        const pn = entry?.pn ? normalizePhoneDigits(String(entry.pn).split('@')[0]) : '';
        if (pn.length >= 8 && pn.length <= 16) {
          if (this.lidPhoneCache.size >= 2000) this.lidPhoneCache.delete(this.lidPhoneCache.keys().next().value);
          this.lidPhoneCache.set(raw, { phone: pn, expiresAt: Date.now() + 30 * 60 * 1000 });
          return pn;
        }
      }
      if (client && typeof client.getContactById === 'function') {
        const contact = await raceWithTimeout(client.getContactById(raw), 2500, null);
        const rawCandidate =
          contact?.phoneNumber?.user ||
          (typeof contact?.phoneNumber === 'string' ? contact.phoneNumber : '') ||
          contact?.number ||
          '';
        const pn = normalizePhoneDigits(rawCandidate);
        const rawLidUser = normalizePhoneDigits(raw.split('@')[0]);
        const looksLikeFakeLidNumber =
          Boolean(pn && rawLidUser && pn === rawLidUser && !contact?.phoneNumber?.user);
        if (!looksLikeFakeLidNumber && pn.length >= 8 && pn.length <= 16) {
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
    if (msg.type === 'event_creation' || msg.eventName) {
      const evName = msg.eventName || msg._data?.eventName || 'Acara WhatsApp';
      return `[Acara: ${evName}]`;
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
      this._clearInitWatchdogTimer(sessionId);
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
        WebhookService.dispatchAdminAlert('admin.session_qr_timeout', {
          severity: 'warning',
          session_id: sessionId,
          reason: 'QR_TIMEOUT',
        }).catch(() => {});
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
      this.wwebjsDriver.attachProxyAuthentication(client).catch(() => {});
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
      this._clearInitWatchdogTimer(sessionId);
      bindPupDisconnect();
      this.wwebjsDriver.attachProxyAuthentication(client).catch(() => {});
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
      this._scheduleAuthReadyWatchdog(sessionId, client, gen, bindPupDisconnect);
    });

    client.on('auth_failure', async (msg) => {
      if (!this._isCurrentGeneration(sessionId, gen) || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
        return;
      }
      this._clearAuthReadyTimers(sessionId);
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
      WebhookService.dispatchAdminAlert('admin.session_auth_failure', {
        severity: 'critical',
        session_id: sessionId,
        reason,
      }).catch(() => {});
      await this._destroyClientInstance(sessionId, client);
    });

    client.on('ready', () => {
      this._handleSessionReady(sessionId, client, gen, bindPupDisconnect);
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
        if (this._isDuplicateInboundWaId(sessionId, waMessageId)) {
          return;
        }
        this.inFlightInboundWaIds.add(flightKey);
      }

      try {
        const session = db.getSessionById(sessionId);
        const isGroup = String(msg.from || '').endsWith('@g.us');
        const contentPreview = this._formatInboundPreview(msg);

        if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return;
        if (waMessageId && this._isDuplicateInboundWaId(sessionId, waMessageId)) {
          return;
        }

        let quotedWaId = null;
        if (msg.hasQuotedMsg && typeof msg.getQuotedMessage === 'function') {
          try {
            const quotedMsg = await raceWithTimeout(msg.getQuotedMessage(), 1500, null);
            quotedWaId = quotedMsg?.id?._serialized || null;
          } catch {}
        }

        const resolvedPhone = isGroup ? '' : await this._resolvePhoneFromJid(client, msg.from);
        const storedTarget = !isGroup && resolvedPhone ? resolvedPhone : msg.from;
        const ephemeralSeq = this._recordEphemeralInboundMessage(sessionId, storedTarget, {
          waMessageId,
          content: msg.body || contentPreview,
          messageType: msg.type || 'text',
        });
        db.touchSessionActivity(sessionId);

        // Process inbound webhook & automation purely in memory; never persist personal WhatsApp chats to DB or media disk.
        if (session) {
          WebhookService.dispatch(session, 'message.received', {
            id: waMessageId,
            logId: null,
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
            mediaMime: msg._data?.mimetype || null,
            mediaRef: null,
            mediaUrl: null,
            timestamp: msg.timestamp,
          }).catch(() => {});
        }

        if (!msg.fromMe) {
          this._handleInboundAutomation(sessionId, msg.from, msg.body || '', {
            resolvedPhone,
            isGroup,
            senderJid: msg.author || null,
            quotedMessageId: waMessageId,
            hasText: Boolean(msg.body && String(msg.body).trim()),
            notifyName: msg._data?.notifyName || null,
            inboundLogId: null,
            ephemeralSeq,
          }).catch(() => {});
        }
      } finally {
        if (waMessageId) {
          this.inFlightInboundWaIds.delete(`${sessionId}:${waMessageId}`);
        }
      }
    });

    // Phone outbound sync (message_create / phone_sync) is intentionally omitted to avoid capturing personal phone chats.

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
      const rawMsgId = reaction?.msgId;
      const targetWaId =
        rawMsgId?._serialized || rawMsgId?.$1 || (typeof rawMsgId === 'string' ? rawMsgId : null);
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
      const waMessageId =
        revokedMsg?.id?._serialized ||
        _after?.id?._serialized ||
        _after?.protocolMessageKey?._serialized ||
        _after?.protocolMessageKey?.$1 ||
        null;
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
      const nowMs = Date.now();
      for (const [k, exp] of this.apiEditedWaIds.entries()) {
        if (exp <= nowMs) this.apiEditedWaIds.delete(k);
      }
      const apiEditKey = `${sessionId}:${waMessageId}`;
      const skipWebhook = (this.apiEditedWaIds.get(apiEditKey) || 0) > nowMs;
      if (skipWebhook) {
        this.apiEditedWaIds.delete(apiEditKey);
        return;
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
      const parentMessageId =
        vote?.parentMessage?.id?._serialized ||
        vote?.parentMsgKey?._serialized ||
        vote?.parentMsgKey?.$1 ||
        null;
      const voterJid = vote?.voter || null;
      const selectedOptions = Array.isArray(vote?.selectedOptions) ? vote.selectedOptions : [];
      const interactedAtTs = vote?.interactedAtTs ?? vote?.interractedAtTs ?? null;

      if (parentMessageId && voterJid && typeof db.upsertPollVote === 'function') {
        try {
          db.upsertPollVote({
            session_id: sessionId,
            parent_wa_message_id: parentMessageId,
            voter_jid: voterJid,
            selected_options: selectedOptions,
            interacted_at_ts: interactedAtTs,
          });
        } catch {
          // Non-fatal if DB write fails during teardown.
        }
      }

      const payload = {
        parentMessageId,
        voter: voterJid,
        selectedOptions,
        interactedAtTs,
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
      this._handleIncomingCall(sessionId, call).catch(() => {});
    });

    client.on('disconnected', async (reason) => {
      if (!this._isCurrentGeneration(sessionId, gen)) return;
      const initialState = this.getState(sessionId);
      if (initialState.manualStop || this.shuttingDown) {
        return;
      }

      // Pause session queue IMMEDIATELY before async Chromium teardown so workers cannot pull jobs mid-disconnect.
      QueueService.pauseSessionQueue(sessionId, { auto: true }).catch(() => {});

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
      const upperReason = reasonStr.toUpperCase();
      const isLogout = upperReason === 'LOGOUT' || upperReason === 'UNPAIRED' || upperReason === 'UNPAIRED_IDLE';
      const terminalDisconnects = new Set([
        'LOGOUT',
        'UNPAIRED',
        'UNPAIRED_IDLE',
        'TOS_BLOCK',
        'SMB_TOS_BLOCK',
        'CONFLICT',
        'DEPRECATED_VERSION',
      ]);
      const isTerminal = terminalDisconnects.has(upperReason);
      const nextStatus = isLogout ? 'logged_out' : 'disconnected';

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
      if (isLogout || isTerminal) {
        WebhookService.dispatchAdminAlert('admin.session_logged_out', {
          severity: 'warning',
          session_id: sessionId,
          reason: reasonStr,
        }).catch(() => {});
      }

      if (!isTerminal && (state.reconnectAttempts || 0) < maxReconnectRetries) {
        this._scheduleReconnect(sessionId, gen, maxReconnectRetries);
      } else if (!isTerminal && (state.reconnectAttempts || 0) >= maxReconnectRetries) {
        WebhookService.dispatchAdminAlert('admin.session_reconnect_exhausted', {
          severity: 'error',
          session_id: sessionId,
          reason: reasonStr,
          attempts: state.reconnectAttempts || 0,
        }).catch(() => {});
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

  async _handleIncomingCall(sessionId, call) {
    if (!call || call.fromMe || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
      return { handled: false };
    }
    const session = db.getSessionById(sessionId);
    if (!session) return { handled: false };

    const autoRejected = Boolean(session.auto_reject_calls);
    const callPayload = {
      id: call.id || null,
      from: call.from || null,
      isVideo: Boolean(call.isVideo),
      isGroup: Boolean(call.isGroup),
      timestamp: call.timestamp || null,
      autoRejected,
    };

    if (autoRejected && typeof call.reject === 'function') {
      try {
        await call.reject();
      } catch (err) {
        this._emitLog(sessionId, 'warn', `Gagal menolak panggilan otomatis dari ${call.from || '-'}: ${err.message}`);
      }
    }

    WebhookService.dispatch(session, 'call.incoming', callPayload).catch(() => {});

    if (!autoRejected || !call.from) {
      return { handled: true, autoRejected: false };
    }

    const fromJid = String(call.from).trim();
    const isGroup = Boolean(call.isGroup) || fromJid.endsWith('@g.us');
    const isLid = fromJid.endsWith('@lid');
    const client = this.clients.get(sessionId);
    const resolvedPhone = !isGroup && client ? await this._resolvePhoneFromJid(client, fromJid) : '';
    const storedTarget = !isGroup && resolvedPhone ? resolvedPhone : fromJid;
    const callLabel = call.isVideo ? 'Video' : 'Suara';

    // Incoming calls are not persisted to message_logs to keep personal call history private.
    this._emitLog(sessionId, 'info', `Panggilan ${callLabel.toLowerCase()} ditolak otomatis`);

    if (!isGroup && (!isLid || fromJid)) {
      const replyText =
        (session.call_reject_message && String(session.call_reject_message).trim()) ||
        'Maaf, akun ini tidak menerima panggilan suara atau video WhatsApp. Silakan kirim pesan teks.';
      const cooldownSec = Math.max(30, Number(process.env.CALL_REJECT_COOLDOWN_SEC ?? 300));
      const cooldownKey = `call:${sessionId}:${storedTarget}`;
      const nowMs = Date.now();
      let lastReplyMs = this.callReplyCooldowns.get(cooldownKey) || 0;
      if (!lastReplyMs && typeof db.getAutoReplyCooldown === 'function') {
        lastReplyMs = db.getAutoReplyCooldown(cooldownKey, nowMs);
        if (lastReplyMs) this.callReplyCooldowns.set(cooldownKey, lastReplyMs);
      }

      if (nowMs - lastReplyMs >= cooldownSec * 1000) {
        const replyLogPayload = {
          session_id: sessionId,
          direction: 'outbound',
          target_number: storedTarget,
          message_type: 'text',
          content: replyText,
          status: 'queued',
          source_channel: 'automation',
          triggered_by: 'call_auto_reply',
        };
        let replyLogEntry = null;
        if (typeof db.reserveDailyQuotaAndInsertLogs === 'function') {
          const dailyLimit = db.getSessionEffectiveDailyLimit(session);
          const resv = db.reserveDailyQuotaAndInsertLogs({
            sessionId,
            dailyLimit,
            requestedCount: 1,
            entries: [replyLogPayload],
          });
          if (resv.ok) {
            replyLogEntry = resv.inserted[0];
          }
        } else {
          replyLogEntry = db.createMessageLog(replyLogPayload);
        }

        if (replyLogEntry) {
          this.callReplyCooldowns.set(cooldownKey, nowMs);
          if (this.callReplyCooldowns.size > 1500) {
            this.callReplyCooldowns.clear();
          }
          if (typeof db.setAutoReplyCooldown === 'function') {
            try {
              db.setAutoReplyCooldown(cooldownKey, nowMs, cooldownSec * 1000);
            } catch {}
          }
          await QueueService.enqueue(sessionId, {
            logId: replyLogEntry.id,
            to: fromJid,
            message: replyText,
            respectQuietHours: false,
          }).catch(() => {});
          const freshReplyRow =
            typeof db.getMessageLogById === 'function' ? db.getMessageLogById(replyLogEntry.id) : null;
          this._emit('message:status', freshReplyRow || replyLogEntry);
          return { handled: true, autoRejected: true, repliedLogId: replyLogEntry.id };
        }
      }
    }
    return { handled: true, autoRejected: true, repliedLogId: null };
  }

  async _enqueueAutomatedReply(
    sessionId,
    {
      to,
      message,
      mediaUrl = null,
      quotedMessageId = null,
      triggeredBy = 'auto_reply',
    } = {}
  ) {
    if (!sessionId || !to || (!message && !mediaUrl)) return null;
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return null;

    const session = db.getSessionById(sessionId);
    const hasMedia = Boolean(mediaUrl);
    const isLocalMedia = hasMedia && String(mediaUrl).startsWith('local://');
    const logPayload = {
      session_id: sessionId,
      direction: 'outbound',
      target_number: String(to),
      message_type: hasMedia ? 'media' : 'text',
      content: String(message || ''),
      media_url: hasMedia ? mediaUrl : null,
      quoted_message_id: quotedMessageId ? String(quotedMessageId) : null,
      status: 'queued',
      source_channel: 'automation',
      triggered_by: triggeredBy,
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
          `Balasan otomatis (${triggeredBy}) dilewati: kuota harian sesi tercapai (${resv.usedToday}/${resv.limit})`
        );
        return null;
      }
      logEntry = resv.inserted[0];
    } else {
      logEntry = db.createMessageLog(logPayload);
    }

    await QueueService.enqueue(sessionId, {
      logId: logEntry.id,
      to,
      message: String(message || ''),
      ...(quotedMessageId ? { quotedMessageId: String(quotedMessageId) } : {}),
      respectQuietHours: true,
      ...(hasMedia
        ? {
            ...(isLocalMedia ? { mediaRef: mediaUrl } : { mediaUrl }),
            caption: String(message || ''),
          }
        : {}),
    }).catch(() => {});

    const freshQueuedAuto =
      typeof db.getMessageLogById === 'function' ? db.getMessageLogById(logEntry.id) : null;
    this._emit('message:status', freshQueuedAuto || logEntry);

    return logEntry;
  }

  async _handleInboundAutomation(
    sessionId,
    fromJid,
    rawBody,
    {
      resolvedPhone = null,
      isGroup = false,
      senderJid = null,
      quotedMessageId = null,
      hasText = true,
      notifyName = null,
      inboundLogId = null,
      ephemeralSeq = null,
    } = {}
  ) {
    const text = String(rawBody || '').trim();
    const rawPrefix = String(fromJid || '').split('@')[0];
    const isLid = String(fromJid || '').endsWith('@lid');
    const phone = resolvedPhone || (isLid ? '' : normalizePhoneDigits(rawPrefix));
    const peerKey = !isGroup && !isLid && phone ? phone : fromJid;
    let activeEphemeralSeq = ephemeralSeq;
    if (activeEphemeralSeq == null && hasText && text) {
      activeEphemeralSeq = this._recordEphemeralInboundMessage(sessionId, peerKey, {
        waMessageId: quotedMessageId,
        content: text,
        messageType: 'text',
      });
    }

    // Evaluate STOP / resubscribe opt-out compliance before checking human-handoff pause.
    if (!isGroup && text) {
      const autoOptOut = db.getGatewaySetting('auto_optout_enabled', 'true') === 'true';
      if (autoOptOut) {
        const keywords = String(db.getGatewaySetting('auto_optout_keywords', 'STOP,BERHENTI,UNSUB,UNSUBSCRIBE'))
          .split(',')
          .map((k) => k.trim().toUpperCase())
          .filter(Boolean);
        const resubKeywords = String(
          db.getGatewaySetting('auto_optout_resubscribe_keywords', 'MULAI,AKTIFKAN,SUBSCRIBE')
        )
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
            if (
              db.getGatewaySetting('global_optout_enabled', 'false') === 'true' &&
              typeof db.addGlobalBlocklist === 'function'
            ) {
              db.addGlobalBlocklist({
                phone_number: phone,
                reason: `Auto Opt-Out (${upper}) via sesi ${sessionId}`,
                source: 'auto_optout',
              });
              RealtimeBus.emitRealtime(
                'contacts:changed',
                { kind: 'global_blocklist', action: 'blocked', count: 1 },
                { scope: 'master' }
              );
            }
            this._emit('contacts:changed', {
              session_id: sessionId,
              kind: 'optout',
              action: 'blocked',
              count: 1,
            });
            this._emitLog(sessionId, 'info', `Kontak ${phone} ditandai opt-out (${upper})`);
            const session = db.getSessionById(sessionId);
            WebhookService.dispatch(session, 'contact.opted_out', { phone_number: phone, keyword: upper }).catch(() => {});

            const confirmReply = String(db.getGatewaySetting('auto_optout_reply', '') || '').trim();
            if (confirmReply) {
              await this._enqueueAutomatedReply(sessionId, {
                to: fromJid,
                message: confirmReply,
                quotedMessageId,
                triggeredBy: 'auto_optout',
              });
            }
            return { optedOut: true, phone };
          }
        }

        if (resubKeywords.includes(upper)) {
          if (phone && phone.length >= 8 && phone.length <= 16) {
            const existing = db.getSessionContactByPhone(sessionId, phone);
            if (existing && existing.is_opted_out) {
              db.setContactOptOutByPhone(sessionId, phone, false);
              if (typeof db.removeGlobalBlocklist === 'function') {
                try {
                  const removedGlobal = db.removeGlobalBlocklist(phone);
                  if (removedGlobal) {
                    RealtimeBus.emitRealtime(
                      'contacts:changed',
                      { kind: 'global_blocklist', action: 'unblocked', count: 1 },
                      { scope: 'master' }
                    );
                  }
                } catch {}
              }
              this._emit('contacts:changed', {
                session_id: sessionId,
                kind: 'optout',
                action: 'unblocked',
                count: 1,
              });
              this._emitLog(sessionId, 'info', `Kontak ${phone} diaktifkan kembali (${upper})`);
              const session = db.getSessionById(sessionId);
              WebhookService.dispatch(session, 'contact.resubscribed', {
                phone_number: phone,
                keyword: upper,
              }).catch(() => {});
              const resubReply = String(db.getGatewaySetting('auto_resubscribe_reply', '') || '').trim();
              if (resubReply) {
                await this._enqueueAutomatedReply(sessionId, {
                  to: fromJid,
                  message: resubReply,
                  quotedMessageId,
                  triggeredBy: 'auto_resubscribe',
                });
              }
              return { resubscribed: true, phone };
            }
          }
        }
      }
    }

    if (!isGroup && typeof db.isConversationHumanHandled === 'function' && db.isConversationHumanHandled(sessionId, peerKey)) {
      this._emitLog(
        sessionId,
        'info',
        `Bot & flow dijeda untuk ${peerKey} karena mode penanganan petugas (human-handoff) sedang aktif`
      );
      return { skipped: 'human_handoff', peer: peerKey };
    }

    if (!isGroup && text) {
      if (typeof FlowEngineService?.processInboundMessage === 'function') {
        const flowRes = await FlowEngineService.processInboundMessage({
          sessionId,
          fromJid,
          resolvedPhone: phone,
          isGroup,
          body: text,
          notifyName,
        });
        if (flowRes && flowRes.handled) {
          for (let i = 0; i < (flowRes.replies || []).length; i += 1) {
            await this._enqueueAutomatedReply(sessionId, {
              to: fromJid,
              message: flowRes.replies[i],
              quotedMessageId: i === 0 ? quotedMessageId : null,
              triggeredBy: `flow:${flowRes.flowId}`,
            });
          }
          if (flowRes.handoff) {
            const session = db.getSessionById(sessionId);
            this._emit('inbox:handoff', {
              session_id: sessionId,
              peer: peerKey,
              peer_key: peerKey,
              flowId: flowRes.flowId,
              flowName: flowRes.flowName || null,
              active: true,
              human_handled_until: flowRes.handoff.humanHandledUntil,
              humanHandledUntil: flowRes.handoff.humanHandledUntil,
            });
            WebhookService.dispatch(session, 'flow.handoff', {
              peer: peerKey,
              flowId: flowRes.flowId,
              flowName: flowRes.flowName,
              humanHandledUntil: flowRes.handoff.humanHandledUntil,
            }).catch(() => {});
          }
          this._emitLog(
            sessionId,
            'info',
            `Flow #${flowRes.flowId} ("${flowRes.flowName || 'Flow'}") menanggapi ${peerKey}`
          );
          return flowRes;
        }
      }
    }

    return this._handleAutoReply(sessionId, fromJid, text, {
      resolvedPhone: phone,
      isGroup,
      senderJid,
      quotedMessageId,
      hasText,
      notifyName,
      inboundLogId,
      ephemeralSeq: activeEphemeralSeq,
    });
  }

  _doesAutoReplyMatchRule(rule, text, hasText, contextMessages = []) {
    return AutoReplySmartEngine.evaluateRuleMatch(rule, text, hasText, contextMessages).matched;
  }

  _isAutoReplyInScheduleAndAllowed(rule, { isGroup = false } = {}) {
    if (isGroup && !rule.allow_groups) return false;
    if (rule.active_days && !MessageComposer.isWithinActiveDays(rule.active_days)) {
      return false;
    }
    if (rule.active_start && rule.active_end && !MessageComposer.isWithinActiveWindow(rule.active_start, rule.active_end)) {
      return false;
    }
    return true;
  }

  _getAutoReplyCooldownRemainingSec(sessionId, rule, cooldownIdentity, nowMs) {
    const cooldownSec = Number(rule.cooldown_seconds || 0);
    if (cooldownSec <= 0) return 0;
    const key = `${sessionId}:${cooldownIdentity}:${rule.id}`;
    let lastMs = this.autoReplyCooldowns.get(key) || 0;
    if (!lastMs && typeof db.getAutoReplyCooldown === 'function') {
      lastMs = db.getAutoReplyCooldown(key, nowMs);
      if (lastMs) this.autoReplyCooldowns.set(key, lastMs);
    }
    const elapsedMs = nowMs - lastMs;
    if (elapsedMs < cooldownSec * 1000) {
      return Math.max(1, Math.ceil((cooldownSec * 1000 - elapsedMs) / 1000));
    }
    return 0;
  }

  _isAutoReplyOnCooldown(sessionId, rule, cooldownIdentity, nowMs) {
    return this._getAutoReplyCooldownRemainingSec(sessionId, rule, cooldownIdentity, nowMs) > 0;
  }

  clearAutoReplyRuleCooldowns(sessionId, ruleId) {
    const safeId = Math.floor(Number(ruleId));
    if (!sessionId || !Number.isFinite(safeId) || safeId <= 0) return;
    const prefix = `${sessionId}:`;
    const suffix = `:${safeId}`;
    for (const k of Array.from(this.autoReplyCooldowns.keys())) {
      if (k.startsWith(prefix) && k.endsWith(suffix)) {
        this.autoReplyCooldowns.delete(k);
      }
    }
  }

  async _handleAutoReply(
    sessionId,
    fromJid,
    rawBody,
    {
      resolvedPhone = null,
      isGroup = false,
      senderJid = null,
      quotedMessageId = null,
      hasText = true,
      notifyName = null,
      inboundLogId = null,
      ephemeralSeq = null,
    } = {}
  ) {
    const text = String(rawBody || '').trim();
    const rules = db.getActiveAutoReplies(sessionId);
    const isLid = String(fromJid || '').endsWith('@lid');
    const phone = resolvedPhone || (!isGroup && !isLid ? normalizePhoneDigits(String(fromJid || '').split('@')[0]) : '');
    const cooldownIdentity = isGroup ? senderJid || phone || fromJid : phone || fromJid;
    const nowMs = Date.now();

    let matched = null;
    let matchedEval = null;
    let blockedByCooldown = false;

    if (rules && rules.length > 0) {
      const normalRules = rules.filter((r) => !r.is_fallback);
      const fallbackRules = rules.filter((r) => r.is_fallback);

      const allowedNormalRules = normalRules.filter((rule) =>
        this._isAutoReplyInScheduleAndAllowed(rule, { isGroup })
      );
      const hasSmartRule = allowedNormalRules.some((r) => r.match_type === 'smart');
      let contextMessages = [];
      if (hasSmartRule && hasText && text) {
        try {
          const peerForCtx = !isGroup && !isLid && phone ? phone : fromJid;
          contextMessages = this._getEphemeralInboundContext(sessionId, peerForCtx, {
            excludeSeq: ephemeralSeq,
            withinMinutes: 5,
            limit: 4,
          });
        } catch {
          contextMessages = [];
        }
      }

      const { winner } = AutoReplySmartEngine.selectBestMatchingRule(allowedNormalRules, text, {
        hasText,
        contextMessages,
      });
      if (winner) {
        const remainSec = this._getAutoReplyCooldownRemainingSec(sessionId, winner.rule, cooldownIdentity, nowMs);
        if (remainSec > 0) {
          blockedByCooldown = true;
          this._emitLog(
            sessionId,
            'info',
            `Auto-reply "${winner.rule.keyword}" (${winner.rule.match_type}) dilewati untuk ${phone || fromJid}: jeda cooldown aktif (${remainSec} dtk)`
          );
        } else {
          matched = winner.rule;
          matchedEval = winner.evalRes;
        }
      }

      if (!matched && !blockedByCooldown) {
        for (const rule of fallbackRules) {
          if (!this._isAutoReplyInScheduleAndAllowed(rule, { isGroup })) continue;
          const remainSec = this._getAutoReplyCooldownRemainingSec(sessionId, rule, cooldownIdentity, nowMs);
          if (remainSec > 0) {
            this._emitLog(
              sessionId,
              'info',
              `Auto-reply fallback "${rule.keyword}" dilewati untuk ${phone || fromJid}: jeda cooldown aktif (${remainSec} dtk)`
            );
            break;
          }
          matched = rule;
          break;
        }
      }
    }

    if (!matched && !blockedByCooldown && !isGroup && hasText && text) {
      const aiEnabled = db.getGatewaySetting('ai_fallback_enabled', 'false') === 'true';
      const aiUrl = String(db.getGatewaySetting('ai_fallback_webhook_url', '') || '').trim();
      if (aiEnabled && aiUrl) {
        try {
          const urlCheck = await WebhookService.validateResolvedUrl(aiUrl);
          if (urlCheck.ok) {
            const reqOpts = {
              method: 'POST',
              redirect: 'manual',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                session_id: sessionId,
                peer: !isGroup && !isLid && phone ? phone : fromJid,
                from: fromJid,
                phone: phone || null,
                body: text,
                notifyName: notifyName || null,
              }),
              signal: AbortSignal.timeout(8000),
              maxBytes: 512 * 1024,
              truncateOnLimit: false,
            };
            const resp =
              typeof WebhookService._performHttpRequest === 'function'
                ? await WebhookService._performHttpRequest(aiUrl, reqOpts, urlCheck.resolvedRecord || null)
                : await fetch(aiUrl, reqOpts);
            if (resp.ok) {
              const aiData = await resp.json().catch(() => null);
              const aiReply = aiData?.reply ? String(aiData.reply).trim() : '';
              if (aiReply) {
                const storedTarget = !isGroup && !isLid && phone ? phone : fromJid;
                const logEntry = await this._enqueueAutomatedReply(sessionId, {
                  to: storedTarget,
                  message: aiReply,
                  quotedMessageId,
                  triggeredBy: 'ai_fallback',
                });
                if (logEntry) {
                  this._emitLog(sessionId, 'info', `AI Fallback membalas ke ${storedTarget}`);
                  return { ruleId: null, logId: logEntry.id, matchType: 'ai_fallback', score: 1 };
                }
              }
            }
          }
        } catch {
          // AI webhook timeout/failure fails open cleanly.
        }
      }
      return null;
    }

    if (!matched) return null;

    const session = db.getSessionById(sessionId);
    const contact = phone ? db.getSessionContactByPhone(sessionId, phone) : null;
    const composedReply = MessageComposer.composeMessage({
      body: matched.reply_text,
      variables: {
        nama: contact?.name || notifyName || '',
        pengirim: phone || fromJid,
        nomor: phone || fromJid,
        pesan: text,
        kata_kunci: matched.keyword,
        ...(contact?.custom_fields || {}),
      },
      session,
    });

    const hasMedia = Boolean(matched.media_url);
    const isLocalMedia = hasMedia && String(matched.media_url).startsWith('local://');
    const storedTarget = !isGroup && !isLid && phone ? phone : fromJid;
    const effectiveQuoteId = matched.reply_as_quote !== false && quotedMessageId ? String(quotedMessageId) : null;
    const logPayload = {
      session_id: sessionId,
      direction: 'outbound',
      target_number: storedTarget,
      message_type: hasMedia ? 'media' : 'text',
      content: composedReply,
      media_url: hasMedia ? matched.media_url : null,
      quoted_message_id: effectiveQuoteId,
      status: 'queued',
      source_channel: 'automation',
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
          `Auto-reply "${matched.keyword}" dilewati: kuota harian sesi tercapai (${resv.usedToday}/${resv.limit})`
        );
        return null;
      }
      logEntry = resv.inserted[0];
    } else {
      logEntry = db.createMessageLog(logPayload);
    }

    if (typeof db.incrementAutoReplyHitCount === 'function') {
      db.incrementAutoReplyHitCount(matched.id);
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
      const key = `${sessionId}:${cooldownIdentity}:${matched.id}`;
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
      ...(effectiveQuoteId ? { quotedMessageId: effectiveQuoteId } : {}),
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

    const freshArLog = typeof db.getMessageLogById === 'function' ? db.getMessageLogById(logEntry.id) : null;
    this._emit('message:status', freshArLog || logEntry);

    const detailSuffix = matchedEval?.reason ? ` - ${matchedEval.reason}` : '';
    this._emitLog(
      sessionId,
      'info',
      `Auto-reply "${matched.keyword}" (${matched.match_type}${detailSuffix}) membalas ke ${phone || fromJid}`
    );
    return { ruleId: matched.id, logId: logEntry.id, matchType: matched.match_type, score: matchedEval?.score ?? 1 };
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
    this._emit('contacts:changed', {
      session_id: sessionId,
      kind: 'contact',
      action: 'synced',
      count: Number(result.upserted || 0),
    });
    this._emitLog(sessionId, 'info', `Sinkronisasi ${result.upserted} kontak WhatsApp selesai`);
    return { syncedCount: result.upserted };
  }

  async syncSessionGroups(sessionId) {
    const groups = await this.getSessionGroups(sessionId);
    const result = db.upsertSessionGroups(sessionId, groups);
    const stored = db.listSessionGroups(sessionId);
    this._emit('contacts:changed', {
      session_id: sessionId,
      kind: 'group',
      action: 'synced',
      count: Number(result.upserted || 0),
    });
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

    if ((sessionRecord.driver_type || 'wwebjs') === 'cloud_api') {
      const cfg = sessionRecord.driver_config || {};
      if (!cfg.cloudPhoneNumberId || !cfg.cloudAccessToken) {
        const err = new Error('Kredensial Cloud API (cloudPhoneNumberId dan cloudAccessToken) belum lengkap');
        this._setState(sessionId, { status: 'error', qrDataUrl: null, lastError: err.message });
        db.updateSessionStatus(sessionId, 'error');
        this._emitStatus(sessionId, 'error', { lastError: err.message });
        throw err;
      }

      this._bumpGeneration(sessionId);
      this._clearReconnectTimer(sessionId);
      await this._destroyClientInstance(sessionId);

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

      const updatedCloud = db.updateSessionStatus(sessionId, 'connected', {
        phone_number: sessionRecord.phone_number || cfg.cloudPhoneNumberId,
        device_platform: 'Meta Cloud API',
        device_pushname: sessionRecord.account_name || 'Cloud API',
        touchLastActive: true,
      });

      QueueService.ensureSessionQueue(sessionId);
      QueueService.resumeSessionQueue(sessionId, { onlyIfAutoPaused: true }).catch(() => {});
      this._emit('session:ready', {
        session_id: sessionId,
        phone_number: updatedCloud?.phone_number || cfg.cloudPhoneNumberId,
        pushname: updatedCloud?.account_name || 'Cloud API',
        platform: 'Meta Cloud API',
      });
      this._emitStatus(sessionId, 'connected', {
        pushname: updatedCloud?.account_name || 'Cloud API',
        platform: 'Meta Cloud API',
      });
      this._emitLog(sessionId, 'success', `Sesi Cloud API aktif (Phone Number ID: ${cfg.cloudPhoneNumberId})`);
      WebhookService.dispatch(updatedCloud || sessionRecord, 'session.ready', {
        phone_number: updatedCloud?.phone_number || cfg.cloudPhoneNumberId,
        platform: 'Meta Cloud API',
      }).catch(() => {});
      return updatedCloud || sessionRecord;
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
      // Destroy superseded Chromium first so any hung waitForFunction aborts promptly before bounded drain.
      await this._destroyClientInstance(sessionId);
      if (prevLaunch) {
        await raceWithTimeout(prevLaunch.catch(() => {}), 3000, null);
      }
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
      const client = this._createWhatsAppClient(sessionId, sessionRecord);
      if (!this._isCurrentGeneration(sessionId, expectedGen)) {
        return updated;
      }
      this.clients.set(sessionId, client);
      this._bindClientEvents(sessionId, client, expectedGen);

      const initTimeoutMs = Number(process.env.SESSION_INIT_TIMEOUT_MS ?? 90000);
      if (Number.isFinite(initTimeoutMs) && initTimeoutMs > 0) {
        this._clearInitWatchdogTimer(sessionId);
        const initWatchTimer = setTimeout(async () => {
          if (this.initWatchdogTimers.get(sessionId) === initWatchTimer) {
            this.initWatchdogTimers.delete(sessionId);
          }
          if (
            this.shuttingDown ||
            !this._isCurrentGeneration(sessionId, expectedGen) ||
            this.clients.get(sessionId) !== client
          ) {
            return;
          }
          const stNow = this.getState(sessionId);
          if (stNow.status !== 'connecting' || stNow.manualStop) return;
          this._emitLog(
            sessionId,
            'warn',
            `Inisialisasi browser tertahan pada status connecting melebihi ${Math.round(initTimeoutMs / 1000)} detik; memulihkan ulang`
          );
          this._setState(sessionId, {
            status: 'disconnected',
            lastError: 'Inisialisasi browser melewati batas waktu',
          });
          if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
            db.updateSessionStatus(sessionId, 'disconnected');
          }
          this._emitStatus(sessionId, 'disconnected');
          await this._destroyClientInstance(sessionId, client);
          if (!this.shuttingDown && this._isCurrentGeneration(sessionId, expectedGen)) {
            this._scheduleReconnect(sessionId, expectedGen);
          }
        }, initTimeoutMs);
        initWatchTimer.unref?.();
        this.initWatchdogTimers.set(sessionId, initWatchTimer);
      }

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
          this._emitLog(sessionId, 'error', `Gagal inisialisasi browser: ${err?.message || 'Initialization failed'}`);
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

  async hibernateSession(sessionId, reason = 'idle_timeout') {
    const existing = db.getSessionById(sessionId);
    if (!existing) return null;
    if ((existing.driver_type || 'wwebjs') === 'cloud_api') {
      return existing;
    }
    if ((this.activeOutboundSends.get(sessionId) || 0) > 0) {
      return existing;
    }

    this._bumpGeneration(sessionId);
    this._clearReconnectTimer(sessionId);
    this._setState(sessionId, {
      status: 'hibernated',
      qrDataUrl: null,
      qrExpiresAt: null,
      manualStop: true,
      lastError: null,
    });

    await QueueService.pauseSessionQueue(sessionId, { auto: true, reason: 'hibernated' }).catch(() => {});
    await this._destroyClientInstance(sessionId);

    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      return null;
    }
    const updated = db.updateSessionStatus(sessionId, 'hibernated', { is_hibernated: true });
    this._emitStatus(sessionId, 'hibernated');
    this._emitLog(
      sessionId,
      'info',
      `Sesi di-hibernasi otomatis (${reason}); akan bangun otomatis ketika ada pesan baru`
    );
    WebhookService.dispatch(updated || existing, 'session.status', {
      status: 'hibernated',
      is_hibernated: true,
      reason,
    }).catch(() => {});
    return updated;
  }

  async wakeSessionIfHibernated(sessionId, { timeoutMs = 25000 } = {}) {
    const sessionRow = (typeof db.isDbOpen !== 'function' || db.isDbOpen()) ? db.getSessionById(sessionId) : null;
    if (!sessionRow) return { woke: false, status: 'missing' };

    const runtime = this.getState(sessionId);
    if (runtime.status === 'connected' && ((sessionRow.driver_type || 'wwebjs') === 'cloud_api' || this.clients.has(sessionId))) {
      return { woke: false, status: 'connected' };
    }

    const needsWake =
      sessionRow.status === 'hibernated' ||
      Boolean(sessionRow.is_hibernated) ||
      runtime.status === 'hibernated';
    if (!needsWake) {
      return { woke: false, status: runtime.status || sessionRow.status };
    }

    if (this.wakeLocks.has(sessionId)) {
      return this.wakeLocks.get(sessionId);
    }

    const wakePromise = (async () => {
      this._emitLog(sessionId, 'info', 'Membangunkan sesi dari status hibernated karena ada pesan keluar');
      await this.startSession(sessionId);
      const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 25000);
      while (Date.now() < deadline && !this.shuttingDown) {
        const curState = this.getState(sessionId);
        if (curState.status === 'connected') {
          return { woke: true, status: 'connected' };
        }
        if (['auth_failed', 'logged_out', 'qr_timeout', 'error'].includes(curState.status)) {
          return { woke: false, status: curState.status };
        }
        await sleep(250);
      }
      return { woke: false, status: this.getState(sessionId).status };
    })();

    this.wakeLocks.set(sessionId, wakePromise);
    try {
      return await wakePromise;
    } finally {
      if (this.wakeLocks.get(sessionId) === wakePromise) {
        this.wakeLocks.delete(sessionId);
      }
    }
  }

  async checkIdleHibernation() {
    if (this.shuttingDown || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
      return { hibernated: [] };
    }
    const sessions = db.getAllSessions();
    const maxBrowserMb = Number(
      db.getGatewaySetting('max_browser_rss_mb', process.env.MAX_BROWSER_RSS_MB || '0')
    ) || 0;
    const hibernated = [];
    const now = Date.now();
    for (const s of sessions) {
      if (this.shuttingDown) break;
      const idleMin = Number(s.idle_hibernate_minutes || 0);
      if ((s.driver_type || 'wwebjs') === 'cloud_api') continue;
      const runtime = this.getState(s.session_id);
      if (s.status !== 'connected' && runtime.status !== 'connected') continue;
      if (!this.clients.has(s.session_id)) continue;
      if ((this.activeOutboundSends.get(s.session_id) || 0) > 0) continue;

      if (maxBrowserMb > 0) {
        const client = this.clients.get(s.session_id);
        try {
          if (typeof client?.pupPage?.metrics === 'function') {
            const pageMetrics = await Promise.race([
              client.pupPage.metrics(),
              sleep(2500).then(() => null),
            ]);
            const jsHeapMb = Number(pageMetrics?.JSHeapUsedSize || 0) / (1024 * 1024);
            if (jsHeapMb > maxBrowserMb) {
              const qStatsMem = await QueueService.getStats(s.session_id).catch(() => null);
              const qDataMem = qStatsMem?.queues?.[s.session_id];
              if (!qDataMem || (qDataMem.waiting === 0 && qDataMem.active === 0)) {
                this._emitLog(
                  s.session_id,
                  'warn',
                  `Memori JS browser (${Math.round(jsHeapMb)} MB) melebihi batas ${maxBrowserMb} MB; mendaur ulang instance browser`
                );
                await this.stopSession(s.session_id).catch(() => {});
                if (!this.shuttingDown) {
                  await this.startSession(s.session_id).catch(() => {});
                }
                continue;
              }
            }
          }
        } catch {
          // Ignore transient CDP metric probe errors
        }
      }

      if (!idleMin || idleMin <= 0) continue;

      const lastRaw = s.last_activity_at || s.last_active || s.updated_at || s.created_at;
      const lastMs = lastRaw ? Date.parse(`${String(lastRaw).replace(' ', 'T')}Z`) : NaN;
      if (!Number.isFinite(lastMs)) continue;
      if (now - lastMs < idleMin * 60_000) continue;

      const qStats = await QueueService.getStats(s.session_id).catch(() => null);
      const qData = qStats?.queues?.[s.session_id];
      if (qData && (qData.waiting > 0 || qData.active > 0)) continue;

      const res = await this.hibernateSession(s.session_id, 'idle_timeout').catch(() => null);
      if (res?.status === 'hibernated') {
        hibernated.push(s.session_id);
      }
    }
    return { hibernated };
  }

  async handleCloudApiWebhook(sessionId, body = {}) {
    const session = (typeof db.isDbOpen !== 'function' || db.isDbOpen()) ? db.getSessionById(sessionId) : null;
    if (!session || session.driver_type !== 'cloud_api') {
      return { processedMessages: 0, processedStatuses: 0 };
    }

    const normalized = this.cloudApiDriver.normalizeInboundWebhook(body);
    let processedStatuses = 0;
    let processedMessages = 0;

    for (const st of normalized.statuses) {
      const errSummary = Array.isArray(st.errors) && st.errors.length > 0
        ? st.errors
            .map((e) => e?.message || e?.title || (e?.code ? `Cloud API Error ${e.code}` : ''))
            .filter(Boolean)
            .join('; ')
        : null;
      const updated = db.updateMessageLogByWaId(st.waMessageId, st.status, sessionId, errSummary);
      if (updated) {
        this._emit('message:status', updated);
      }
      WebhookService.dispatch(session, 'message.ack', {
        id: st.waMessageId,
        ack: st.status === 'failed' ? -1 : st.status === 'read' ? 3 : st.status === 'delivered' ? 2 : 1,
        ackName: st.status,
        to: st.recipientId || null,
        logId: updated?.id || null,
        errors: st.errors,
      }).catch(() => {});
      processedStatuses += 1;
    }

    for (const msg of normalized.messages) {
      const waMessageId = msg.waMessageId;
      const flightKey = `${sessionId}:${waMessageId}`;
      if (this.inFlightInboundWaIds.has(flightKey)) continue;
      if (this._isDuplicateInboundWaId(sessionId, waMessageId)) {
        continue;
      }
      this.inFlightInboundWaIds.add(flightKey);
      try {
        const ephemeralSeq = this._recordEphemeralInboundMessage(sessionId, msg.fromDigits || msg.from, {
          waMessageId,
          content: msg.body || '',
          messageType: msg.messageType || 'text',
        });
        db.touchSessionActivity(sessionId);

        WebhookService.dispatch(session, 'message.received', {
          id: waMessageId,
          logId: null,
          from: msg.from,
          resolvedPhone: msg.fromDigits || null,
          isGroup: false,
          notifyName: msg.senderName || null,
          body: msg.body || '',
          preview: msg.body || '',
          type: msg.messageType || 'text',
          hasMedia: Boolean(msg.hasMedia),
          mediaUrl: null,
          mimetype: msg.mediaMime || null,
          timestamp: msg.timestamp,
        }).catch(() => {});

        this._handleInboundAutomation(sessionId, msg.from, msg.body || '', {
          resolvedPhone: msg.fromDigits || '',
          isGroup: false,
          quotedMessageId: waMessageId,
          hasText: Boolean(msg.body && String(msg.body).trim()),
          notifyName: msg.senderName || null,
          inboundLogId: null,
          ephemeralSeq,
        }).catch(() => {});

        processedMessages += 1;
      } finally {
        this.inFlightInboundWaIds.delete(flightKey);
      }
    }

    return { processedMessages, processedStatuses };
  }

  async stopSession(sessionId) {
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    this._bumpGeneration(sessionId);
    this._clearReconnectTimer(sessionId);
    this._setState(sessionId, {
      status: 'stopped',
      qrDataUrl: null,
      qrExpiresAt: null,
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

    await QueueService.pauseSessionQueue(sessionId, { auto: true }).catch(() => {});
    await this._destroyClientInstance(sessionId);
    this._clearSessionEphemeralInboundCaches(sessionId);

    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      return null;
    }
    // Intentionally keep LocalAuth directory (.wwebjs_auth/session-<id>) so startSession resumes without QR scan.
    const isCloudApi = (existing?.driver_type || 'wwebjs') === 'cloud_api';
    const updated = db.updateSessionStatus(sessionId, 'stopped', { is_hibernated: !isCloudApi });
    this._emitStatus(sessionId, 'stopped');
    this._emitLog(sessionId, 'info', 'Sesi dihentikan sementara (hibernate); kredensial lokal dipertahankan');
    WebhookService.dispatch(updated || existing, 'session.status', {
      status: 'stopped',
      is_hibernated: !isCloudApi,
    }).catch(() => {});
    return updated;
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
      await raceWithTimeout(this.launchingClients.get(sessionId).catch(() => {}), 3000, null);
    }

    const client = this.clients.get(sessionId);
    if (client) {
      try {
        await raceWithTimeout(client.logout(), 4000, null);
      } catch {
        // Proceed with forced browser teardown if logout times out.
      }
    }

    await this._destroyClientInstance(sessionId);
    await this._removeAuthDirectory(sessionId);
    this._clearSessionEphemeralInboundCaches(sessionId);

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
      await raceWithTimeout(this.launchingClients.get(sessionId).catch(() => {}), 3000, null);
    }

    await QueueService.removeSessionQueue(sessionId, { obliterate: true });
    await this._destroyClientInstance(sessionId);
    await this._removeAuthDirectory(sessionId);
    this._clearSessionEphemeralInboundCaches(sessionId);

    this.states.delete(sessionId);
    this.sessionGenerations.delete(sessionId);
    this.activeOutboundSends.delete(sessionId);
    for (const k of Array.from(this.numberIdCache.keys())) {
      if (k.startsWith(`${sessionId}:`)) this.numberIdCache.delete(k);
    }
    for (const k of Array.from(this.autoReplyCooldowns.keys())) {
      if (k.startsWith(`${sessionId}:`)) this.autoReplyCooldowns.delete(k);
    }
    for (const k of Array.from(this.callReplyCooldowns.keys())) {
      if (k.startsWith(`call:${sessionId}:`)) this.callReplyCooldowns.delete(k);
    }
    for (const k of Array.from(this.inFlightInboundWaIds.values())) {
      if (String(k).startsWith(`${sessionId}:`)) this.inFlightInboundWaIds.delete(k);
    }
    for (const k of Array.from(this.apiEditedWaIds.keys())) {
      if (k.startsWith(`${sessionId}:`)) this.apiEditedWaIds.delete(k);
    }
    this._clearSessionEphemeralInboundCaches(sessionId);
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      return false;
    }
    const existingDbRow = typeof db.getSessionById === 'function' ? db.getSessionById(sessionId) : null;
    if (!existingDbRow) {
      return true;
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
    this.isRestoring = true;
    const run = (async () => {
      try {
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
      } finally {
        this.isRestoring = false;
      }
    })();
    this.restoringPromise = run;
    return run;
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
    const sessionRecord =
      payload._sessionRecord ||
      (typeof db.isDbOpen !== 'function' || db.isDbOpen() ? db.getSessionById(sessionId) : null);
    if ((sessionRecord?.driver_type || 'wwebjs') === 'cloud_api') {
      const state = this.getState(sessionId);
      if (state.status !== 'connected' && sessionRecord.status !== 'connected') {
        const err = new Error(`Session "${sessionId}" (Cloud API) belum aktif (status: ${state.status || sessionRecord.status})`);
        err.nonRetryable = false;
        throw err;
      }
      this.activeOutboundSends.set(sessionId, (this.activeOutboundSends.get(sessionId) || 0) + 1);
      try {
        const mediaSpecs = this._collectMediaSpecs(payload);
        const result = await this.cloudApiDriver.sendMessage(sessionRecord, payload, mediaSpecs);
        for (const wid of result.waMessageIds || []) {
          this._trackGatewaySentWaId(wid);
        }
        if (!payload._skipSessionTouch) {
          db.touchSessionActivity(sessionId);
        }
        const digits = normalizePhoneDigits(String(result.to || '').split('@')[0]);
        if (digits) {
          try {
            db.touchContactsLastMessaged(sessionId, [digits]);
          } catch {}
        }
        return result;
      } finally {
        const rem = (this.activeOutboundSends.get(sessionId) || 1) - 1;
        if (rem <= 0) this.activeOutboundSends.delete(sessionId);
        else this.activeOutboundSends.set(sessionId, rem);
      }
    }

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
    if (typingEnabled && typeof client.getChatById === 'function') {
      if (payload.sendAudioAsVoice === true) {
        try {
          const chat = await client.getChatById(chatId);
          if (chat && typeof chat.sendStateRecording === 'function') {
            await chat.sendStateRecording();
            await sleep(900);
            if (typeof chat.clearState === 'function') {
              await chat.clearState().catch(() => {});
            }
          }
        } catch {
          // Recording indicator is best-effort.
        }
      } else if (previewText) {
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
    }

    let sentMsg;
    const sentIds = [];
    let existingLog =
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
    if (Array.isArray(payload.groupMentions) && payload.groupMentions.length > 0) {
      baseSendOptions.groupMentions = payload.groupMentions
        .filter((g) => g && (g.id || g.groupJid))
        .map((g) => ({
          subject: String(g.subject || g.name || 'Grup').trim(),
          id: String(g.id || g.groupJid).trim(),
        }));
    }
    if (typeof payload.sendSeen === 'boolean') baseSendOptions.sendSeen = payload.sendSeen;
    if (payload.sendAudioAsVoice === true) baseSendOptions.sendAudioAsVoice = true;
    if (payload.sendMediaAsDocument === true) baseSendOptions.sendMediaAsDocument = true;
    if (payload.sendMediaAsSticker === true) baseSendOptions.sendMediaAsSticker = true;
    if (payload.sendMediaAsHd === true) baseSendOptions.sendMediaAsHd = true;
    if (payload.isViewOnce === true) baseSendOptions.isViewOnce = true;
    if (payload.sendVideoAsGif === true) baseSendOptions.sendVideoAsGif = true;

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
        const workingMediaItems =
          Array.isArray(existingLog?.media_items) && existingLog.media_items.length === mediaSpecs.length
            ? existingLog.media_items.map((it) => ({ ...it }))
            : mediaSpecs.map((sp) => ({
                url: sp.mediaRef || sp.mediaUrl || sp.url || null,
                mimetype: sp.mimetype || null,
                filename: sp.filename || null,
                ...(sp.caption !== undefined ? { caption: sp.caption } : {}),
              }));
        for (let i = resumeIdx; i < mediaSpecs.length; i += 1) {
          const rawSpec = mediaSpecs[i];
          const cachedItem = workingMediaItems[i];
          const hasCachedLocal =
            cachedItem?.url &&
            String(cachedItem.url).startsWith('local://') &&
            Boolean(mediaStore.resolveLocalMediaPath(cachedItem.url));
          const effectiveSpec =
            hasCachedLocal && !(rawSpec.mediaRef || String(rawSpec.url || '').startsWith('local://'))
              ? {
                  ...rawSpec,
                  mediaRef: cachedItem.url,
                  mediaUrl: undefined,
                  url: cachedItem.url,
                  mimetype: cachedItem.mimetype || rawSpec.mimetype,
                  filename: cachedItem.filename || rawSpec.filename,
                }
              : rawSpec;
          const built = await this._buildMessageMediaWithMeta(effectiveSpec);
          if (!built || !built.media) {
            const err = new Error('Lampiran media tidak valid atau kosong');
            err.nonRetryable = true;
            throw err;
          }
          if (
            built.isRemoteUrl &&
            built.fetchedBuffer &&
            payload.logId &&
            (typeof db.isDbOpen !== 'function' || db.isDbOpen()) &&
            typeof db.updateMessageLogMedia === 'function'
          ) {
            try {
              const stored = await mediaStore.storeBufferMediaAsync({
                buffer: built.fetchedBuffer,
                mimetype: built.resolvedMime,
                filename: built.resolvedFilename,
                subdir: 'outbound',
                skipMagicCheck: true,
              });
              if (stored) {
                const prevItem =
                  workingMediaItems[i] && typeof workingMediaItems[i] === 'object' ? workingMediaItems[i] : {};
                workingMediaItems[i] = {
                  ...prevItem,
                  url: stored.mediaRef,
                  sourceUrl: prevItem.sourceUrl || built.originalUrl,
                  mimetype: stored.mimetype,
                  filename: stored.filename,
                };
                const primaryItem = workingMediaItems[0] || workingMediaItems[i];
                const shouldRefreshContent =
                  existingLog?.content &&
                  /^\[(?:\d+\s+)?Media:\s*https?:\/\/[^\]]+\]$/i.test(String(existingLog.content).trim());
                const refreshedContent = shouldRefreshContent
                  ? workingMediaItems.length > 1
                    ? `[${workingMediaItems.length} Media: ${primaryItem.filename || primaryItem.url || 'lampiran'}]`
                    : `[Media: ${primaryItem.filename || primaryItem.url}]`
                  : undefined;
                const updatedLog = db.updateMessageLogMedia(payload.logId, {
                  media_url: primaryItem.url,
                  media_mime: primaryItem.mimetype || null,
                  media_filename: primaryItem.filename || null,
                  media_items: workingMediaItems,
                  ...(refreshedContent !== undefined ? { content: refreshedContent } : {}),
                });
                if (updatedLog) {
                  existingLog = updatedLog;
                  this._emit('message:status', updatedLog);
                }
              }
            } catch {
              // Local caching is best-effort and must not block WhatsApp delivery.
            }
          }
          const itemCaption = rawSpec.caption !== undefined ? rawSpec.caption : i === 0 ? sharedCaption : '';
          const msgRes = await client.sendMessage(chatId, built.media, {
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
        const cleanPhone = payload.contact.phone ? normalizePhoneDigits(payload.contact.phone) : '';
        const vcardText = buildVcardText({
          ...payload.contact,
          ...(cleanPhone ? { phone: cleanPhone } : {}),
        });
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
      } else if (
        payload.event &&
        typeof ScheduledEvent === 'function' &&
        payload.event.name &&
        payload.event.startTime
      ) {
        const startDt = new Date(payload.event.startTime);
        if (Number.isNaN(startDt.getTime())) {
          const err = new Error('Waktu mulai ScheduledEvent tidak valid');
          err.nonRetryable = true;
          throw err;
        }
        const endDt = payload.event.endTime ? new Date(payload.event.endTime) : null;
        const evOpts = {
          ...(payload.event.description ? { description: String(payload.event.description).trim() } : {}),
          ...(endDt && !Number.isNaN(endDt.getTime()) ? { endTime: endDt } : {}),
          ...(payload.event.location ? { location: String(payload.event.location).trim() } : {}),
          callType: ['video', 'voice', 'none'].includes(payload.event.callType) ? payload.event.callType : 'none',
          isEventCanceled: Boolean(payload.event.isEventCanceled),
        };
        const evObj = new ScheduledEvent(String(payload.event.name).trim(), startDt, evOpts);
        const msgRes = await client.sendMessage(
          chatId,
          evObj,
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
    if (!payload._skipSessionTouch) {
      db.touchSessionActivity(sessionId);
    }

    return {
      waMessageId: sentIds[0] || sentMsg?.id?._serialized || null,
      waMessageIds: sentIds,
      to: chatId,
      timestamp: sentMsg?.timestamp || Math.floor(Date.now() / 1000),
    };
  }

  async _resolveClientMessageForAction(sessionId, client, waMessageId) {
    if (!client || !waMessageId) return null;
    if (typeof client.getMessageById === 'function') {
      const direct = await client.getMessageById(waMessageId).catch(() => null);
      if (direct) return direct;
    }
    if (typeof db.getMessageLogByWaId === 'function' && typeof client.getChatById === 'function') {
      const logRow = db.getMessageLogByWaId(waMessageId, sessionId);
      const rawPeer = logRow?.sender_jid || logRow?.target_number || '';
      const jid = this._resolveChatJid(rawPeer);
      if (jid) {
        const chat = await client.getChatById(jid).catch(() => null);
        if (chat && typeof chat.fetchMessages === 'function') {
          const msgs = await chat.fetchMessages({ limit: 50 }).catch(() => []);
          const found = msgs.find((m) => m?.id?._serialized === waMessageId);
          if (found) return found;
        }
      }
    }
    return null;
  }

  async reactToMessage(sessionId, waMessageId, emoji = '') {
    const sessionRecord =
      typeof db.isDbOpen !== 'function' || db.isDbOpen() ? db.getSessionById(sessionId) : null;
    if ((sessionRecord?.driver_type || 'wwebjs') === 'cloud_api') {
      const logRow = typeof db.getMessageLogByWaId === 'function' ? db.getMessageLogByWaId(waMessageId, sessionId) : null;
      const target = logRow?.target_number || logRow?.sender_jid;
      if (!target) {
        throw new Error('Log pesan target tidak ditemukan untuk reaksi Cloud API');
      }
      return this.cloudApiDriver.sendReaction(sessionRecord, {
        to: target,
        waMessageId,
        emoji,
      });
    }

    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function' && typeof client.getChatById !== 'function') {
      throw new Error('Fitur reaksi pesan tidak didukung versi WhatsApp client ini');
    }
    const msg = await this._resolveClientMessageForAction(sessionId, client, waMessageId);
    if (!msg || typeof msg.react !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan di cache sesi');
    }
    await msg.react(String(emoji || ''));
    return { waMessageId, emoji: String(emoji || '') };
  }

  async revokeMessage(sessionId, waMessageId, everyone = true) {
    const sessRow = db.getSessionById(sessionId);
    if (sessRow && (sessRow.driver_type || 'wwebjs') === 'cloud_api') {
      throw new Error('Fitur tarik pesan (revoke) tidak didukung pada driver Meta Cloud API');
    }
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function' && typeof client.getChatById !== 'function') {
      throw new Error('Fitur tarik pesan tidak didukung versi WhatsApp client ini');
    }
    const msg = await this._resolveClientMessageForAction(sessionId, client, waMessageId);
    if (!msg || typeof msg.delete !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan di cache sesi');
    }
    await msg.delete(Boolean(everyone));
    if (typeof db.markMessageLogRevoked === 'function') {
      const updated = db.markMessageLogRevoked(waMessageId, sessionId);
      if (updated) this._emit('message:status', updated);
    }
    return { waMessageId, revokedForEveryone: Boolean(everyone) };
  }

  _resolveChatJid(rawPeer) {
    const clean = String(rawPeer || '').trim();
    if (!clean) return '';
    return clean.includes('@') ? clean : `${normalizePhoneDigits(clean)}@c.us`;
  }

  async starMessage(sessionId, { logId = null, waMessageId = null, starred = true } = {}) {
    const targetStar = Boolean(starred);
    let waSynced = false;
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (waMessageId && client && state.status === 'connected' && typeof client.getMessageById === 'function') {
      try {
        const msg = await client.getMessageById(String(waMessageId).trim());
        if (msg) {
          if (targetStar && typeof msg.star === 'function') {
            await msg.star();
            waSynced = true;
          } else if (!targetStar && typeof msg.unstar === 'function') {
            await msg.unstar();
            waSynced = true;
          }
        }
      } catch {
        // Best-effort sync to WhatsApp cache; local DB star flag still updates cleanly.
      }
    }
    const updated =
      typeof db.setMessageStarred === 'function'
        ? db.setMessageStarred({ sessionId, id: logId, waMessageId, isStarred: targetStar })
        : null;
    if (updated) {
      this._emit('message:status', updated);
    }
    return {
      log: updated,
      isStarred: targetStar,
      waSynced,
    };
  }

  async setChatArchive(sessionId, rawPeer, archived = true) {
    const jid = this._resolveChatJid(rawPeer);
    if (!jid) throw new Error('Peer chat tidak valid');
    const targetArchived = Boolean(archived);
    let waSynced = false;
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (client && state.status === 'connected' && typeof client.getChatById === 'function') {
      try {
        const chat = await client.getChatById(jid);
        if (chat) {
          if (targetArchived && typeof chat.archive === 'function') {
            await chat.archive();
            waSynced = true;
          } else if (!targetArchived && typeof chat.unarchive === 'function') {
            await chat.unarchive();
            waSynced = true;
          }
        }
      } catch {
        // Best-effort WA Web sync; DB state remains authoritative for Team Inbox.
      }
    }
    return { peer: rawPeer, isArchived: targetArchived, waSynced };
  }

  async setChatMute(sessionId, rawPeer, muted = true, durationSeconds = 8 * 3600) {
    const jid = this._resolveChatJid(rawPeer);
    if (!jid) throw new Error('Peer chat tidak valid');
    const targetMuted = Boolean(muted);
    let waSynced = false;
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (client && state.status === 'connected' && typeof client.getChatById === 'function') {
      try {
        const chat = await client.getChatById(jid);
        if (chat) {
          if (targetMuted && typeof chat.mute === 'function') {
            const safeSecs = Math.max(60, Number(durationSeconds) || 8 * 3600);
            await chat.mute(new Date(Date.now() + safeSecs * 1000));
            waSynced = true;
          } else if (!targetMuted && typeof chat.unmute === 'function') {
            await chat.unmute();
            waSynced = true;
          }
        }
      } catch {
        // Best-effort WA Web sync
      }
    }
    return { peer: rawPeer, isMuted: targetMuted, waSynced };
  }

  async getContactProfileInfo(sessionId, rawPeer) {
    const clean = String(rawPeer || '').trim();
    const isGroup = clean.endsWith('@g.us');
    const isLid = clean.endsWith('@lid');
    const digits = !isGroup && !isLid ? normalizePhoneDigits(clean.split('@')[0]) : '';
    const dbContact =
      digits && typeof db.getSessionContactByPhone === 'function'
        ? db.getSessionContactByPhone(sessionId, digits)
        : null;
    const dbGroup =
      isGroup && typeof db.getSessionGroupByIdOrJid === 'function'
        ? db.getSessionGroupByIdOrJid(sessionId, clean)
        : null;
    const isGloballyBlocked =
      digits && typeof db.isGlobalBlocklisted === 'function' ? db.isGlobalBlocklisted(digits) : false;

    let avatarUrl = null;
    let avatarDataUrl = null;
    let avatarFetchFailed = false;
    let isWaBlocked = false;
    let waName = null;
    let waAbout = null;

    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    const jid = this._resolveChatJid(clean);
    const raceNull = (promise, ms) => {
      let t = null;
      return Promise.race([
        Promise.resolve(promise).catch(() => null),
        new Promise((resolve) => {
          t = setTimeout(() => resolve(null), ms);
          if (typeof t.unref === 'function') t.unref();
        }),
      ]).finally(() => {
        if (t) clearTimeout(t);
      });
    };

    if (client && state.status === 'connected' && jid) {
      if (typeof client.getProfilePicUrl === 'function') {
        avatarUrl = (await raceNull(client.getProfilePicUrl(jid), 4000)) || null;
        if (avatarUrl && /^https?:\/\//i.test(avatarUrl)) {
          try {
            const fetchedAvatar = await WebhookService._fetchBufferWithSsrfGuard(avatarUrl, {
              maxBytes: 512 * 1024,
              timeoutMs: 3500,
              maxRedirects: 2,
            });
            const mime = String(fetchedAvatar?.mimetype || 'image/jpeg').split(';')[0].trim();
            if (mime.startsWith('image/') && fetchedAvatar?.buffer?.length > 0) {
              avatarDataUrl = `data:${mime};base64,${fetchedAvatar.buffer.toString('base64')}`;
            } else {
              avatarFetchFailed = true;
            }
          } catch {
            avatarDataUrl = null;
            avatarFetchFailed = true;
          }
        }
      }
      if (!isGroup && typeof client.getContactById === 'function') {
        const contactObj = await raceNull(client.getContactById(jid), 4000);
        if (contactObj) {
          isWaBlocked = Boolean(contactObj.isBlocked);
          waName = contactObj.pushname || contactObj.name || null;
          if (typeof contactObj.getAbout === 'function') {
            waAbout = (await raceNull(contactObj.getAbout(), 3000)) || null;
          }
        }
      }
    }

    return {
      peer: clean,
      phone: digits || clean,
      isGroup,
      contact: dbContact,
      group: dbGroup,
      isGloballyBlocked,
      isWaBlocked,
      avatarUrl,
      avatarDataUrl,
      avatarFetchFailed,
      waName,
      waAbout,
    };
  }

  async blockOrUnblockContact(sessionId, rawPeer, block = true) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    const jid = this._resolveChatJid(rawPeer);
    if (!jid || jid.endsWith('@g.us')) {
      throw new Error('Blokir kontak hanya berlaku untuk nomor personal');
    }
    if (typeof client.getContactById !== 'function') {
      throw new Error('Fitur blokir kontak tidak didukung versi WhatsApp client ini');
    }
    const contact = await client.getContactById(jid);
    if (!contact) {
      throw new Error('Kontak WhatsApp tidak ditemukan');
    }
    if (block) {
      if (typeof contact.block !== 'function') throw new Error('Metode block() tidak tersedia');
      await contact.block();
    } else {
      if (typeof contact.unblock !== 'function') throw new Error('Metode unblock() tidak tersedia');
      await contact.unblock();
    }
    return {
      peer: rawPeer,
      jid,
      blocked: Boolean(block),
    };
  }

  async getWaBlockedContacts(sessionId) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getBlockedContacts !== 'function') return [];
    const list = await client.getBlockedContacts();
    return (Array.isArray(list) ? list : []).map((c) => {
      const rawNum = c.number || String(c.id?.user || '');
      const phone = normalizePhoneDigits(rawNum) || rawNum;
      return {
        id: c.id?._serialized || '',
        number: phone,
        phone_number: phone,
        name: c.name || c.pushname || '',
        source: 'whatsapp_block',
        wa_blocked: true,
      };
    });
  }

  async getWaBlockedContactsSafe(sessionId) {
    const sessionRow =
      typeof db.isDbOpen !== 'function' || db.isDbOpen() ? db.getSessionById(sessionId) : null;
    const driverType = String(sessionRow?.driver_type || 'wwebjs');
    const state = this.getState(sessionId);
    const effectiveStatus = state?.status || sessionRow?.status || 'disconnected';

    if (driverType === 'cloud_api') {
      return {
        contacts: [],
        waConnected: effectiveStatus === 'connected',
        waSynced: false,
        driverType,
        warning:
          'Driver Meta Cloud API tidak menyediakan daftar blokir WhatsApp Web; menampilkan kontak Opt-Out dari CRM.',
      };
    }

    const client = this.clients.get(sessionId);
    if (!client || state.status !== 'connected') {
      return {
        contacts: [],
        waConnected: false,
        waSynced: false,
        driverType,
        warning: `Sesi "${sessionId}" belum terhubung ke WhatsApp Web; menampilkan daftar Opt-Out lokal yang tersimpan.`,
      };
    }

    try {
      const contacts = await this.getWaBlockedContacts(sessionId);
      return {
        contacts,
        waConnected: true,
        waSynced: true,
        driverType,
        warning: null,
      };
    } catch (err) {
      return {
        contacts: [],
        waConnected: false,
        waSynced: false,
        driverType,
        warning: err?.message || 'Gagal menyinkronkan daftar blokir dari WhatsApp',
      };
    }
  }

  async editMessage(sessionId, waMessageId, newContent) {
    const sessRow = db.getSessionById(sessionId);
    if (sessRow && (sessRow.driver_type || 'wwebjs') === 'cloud_api') {
      throw new Error('Fitur edit pesan tidak didukung pada driver Meta Cloud API');
    }
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function' && typeof client.getChatById !== 'function') {
      throw new Error('Fitur edit pesan tidak didukung versi WhatsApp client ini');
    }
    const cleanText = String(newContent || '').trim();
    if (!cleanText) {
      throw new Error('Isi pesan baru tidak boleh kosong');
    }
    const msg = await this._resolveClientMessageForAction(sessionId, client, waMessageId);
    if (!msg || typeof msg.edit !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan atau tidak mendukung pengeditan');
    }
    await msg.edit(cleanText);
    const updated =
      typeof db.markMessageLogEdited === 'function'
        ? db.markMessageLogEdited(waMessageId, cleanText, sessionId)
        : null;
    if (updated) this._emit('message:status', updated);
    this.apiEditedWaIds.set(`${sessionId}:${waMessageId}`, Date.now() + 15_000);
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

  async forwardMessage(
    sessionId,
    waMessageId,
    targetNumber,
    { sourceChannel = 'dashboard', apiKeyPrefix = null, triggeredBy = 'forward' } = {}
  ) {
    const sessRow = db.getSessionById(sessionId);
    if (sessRow && (sessRow.driver_type || 'wwebjs') === 'cloud_api') {
      throw new Error('Fitur teruskan pesan (forward) tidak didukung pada driver Meta Cloud API');
    }
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    if (typeof client.getMessageById !== 'function' && typeof client.getChatById !== 'function') {
      throw new Error('Fitur teruskan pesan tidak didukung versi WhatsApp client ini');
    }
    const msg = await this._resolveClientMessageForAction(sessionId, client, waMessageId);
    if (!msg || typeof msg.forward !== 'function') {
      throw new Error('Pesan WhatsApp tidak ditemukan di cache sesi');
    }
    const { chatId } = await this._resolveRecipientChatId(sessionId, client, targetNumber);
    this.activeOutboundSends.set(sessionId, (this.activeOutboundSends.get(sessionId) || 0) + 1);
    let forwarded = null;
    try {
      forwarded = await msg.forward(chatId);
    } finally {
      const rem = (this.activeOutboundSends.get(sessionId) || 1) - 1;
      if (rem <= 0) this.activeOutboundSends.delete(sessionId);
      else this.activeOutboundSends.set(sessionId, rem);
    }
    const forwardedWaId = forwarded?.id?._serialized || null;
    if (forwardedWaId) this._trackGatewaySentWaId(forwardedWaId);
    const preview = this._formatInboundPreview(msg) || '[Pesan Diteruskan]';
    const createdLog = db.createMessageLog({
      session_id: sessionId,
      direction: 'outbound',
      target_number: chatId,
      message_type: msg.type || 'text',
      content: preview,
      status: 'sent',
      wa_message_id: forwardedWaId,
      source_channel: sourceChannel || 'dashboard',
      api_key_prefix: apiKeyPrefix || null,
      triggered_by: triggeredBy || 'forward',
    });
    const updatedSession = db.incrementMessagesSent(sessionId);
    if (updatedSession) {
      const { api_key: _ak, webhook_secret: _ws, driver_config: _dc, ...safeSession } = updatedSession;
      safeSession.webhook_secret_configured = Boolean(updatedSession.webhook_secret);
      this._emit('session:updated', safeSession);
    }
    this._emit('message:status', createdLog);
    return { waMessageId, forwardedWaId, forwardedTo: chatId, log: createdLog };
  }

  async requestPairingCode(sessionId, phoneNumber) {
    const digits = normalizePhoneDigits(phoneNumber);
    if (digits.length < 8 || digits.length > 16) {
      throw new Error('Nomor HP untuk pairing code harus 8-16 digit (contoh: 62812xxxx)');
    }
    let client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || ['disconnected', 'stopped', 'logged_out', 'auth_failed', 'qr_timeout', 'error'].includes(state.status)) {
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

  async _downloadAndStoreInboundMedia(msg, { timeoutMs = 5000 } = {}) {
    if (!msg || !msg.hasMedia || typeof msg.downloadMedia !== 'function') return null;
    const declaredSize = Number(msg._data?.size || 0);
    if (declaredSize > MAX_INBOUND_MEDIA_BYTES) return null;
    try {
      const media = await raceWithTimeout(msg.downloadMedia(), timeoutMs, null);
      if (media && media.data) {
        const rawBytesEstimate = Math.floor((media.data.length * 3) / 4);
        if (rawBytesEstimate <= MAX_INBOUND_MEDIA_BYTES) {
          return await mediaStore.storeBase64MediaAsync({
            base64: media.data,
            mimetype: media.mimetype || 'application/octet-stream',
            filename: media.filename || `inbound_${msg.type || 'file'}`,
            subdir: 'inbound',
          });
        }
      }
    } catch {
      // Keep text preview entry if media download fails.
    }
    return null;
  }

  async syncSessionHistory(
    _sessionId,
    _opts = {}
  ) {
    // WhatsApp chat history synchronization is disabled permanently for user privacy.
    return {
      syncedMessages: 0,
      chatsScanned: 0,
      disabled: true,
      reason: 'Sinkronisasi riwayat chat WhatsApp dinonaktifkan demi privasi pengguna.',
    };
  }

  async getDeviceInfo(sessionId) {
    const client = this.clients.get(sessionId);
    const session = db.getSessionById(sessionId);
    const runtime = this.getState(sessionId);
    let battery = null;
    let waVersion = null;
    let aboutStatus = null;
    if (client && runtime.status === 'connected') {
      try {
        if (client.info && typeof client.info.getBatteryStatus === 'function') {
          battery = await raceWithTimeout(client.info.getBatteryStatus(), 2000, null);
        }
        if (typeof client.getWWebVersion === 'function') {
          waVersion = await raceWithTimeout(client.getWWebVersion(), 2000, null);
        }
        const ownJid = client.info?.wid?._serialized || null;
        if (ownJid && typeof client.getContactById === 'function') {
          aboutStatus = await raceWithTimeout(
            client.getContactById(ownJid).then((c) => (c && typeof c.getAbout === 'function' ? c.getAbout() : null)),
            1500,
            null
          );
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
      about_status: typeof aboutStatus === 'string' ? aboutStatus : null,
      battery: battery ? { level: battery.battery, plugged: Boolean(battery.plugged) } : null,
      wa_version: waVersion || null,
    };
  }

  async markPeerSeen(sessionId, rawPeer) {
    const sessionRecord =
      typeof db.isDbOpen !== 'function' || db.isDbOpen() ? db.getSessionById(sessionId) : null;
    if ((sessionRecord?.driver_type || 'wwebjs') === 'cloud_api') {
      try {
        const cleanPeer = String(rawPeer || '').trim();
        const digits = cleanPeer.endsWith('@lid') ? '' : normalizePhoneDigits(cleanPeer.split('@')[0]);
        const targetPeer = digits || cleanPeer;
        if (targetPeer) {
          const latestWaId =
            this._getLatestEphemeralInboundWaId(sessionId, targetPeer) ||
            (typeof db.getLatestInboundMessageForPeer === 'function'
              ? db.getLatestInboundMessageForPeer(sessionId, targetPeer)?.wa_message_id
              : null);
          if (latestWaId) {
            return await this.cloudApiDriver.markMessageRead(sessionRecord, latestWaId);
          }
        }
      } catch {
        // best-effort
      }
      return false;
    }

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

  _getConnectedClientOrThrow(sessionId) {
    const client = this.clients.get(sessionId);
    const state = this.getState(sessionId);
    if (!client || state.status !== 'connected') {
      throw new Error(`Session "${sessionId}" belum terhubung`);
    }
    return client;
  }

  _normalizeParticipantJid(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (s.includes('@')) return s;
    const digits = normalizePhoneDigits(s);
    if (digits.length < 8 || digits.length > 16) return '';
    return `${digits}@c.us`;
  }

  async _getConnectedGroupChat(sessionId, rawGroupId) {
    const client = this._getConnectedClientOrThrow(sessionId);
    const groupId = String(rawGroupId || '').trim();
    if (!groupId || !groupId.endsWith('@g.us')) {
      throw new Error('ID grup tidak valid (harus berakhiran @g.us)');
    }
    if (typeof client.getChatById !== 'function') {
      throw new Error('WhatsApp client tidak mendukung akses detail grup');
    }
    const chat = await client.getChatById(groupId);
    if (!chat || (!chat.isGroup && !String(chat.id?._serialized || '').endsWith('@g.us'))) {
      throw new Error('Grup WhatsApp tidak ditemukan');
    }
    return { client, chat };
  }

  async createWhatsAppGroup(
    sessionId,
    {
      title,
      participants = [],
      description = '',
      adminsOnlySend = false,
      adminsOnlyEdit = false,
      adminsOnlyAdd = false,
      membershipApproval = false,
    } = {}
  ) {
    const client = this._getConnectedClientOrThrow(sessionId);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      throw new Error('Judul grup wajib diisi');
    }
    if (typeof client.createGroup !== 'function') {
      throw new Error('WhatsApp client tidak mendukung pembuatan grup');
    }
    const participantJids = Array.from(
      new Set((participants || []).map((p) => this._normalizeParticipantJid(p)).filter(Boolean))
    );
    const result = await client.createGroup(cleanTitle, participantJids, {
      memberAddMode: Boolean(adminsOnlyAdd),
      membershipApprovalMode: Boolean(membershipApproval),
    });
    if (typeof result === 'string') {
      throw new Error(result);
    }
    const groupJid = result?.gid?._serialized || result?.id?._serialized || null;
    if (groupJid && typeof client.getChatById === 'function') {
      try {
        const chat = await client.getChatById(groupJid);
        if (chat) {
          if (description && typeof chat.setDescription === 'function') {
            await chat.setDescription(String(description).trim()).catch(() => {});
          }
          if (adminsOnlySend && typeof chat.setMessagesAdminsOnly === 'function') {
            await chat.setMessagesAdminsOnly(true).catch(() => {});
          }
          if (adminsOnlyEdit && typeof chat.setInfoAdminsOnly === 'function') {
            await chat.setInfoAdminsOnly(true).catch(() => {});
          }
        }
      } catch {}
    }
    if (groupJid) {
      db.upsertSessionGroups(sessionId, [
        {
          id: groupJid,
          name: cleanTitle,
          participantCount: Math.max(1, participantJids.length + 1),
        },
      ]);
      this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'created', count: 1 });
    }
    this._emitLog(sessionId, 'info', `Grup "${cleanTitle}" dibuat${groupJid ? ` (${groupJid})` : ''}`);
    return {
      group_jid: groupJid,
      title: cleanTitle,
      participants: result?.participants || {},
    };
  }

  async getWhatsAppGroupDetail(sessionId, groupId) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    const participants = Array.isArray(chat.participants)
      ? chat.participants.map((p) => ({
          id: p?.id?._serialized || String(p?.id || ''),
          user: p?.id?.user || String(p?.id || '').split('@')[0],
          isAdmin: Boolean(p?.isAdmin || p?.isSuperAdmin),
          isSuperAdmin: Boolean(p?.isSuperAdmin),
        }))
      : [];
    let inviteCode = null;
    if (typeof chat.getInviteCode === 'function') {
      try {
        inviteCode = await chat.getInviteCode();
      } catch {
        inviteCode = null;
      }
    }
    db.upsertSessionGroups(sessionId, [
      {
        id: chat.id?._serialized || groupId,
        name: chat.name || 'Grup WhatsApp',
        participantCount: participants.length,
      },
    ]);
    const createdDt = chat.createdAt ? new Date(chat.createdAt) : null;
    return {
      id: chat.id?._serialized || groupId,
      name: chat.name || 'Grup WhatsApp',
      description: chat.description || chat.groupMetadata?.desc || '',
      owner: chat.owner?._serialized || chat.groupMetadata?.owner?._serialized || null,
      createdAt: createdDt && !Number.isNaN(createdDt.getTime()) ? createdDt.toISOString() : null,
      participantCount: participants.length,
      participants,
      settings: {
        adminsOnlySend: Boolean(chat.groupMetadata?.announce),
        adminsOnlyEdit: Boolean(chat.groupMetadata?.restrict),
        adminsOnlyAdd: chat.groupMetadata?.memberAddMode === 'admin_add',
      },
      inviteCode: inviteCode || null,
      inviteUrl: inviteCode ? `https://chat.whatsapp.com/${inviteCode}` : null,
    };
  }

  async updateWhatsAppGroup(
    sessionId,
    groupId,
    { subject, description, adminsOnlySend, adminsOnlyEdit, adminsOnlyAdd, pictureBase64, pictureMime, deletePicture } = {}
  ) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    const results = {};

    if (subject !== undefined && String(subject).trim() && typeof chat.setSubject === 'function') {
      results.subjectUpdated = await chat.setSubject(String(subject).trim());
    }
    if (description !== undefined && typeof chat.setDescription === 'function') {
      results.descriptionUpdated = await chat.setDescription(String(description ?? ''));
    }
    if (adminsOnlySend !== undefined && typeof chat.setMessagesAdminsOnly === 'function') {
      results.adminsOnlySendUpdated = await chat.setMessagesAdminsOnly(Boolean(adminsOnlySend));
    }
    if (adminsOnlyEdit !== undefined && typeof chat.setInfoAdminsOnly === 'function') {
      results.adminsOnlyEditUpdated = await chat.setInfoAdminsOnly(Boolean(adminsOnlyEdit));
    }
    if (adminsOnlyAdd !== undefined && typeof chat.setAddMembersAdminsOnly === 'function') {
      results.adminsOnlyAddUpdated = await chat.setAddMembersAdminsOnly(Boolean(adminsOnlyAdd));
    }
    if (deletePicture === true && typeof chat.deletePicture === 'function') {
      results.pictureDeleted = await chat.deletePicture();
    } else if (pictureBase64 && typeof chat.setPicture === 'function') {
      const cleanB64 = String(pictureBase64).replace(/^data:[^;]+;base64,/, '').trim();
      const targetMime = mediaStore.sanitizeMimeType(pictureMime || 'image/jpeg') || 'image/jpeg';
      if (!targetMime.startsWith('image/')) {
        throw new Error('Foto grup harus berupa gambar (JPEG/PNG/WEBP)');
      }
      const picBuf = Buffer.from(cleanB64, 'base64');
      if (mediaStore.verifyMagicBytes && !mediaStore.verifyMagicBytes(picBuf, targetMime)) {
        throw new Error('Format isi gambar foto grup tidak valid');
      }
      const media = new MessageMedia(targetMime, cleanB64, 'group-avatar.jpg');
      results.pictureUpdated = await chat.setPicture(media);
    }

    db.upsertSessionGroups(sessionId, [
      {
        id: chat.id?._serialized || groupId,
        name: subject !== undefined && String(subject).trim() ? String(subject).trim() : chat.name || 'Grup WhatsApp',
        participantCount: Array.isArray(chat.participants) ? chat.participants.length : 0,
      },
    ]);
    this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'updated', count: 1 });
    return results;
  }

  async modifyWhatsAppGroupParticipants(sessionId, groupId, { action, participants = [] } = {}) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    const jids = Array.from(
      new Set((participants || []).map((p) => this._normalizeParticipantJid(p)).filter(Boolean))
    );
    if (jids.length === 0) {
      throw new Error('Minimal 1 nomor/JID anggota valid harus disertakan');
    }
    if (action === 'add') {
      if (typeof chat.addParticipants !== 'function') throw new Error('Method addParticipants tidak tersedia');
      const res = await chat.addParticipants(jids);
      this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'updated', count: jids.length });
      return res;
    }
    if (action === 'remove') {
      if (typeof chat.removeParticipants !== 'function') throw new Error('Method removeParticipants tidak tersedia');
      const res = await chat.removeParticipants(jids);
      this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'updated', count: jids.length });
      return res;
    }
    if (action === 'promote') {
      if (typeof chat.promoteParticipants !== 'function') throw new Error('Method promoteParticipants tidak tersedia');
      const res = await chat.promoteParticipants(jids);
      this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'updated', count: jids.length });
      return res;
    }
    if (action === 'demote') {
      if (typeof chat.demoteParticipants !== 'function') throw new Error('Method demoteParticipants tidak tersedia');
      const res = await chat.demoteParticipants(jids);
      this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'updated', count: jids.length });
      return res;
    }
    throw new Error('Aksi anggota grup harus salah satu: add, remove, promote, demote');
  }

  async revokeWhatsAppGroupInvite(sessionId, groupId) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    if (typeof chat.revokeInvite !== 'function') {
      throw new Error('Method revokeInvite tidak tersedia');
    }
    const code = await chat.revokeInvite();
    return {
      inviteCode: code || null,
      inviteUrl: code ? `https://chat.whatsapp.com/${code}` : null,
    };
  }

  async getWhatsAppGroupRequests(sessionId, groupId) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    if (typeof chat.getGroupMembershipRequests !== 'function') {
      return [];
    }
    const requests = await chat.getGroupMembershipRequests();
    return Array.isArray(requests)
      ? requests.map((r) => ({
          id: r?.id?._serialized || String(r?.id || ''),
          user: r?.id?.user || String(r?.id || '').split('@')[0],
          addedBy: r?.addedBy?._serialized || null,
          requestMethod: r?.requestMethod || null,
          timestamp: r?.t || null,
        }))
      : [];
  }

  async resolveWhatsAppGroupRequests(sessionId, groupId, { action = 'approve', requesterIds = [] } = {}) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    const cleanIds = (Array.isArray(requesterIds) ? requesterIds : [])
      .map((id) => this._normalizeParticipantJid(id))
      .filter(Boolean);
    const opts = cleanIds.length > 0 ? { requesterIds: cleanIds } : {};
    if (action === 'reject') {
      if (typeof chat.rejectGroupMembershipRequests !== 'function') {
        throw new Error('Method rejectGroupMembershipRequests tidak tersedia');
      }
      return chat.rejectGroupMembershipRequests(opts);
    }
    if (typeof chat.approveGroupMembershipRequests !== 'function') {
      throw new Error('Method approveGroupMembershipRequests tidak tersedia');
    }
    return chat.approveGroupMembershipRequests(opts);
  }

  async leaveWhatsAppGroup(sessionId, groupId) {
    const { chat } = await this._getConnectedGroupChat(sessionId, groupId);
    if (typeof chat.leave !== 'function') {
      throw new Error('Method leave tidak tersedia');
    }
    await chat.leave();
    db.deleteSessionGroup(sessionId, groupId);
    this._emit('contacts:changed', { session_id: sessionId, kind: 'group', action: 'deleted', count: 1 });
    this._emitLog(sessionId, 'info', `Keluar dari grup ${groupId}`);
    return { left: true, group_jid: groupId };
  }

  async postWhatsAppStatus(sessionId, payload = {}) {
    const client = this._getConnectedClientOrThrow(sessionId);
    const text = String(payload.text || payload.message || '').trim();
    const caption = String(payload.caption || '').trim();
    const mediaSpecs = this._collectMediaSpecs(payload);
    const options = {};
    if (payload.backgroundColor || payload.font !== undefined) {
      const parsedFont = payload.font !== undefined && Number.isFinite(Number(payload.font)) ? Number(payload.font) : undefined;
      options.extra = {
        ...(payload.backgroundColor ? { backgroundColor: String(payload.backgroundColor).trim() } : {}),
        ...(parsedFont !== undefined ? { fontStyle: parsedFont, font: parsedFont } : {}),
      };
    }

    let msgRes;
    if (mediaSpecs.length > 0) {
      const media = await this._buildMessageMedia(mediaSpecs[0]);
      if (!media) {
        throw new Error('Media status tidak valid');
      }
      msgRes = await client.sendMessage('status@broadcast', media, {
        ...options,
        caption: caption || text,
      });
    } else if (text) {
      msgRes = await client.sendMessage('status@broadcast', text, Object.keys(options).length > 0 ? options : undefined);
    } else {
      throw new Error('Teks atau media untuk Status WhatsApp wajib diisi');
    }

    const waId = msgRes?.id?._serialized || null;
    if (waId) this._trackGatewaySentWaId(waId);
    this._emitLog(sessionId, 'info', `Status WhatsApp berhasil diterbitkan${waId ? ` (${waId})` : ''}`);
    return {
      waMessageId: waId,
      timestamp: msgRes?.timestamp || Math.floor(Date.now() / 1000),
    };
  }

  async listWhatsAppStatuses(sessionId) {
    const client = this._getConnectedClientOrThrow(sessionId);
    if (typeof client.getBroadcastById !== 'function') {
      return [];
    }
    const myWid = client.info?.wid?._serialized;
    if (!myWid) return [];
    const broadcast = await client.getBroadcastById(myWid);
    const msgs = Array.isArray(broadcast?.msgs) ? broadcast.msgs : [];
    return msgs.map((m) => ({
      id: m?.id?._serialized || null,
      type: m?.type || 'chat',
      body: m?.body || '',
      hasMedia: Boolean(m?.hasMedia),
      timestamp: m?.timestamp || null,
    }));
  }

  async revokeWhatsAppStatus(sessionId, messageId) {
    const client = this._getConnectedClientOrThrow(sessionId);
    const cleanId = String(messageId || '').trim();
    if (!cleanId) throw new Error('messageId wajib diisi');
    if (typeof client.revokeStatusMessage !== 'function') {
      throw new Error('Fitur hapus status tidak tersedia pada client ini');
    }
    await client.revokeStatusMessage(cleanId);
    this._emitLog(sessionId, 'info', `Status WhatsApp ${cleanId} dihapus`);
    return { revoked: true, messageId: cleanId };
  }

  async updateWhatsAppProfile(sessionId, { displayName, aboutStatus, pictureBase64, pictureMime, deletePicture } = {}) {
    const client = this._getConnectedClientOrThrow(sessionId);
    const result = {};

    if (displayName !== undefined && String(displayName).trim() && typeof client.setDisplayName === 'function') {
      const cleanName = String(displayName).trim();
      result.displayNameUpdated = await client.setDisplayName(cleanName);
      if (result.displayNameUpdated) {
        db.updateSessionStatus(sessionId, 'connected', { device_pushname: cleanName });
      }
    }
    if (aboutStatus !== undefined && typeof client.setStatus === 'function') {
      await client.setStatus(String(aboutStatus ?? ''));
      result.aboutStatusUpdated = true;
    }
    if (deletePicture === true && typeof client.deleteProfilePicture === 'function') {
      result.pictureDeleted = await client.deleteProfilePicture();
    } else if (pictureBase64 && typeof client.setProfilePicture === 'function') {
      const cleanB64 = String(pictureBase64).replace(/^data:[^;]+;base64,/, '').trim();
      const targetMime = mediaStore.sanitizeMimeType(pictureMime || 'image/jpeg') || 'image/jpeg';
      if (!targetMime.startsWith('image/')) {
        throw new Error('Foto profil harus berupa gambar (JPEG/PNG/WEBP)');
      }
      const picBuf = Buffer.from(cleanB64, 'base64');
      if (mediaStore.verifyMagicBytes && !mediaStore.verifyMagicBytes(picBuf, targetMime)) {
        throw new Error('Format isi gambar foto profil tidak valid');
      }
      const media = new MessageMedia(targetMime, cleanB64, 'profile.jpg');
      result.pictureUpdated = await client.setProfilePicture(media);
    }
    this._emitLog(sessionId, 'info', 'Profil akun WhatsApp diperbarui');
    return result;
  }

  getSessionView(sessionRow, queueStatsMap = {}, { includeApiKey = true } = {}) {
    const runtime = this.getState(sessionRow.session_id);
    const base = { ...sessionRow };
    if (!includeApiKey) {
      base.api_key = null;
    }
    return {
      ...base,
      driver_type: base.driver_type || 'wwebjs',
      capabilities: getDriverCapabilities(base.driver_type || 'wwebjs'),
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
    for (const entry of this.authReadyTimers.values()) {
      if (entry.probeTimer) clearTimeout(entry.probeTimer);
      if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer);
    }
    this.authReadyTimers.clear();
    if (this.initWatchdogTimers) {
      for (const timer of this.initWatchdogTimers.values()) {
        clearTimeout(timer);
      }
      this.initWatchdogTimers.clear();
    }
    this.numberIdCache.clear();
    this.lidPhoneCache.clear();
    this.callReplyCooldowns.clear();
    this.autoReplyCooldowns.clear();
    this.gatewaySentWaIds.clear();
    this.apiEditedWaIds.clear();
    this.inFlightInboundWaIds.clear();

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
