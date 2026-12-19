const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const db = require('../config/db');
const { appendFileLog } = require('../utils/logger');
const mediaStore = require('../utils/mediaStore');
const RealtimeBus = require('./RealtimeBus');

const ORIGINAL_GLOBAL_FETCH = globalThis.fetch;

const TLS_CERT_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

class WebhookService {
  constructor() {
    this.io = null;
    this.circuitState = new Map();
    this.adminAlertLastSent = new Map();
    this.inFlightCount = 0;
    this.processingDueRetries = false;
    this._tlsContextCache = null;
    this._warnedTlsPaths = new Set();
    this.metrics = {
      dispatchedTotal: 0,
      deliveredTotal: 0,
      failedTotal: 0,
      circuitBlockedTotal: 0,
      durableQueuedTotal: 0,
    };
  }

  getMetrics() {
    const now = Date.now();
    let openCircuits = 0;
    for (const [k, st] of this.circuitState.entries()) {
      if (st.openUntil > now) openCircuits += 1;
      else if (now - (st.lastFailureAt || 0) > 15 * 60_000 && st.consecutiveFailures === 0) {
        this.circuitState.delete(k);
      }
    }
    return { ...this.metrics, openCircuits, inFlightCount: this.inFlightCount };
  }

  resetAllCircuits() {
    const cleared = this.circuitState.size;
    this.circuitState.clear();
    RealtimeBus.emitRealtime(
      'webhook:delivery_updated',
      { action: 'circuits_reset', cleared, openCircuits: 0 },
      { scope: 'master' }
    );
    return { cleared };
  }

  async drainInFlight(timeoutMs = 3000) {
    const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 3000);
    while (this.inFlightCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.inFlightCount === 0;
  }

  _getCircuitKey(sessionId, rawUrl) {
    try {
      const origin = new URL(rawUrl).origin;
      return `${sessionId || 'global'}:${origin}`;
    } catch {
      return `${sessionId || 'global'}:invalid`;
    }
  }

  _isCircuitOpen(key) {
    const st = this.circuitState.get(key);
    if (!st) return false;
    const now = Date.now();
    if (st.openUntil && st.openUntil > now) return true;
    if (st.openUntil && st.openUntil <= now) {
      if (st.halfOpenProbeUntil && st.halfOpenProbeUntil > now) {
        return true;
      }
      // Allow a single half-open probe after cooldown expires; siblings remain blocked until probe completes.
      st.halfOpenProbeUntil = now + 15000;
      st.openUntil = 0;
      st.consecutiveFailures = Math.max(0, Number(process.env.WEBHOOK_CB_THRESHOLD || 5) - 1);
    }
    return false;
  }

  _recordCircuitResult(key, success) {
    if (!key) return;
    if (success) {
      const hadPrev = this.circuitState.has(key);
      this.circuitState.delete(key);
      if (hadPrev) {
        const [sessionId] = String(key).split(':');
        RealtimeBus.emitRealtime(
          'webhook:delivery_updated',
          {
            session_id: sessionId || 'system',
            action: 'circuit_closed',
            circuitOpen: false,
            openCircuits: this.getMetrics().openCircuits,
          },
          sessionId && sessionId !== 'global' && sessionId !== 'system'
            ? { scope: 'session', sessionId }
            : { scope: 'master' }
        );
      }
      return;
    }
    const threshold = Math.max(2, Number(process.env.WEBHOOK_CB_THRESHOLD || 5));
    const cooldownMs = Math.max(5000, Number(process.env.WEBHOOK_CB_COOLDOWN_MS || 60000));
    const prev = this.circuitState.get(key) || { consecutiveFailures: 0, openUntil: 0, lastFailureAt: 0 };
    const nextFailures = prev.consecutiveFailures + 1;
    const openUntil = nextFailures >= threshold ? Date.now() + cooldownMs : 0;
    this.circuitState.set(key, {
      consecutiveFailures: nextFailures,
      openUntil,
      halfOpenProbeUntil: 0,
      lastFailureAt: Date.now(),
    });
    if (openUntil > 0 && prev.openUntil === 0) {
      const [sessionId] = String(key).split(':');
      RealtimeBus.emitRealtime(
        'webhook:delivery_updated',
        {
          session_id: sessionId || 'system',
          action: 'circuit_open',
          circuitOpen: true,
          openCircuits: this.getMetrics().openCircuits,
        },
        sessionId && sessionId !== 'global' && sessionId !== 'system'
          ? { scope: 'session', sessionId }
          : { scope: 'master' }
      );
      this.dispatchAdminAlert('admin.webhook_circuit_open', {
        severity: 'warning',
        session_id: sessionId || 'system',
        circuitKey: key,
        failures: nextFailures,
      }).catch(() => {});
    }
    if (this.circuitState.size > 500) {
      this.circuitState.delete(this.circuitState.keys().next().value);
    }
  }

  setSocketIO(io) {
    this.io = io;
  }

  _normalizeIpv6Hextets(rawIp) {
    let ip = String(rawIp || '').split('%')[0].toLowerCase();
    const lastColon = ip.lastIndexOf(':');
    if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
      const ipv4Part = ip.slice(lastColon + 1);
      if (net.isIPv4(ipv4Part)) {
        const octets = ipv4Part.split('.').map(Number);
        const hi = ((octets[0] << 8) | octets[1]).toString(16);
        const lo = ((octets[2] << 8) | octets[3]).toString(16);
        ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
      }
    }
    const halves = ip.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
    if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
    const full = [...left, ...Array(missing).fill('0'), ...right].map((g) => parseInt(g || '0', 16));
    if (full.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
    return full;
  }

  _extractMappedIpv4(host) {
    const clean = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (net.isIPv6(clean)) {
      const hextets = this._normalizeIpv6Hextets(clean);
      if (hextets) {
        const isV4Mapped =
          hextets[0] === 0 &&
          hextets[1] === 0 &&
          hextets[2] === 0 &&
          hextets[3] === 0 &&
          hextets[4] === 0 &&
          (hextets[5] === 0xffff || hextets[5] === 0);
        // Preserve :: and ::1 as IPv6 rather than extracting 0.0.0.0 / 0.0.0.1 unless high bits exist
        if (isV4Mapped && (hextets[5] === 0xffff || hextets[6] !== 0 || hextets[7] > 1)) {
          return `${(hextets[6] >> 8) & 255}.${hextets[6] & 255}.${(hextets[7] >> 8) & 255}.${hextets[7] & 255}`;
        }
      }
    }
    const dotted = clean.match(/^(?:(?:0+:){5}|::)ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    return dotted ? dotted[1] : null;
  }

  isBlockedIpAddress(rawIp, blockPrivate = String(process.env.BLOCK_PRIVATE_WEBHOOKS || '').toLowerCase() === 'true') {
    const clean = String(rawIp || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    const ip = this._extractMappedIpv4(clean) || clean;
    if (!ip) return true;

    if (net.isIPv6(ip)) {
      const hextets = this._normalizeIpv6Hextets(ip);
      if (!hextets) return true;
      const allZeroFirst7 = hextets.slice(0, 7).every((x) => x === 0);
      // Block :: (unspecified), fe80::/10 (link-local), ff00::/8 (multicast), and fd00:ec2::254 (AWS IPv6 IMDS).
      if (allZeroFirst7 && hextets[7] === 0) return true;
      if ((hextets[0] & 0xffc0) === 0xfe80) return true;
      if ((hextets[0] & 0xff00) === 0xff00) return true;
      if (
        hextets[0] === 0xfd00 &&
        hextets[1] === 0x0ec2 &&
        hextets.slice(2, 7).every((x) => x === 0) &&
        hextets[7] === 0x0254
      ) {
        return true;
      }
      if (blockPrivate) {
        if (allZeroFirst7 && hextets[7] === 1) return true; // ::1
        if ((hextets[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
        if (hextets[0] === 0x0064 && hextets[1] === 0xff9b) return true; // 64:ff9b::/96 NAT64
        if (hextets[0] === 0x2002) return true; // 2002::/16 6to4
        if (hextets[0] === 0x2001 && hextets[1] === 0x0000) return true; // 2001::/32 Teredo
      }
      return false;
    }

    // Always block cloud metadata (169.254.0.0/16, Alibaba 100.100.100.200) and unspecified 0.0.0.0/8.
    if (ip === '0.0.0.0' || ip.startsWith('0.') || ip.startsWith('169.254.') || ip === '100.100.100.200') {
      return true;
    }

    if (blockPrivate) {
      if (
        ip.startsWith('127.') ||
        ip.startsWith('10.') ||
        ip.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
      ) {
        return true;
      }
    }
    return false;
  }

  isValidHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

      const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
      const host = this._extractMappedIpv4(rawHost) || rawHost;
      const blockPrivate = String(process.env.BLOCK_PRIVATE_WEBHOOKS || '').toLowerCase() === 'true';

      if (
        !host ||
        host === 'metadata.google.internal' ||
        host === 'metadata' ||
        this.isBlockedIpAddress(host, blockPrivate)
      ) {
        return false;
      }

      if (
        blockPrivate &&
        (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
      ) {
        return false;
      }

      return true;
    } catch {
      return false;
    }
  }

  async validateResolvedUrl(rawUrl, options = {}) {
    if (!this.isValidHttpUrl(rawUrl)) {
      return { ok: false, reason: 'URL tidak valid atau diblokir oleh kebijakan SSRF' };
    }

    const parsed = new URL(rawUrl);
    const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const blockPrivate =
      options.blockPrivate !== undefined
        ? Boolean(options.blockPrivate)
        : String(process.env.BLOCK_PRIVATE_WEBHOOKS || '').toLowerCase() === 'true';

    if (net.isIP(rawHost)) {
      if (this.isBlockedIpAddress(rawHost, blockPrivate)) {
        return { ok: false, reason: 'Alamat IP tujuan diblokir oleh kebijakan SSRF' };
      }
      const family = net.isIPv6(rawHost) ? 6 : 4;
      const ipRec = { address: rawHost, family };
      return { ok: true, resolvedRecord: ipRec, records: [ipRec] };
    }

    const lookupFn = options.lookupFn || dns.lookup;
    try {
      const records = await lookupFn(rawHost, { all: true });
      const rawList = Array.isArray(records) ? records : records?.address ? [records] : [];
      const list = rawList.filter((rec) => rec?.address && net.isIP(String(rec.address)));
      if (list.length === 0) {
        return { ok: false, reason: 'Domain host tidak mengembalikan alamat IP yang valid' };
      }
      for (const rec of list) {
        if (this.isBlockedIpAddress(rec.address, blockPrivate)) {
          return {
            ok: false,
            reason: `DNS host mengarah ke IP terlarang (${rec.address})`,
          };
        }
      }
      const firstAddr = String(list[0].address);
      return {
        ok: true,
        resolvedRecord: {
          address: firstAddr,
          family: list[0].family || (net.isIPv6(firstAddr) ? 6 : 4),
        },
        records: list,
      };
    } catch {
      return {
        ok: false,
        reason: 'Domain webhook/media tidak dapat di-resolve oleh DNS',
      };
    }
  }

  /**
   * Returns true when IP belongs to a legitimate private/internal range (never metadata/unspecified).
   * @param {string} rawIp
   * @returns {boolean}
   */
  isPrivateInternalIp(rawIp) {
    const clean = String(rawIp || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
    const ip = this._extractMappedIpv4(clean) || clean;
    if (!ip || !net.isIP(ip)) return false;
    return !this.isBlockedIpAddress(ip, false) && this.isBlockedIpAddress(ip, true);
  }

  /**
   * Detects Node.js/OpenSSL certificate verification errors (direct or wrapped in err.cause).
   * @param {Error|any} err
   * @returns {boolean}
   */
  isTlsCertificateError(err) {
    if (!err) return false;
    const code = String(err.code || err.cause?.code || '');
    if (TLS_CERT_ERROR_CODES.has(code)) return true;
    const msg = String(err.message || err.cause?.message || '');
    return /unable to verify the first certificate|self[- ]signed certificate|unable to get local issuer certificate|certificate has expired|hostname\/ip does not match certificate/i.test(
      msg
    );
  }

  /**
   * Normalizes opaque TLS errors into actionable diagnostics referencing the failing HTTPS origin.
   * @param {Error|any} err
   * @param {string} targetUrl
   * @returns {Error}
   */
  _normalizeTlsRequestError(err, targetUrl) {
    if (!err || !this.isTlsCertificateError(err)) return err;
    const rawCode = String(err.code || err.cause?.code || 'TLS_CERT_ERROR');
    const rawMsg = String(err.cause?.message || err.message || rawCode);
    let origin = targetUrl;
    try {
      origin = new URL(targetUrl).origin;
    } catch {}

    let friendly;
    if (rawCode === 'ERR_TLS_CERT_ALTNAME_INVALID') {
      friendly = `Sertifikat SSL/TLS server HTTPS (${origin}) tidak cocok dengan hostname/IP tujuan (${rawCode}). Periksa sertifikat server, gunakan CUSTOM_CA_CERT_PATH, atau daftarkan host privat di ALLOW_INSECURE_TLS_HOSTS.`;
    } else if (rawCode === 'CERT_HAS_EXPIRED' || rawCode === 'CERT_NOT_YET_VALID') {
      friendly = `Sertifikat SSL/TLS server HTTPS (${origin}) kedaluwarsa atau belum berlaku (${rawCode}). Perbarui sertifikat pada server tujuan.`;
    } else {
      friendly = `Verifikasi sertifikat SSL/TLS gagal saat mengakses ${origin} (${rawCode}: ${rawMsg}). Pastikan rantai sertifikat penuh/Root CA terpercaya (TRUST_SYSTEM_CA / CUSTOM_CA_CERT_PATH), matikan redirect HTTP->HTTPS di server asal, atau tambahkan host privat ke ALLOW_INSECURE_TLS_HOSTS jika memang diperlukan.`;
    }

    const normalized = new Error(friendly);
    normalized.code = rawCode;
    normalized.cause = err;
    normalized.tlsTargetUrl = origin;
    normalized.nonRetryable = true;
    return normalized;
  }

  _normalizeHostToken(rawToken) {
    return String(rawToken || '')
      .trim()
      .toLowerCase()
      .replace(/^\[([^\]]+)\](:\d+)?$/, '$1$2')
      .replace(/\.+$/, '');
  }

  _withDefaultRequestHeaders(headers = {}) {
    const out = { ...(headers || {}) };
    const hasAccept = Object.keys(out).some((key) => key.toLowerCase() === 'accept');
    if (!hasAccept) {
      out.Accept = '*/*';
    }
    return out;
  }

  _getEffectiveInsecureTlsConfig() {
    let dbAllowAllInternal = false;
    let dbRawHosts = '';
    try {
      if (typeof db.getGatewaySetting === 'function') {
        dbAllowAllInternal = String(db.getGatewaySetting('allow_insecure_internal_tls', 'false')).toLowerCase() === 'true';
        dbRawHosts = String(db.getGatewaySetting('allow_insecure_tls_hosts', '') || '').trim();
      }
    } catch {
      // Ignore DB lookup errors when running standalone unit tests without an open SQLite handle.
    }
    const envAllowAllInternal = String(process.env.ALLOW_INSECURE_INTERNAL_TLS || '').toLowerCase() === 'true';
    const envRawHosts = String(process.env.ALLOW_INSECURE_TLS_HOSTS || '').trim();
    const combinedHosts = [envRawHosts, dbRawHosts]
      .filter(Boolean)
      .join(',');
    return {
      allowAllInternal: envAllowAllInternal || dbAllowAllInternal,
      rawHosts: combinedHosts,
    };
  }

  /**
   * Checks whether TLS certificate verification can be relaxed for a verified private LAN host.
   * Never allows public IPs or unresolved public hostnames to bypass verification.
   */
  _isInsecureTlsAllowedForTarget(parsedUrl, resolvedRecord = null) {
    if (!parsedUrl || parsedUrl.protocol !== 'https:') return false;
    const cleanHost = this._normalizeHostToken(parsedUrl.hostname);
    const mappedHostIp = this._extractMappedIpv4(cleanHost) || cleanHost;
    const rawPinned = String(resolvedRecord?.address || '')
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0];
    const targetIp =
      rawPinned && net.isIP(rawPinned)
        ? this._extractMappedIpv4(rawPinned) || rawPinned
        : net.isIP(mappedHostIp)
          ? mappedHostIp
          : '';

    if (!targetIp || !this.isPrivateInternalIp(targetIp)) {
      return false;
    }

    const { allowAllInternal, rawHosts } = this._getEffectiveInsecureTlsConfig();
    if (allowAllInternal) {
      return true;
    }

    if (!rawHosts) return false;

    const portSuffix = parsedUrl.port ? `:${parsedUrl.port}` : '';
    const allowedEntries = rawHosts
      .split(/[;,]/)
      .map((item) => this._normalizeHostToken(item))
      .filter(Boolean);

    return allowedEntries.some((entry) => {
      if (entry === cleanHost || entry === mappedHostIp || entry === targetIp) return true;
      if (portSuffix && (entry === `${cleanHost}${portSuffix}` || entry === `${targetIp}${portSuffix}`)) {
        return true;
      }
      return false;
    });
  }

  /**
   * Builds and caches a SecureContext combining default CAs, OS System CAs (Node 24+), and custom PEM files.
   */
  _getTlsTrustContext() {
    const trustSystemEnv = String(process.env.TRUST_SYSTEM_CA ?? '').trim().toLowerCase();
    const trustSystemCa = trustSystemEnv !== 'false' && trustSystemEnv !== '0';
    const rawCustomPaths = String(process.env.CUSTOM_CA_CERT_PATH || '')
      .split(/[;,]/)
      .map((p) => p.trim())
      .filter(Boolean);

    const fileStats = [];
    for (const filePath of rawCustomPaths) {
      try {
        const st = fs.statSync(filePath);
        if (st.isFile()) {
          fileStats.push({ filePath, sig: `${st.mtimeMs}:${st.size}` });
        }
      } catch (err) {
        if (!this._warnedTlsPaths.has(filePath)) {
          this._warnedTlsPaths.add(filePath);
          appendFileLog('warn', `[TLS] CUSTOM_CA_CERT_PATH tidak dapat dibaca (${filePath}): ${err.message}`);
        }
      }
    }

    const systemSupported = typeof tls.getCACertificates === 'function';
    const useSystemCa = trustSystemCa && systemSupported;
    if (!useSystemCa && fileStats.length === 0) {
      this._tlsContextCache = null;
      return null;
    }

    const cacheKey = `${useSystemCa ? 'sys1' : 'sys0'}|${fileStats.map((f) => `${f.filePath}@${f.sig}`).join('|')}`;
    if (this._tlsContextCache?.key === cacheKey) {
      return this._tlsContextCache;
    }

    const baseCerts = systemSupported ? tls.getCACertificates('default') : tls.rootCertificates;
    const sysCerts = useSystemCa ? tls.getCACertificates('system') : [];
    const customPems = [];
    for (const entry of fileStats) {
      try {
        const pem = fs.readFileSync(entry.filePath, 'utf8').trim();
        if (pem) customPems.push(pem);
      } catch (err) {
        if (!this._warnedTlsPaths.has(entry.filePath)) {
          this._warnedTlsPaths.add(entry.filePath);
          appendFileLog('warn', `[TLS] Gagal membaca CUSTOM_CA_CERT_PATH (${entry.filePath}): ${err.message}`);
        }
      }
    }

    if (!useSystemCa && customPems.length === 0) {
      this._tlsContextCache = null;
      return null;
    }

    const combinedCa = Array.from(new Set([...baseCerts, ...sysCerts, ...customPems]));
    const secureContext = tls.createSecureContext({ ca: combinedCa });
    this._tlsContextCache = { key: cacheKey, secureContext };
    return this._tlsContextCache;
  }

  _getHttpsRequestOptions(parsedUrl, resolvedRecord = null) {
    if (this._isInsecureTlsAllowedForTarget(parsedUrl, resolvedRecord)) {
      return {
        agent: false,
        rejectUnauthorized: false,
      };
    }
    const trustCtx = this._getTlsTrustContext();
    return {
      agent: false,
      rejectUnauthorized: true,
      ...(trustCtx?.secureContext ? { secureContext: trustCtx.secureContext } : {}),
    };
  }

  _buildPinnedRequestResponse(
    targetUrl,
    { method = 'GET', headers = {}, body = null, signal, resolvedRecord, maxBytes = 0, truncateOnLimit = false }
  ) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(targetUrl);
      const isHttps = parsed.protocol === 'https:';
      const transport = isHttps ? https : http;
      let settled = false;
      const safeResolve = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const safeReject = (err) => {
        if (!settled) {
          settled = true;
          reject(this._normalizeTlsRequestError(err, targetUrl));
        }
      };

      const pinnedAddress =
        resolvedRecord?.address && net.isIP(String(resolvedRecord.address))
          ? String(resolvedRecord.address)
          : '';
      const reqHeaders = this._withDefaultRequestHeaders(headers);
      const httpsOptions = isHttps ? this._getHttpsRequestOptions(parsed, resolvedRecord) : {};
      const req = transport.request(
        parsed,
        {
          method,
          headers: reqHeaders,
          ...httpsOptions,
          lookup: pinnedAddress
            ? (_hostname, opts, cb) => {
                const family = resolvedRecord.family || (net.isIPv6(pinnedAddress) ? 6 : 4);
                if (opts && opts.all) {
                  return cb(null, [{ address: pinnedAddress, family }]);
                }
                return cb(null, pinnedAddress, family);
              }
            : undefined,
        },
        (res) => {
          const headerMap = new Headers();
          for (const [k, v] of Object.entries(res.headers || {})) {
            if (Array.isArray(v)) {
              v.forEach((item) => headerMap.append(k, String(item)));
            } else if (v !== undefined) {
              headerMap.set(k, String(v));
            }
          }
          const chunks = [];
          let totalBytes = 0;
          let limitHit = false;
          const finishResponse = () => {
            const rawBuf = Buffer.concat(chunks);
            const slicedBuf = maxBytes > 0 && rawBuf.length > maxBytes ? rawBuf.subarray(0, maxBytes) : rawBuf;
            safeResolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode || 0,
              headers: headerMap,
              body: null,
              arrayBuffer: async () =>
                slicedBuf.buffer.slice(slicedBuf.byteOffset, slicedBuf.byteOffset + slicedBuf.byteLength),
              text: async () => slicedBuf.toString('utf8'),
              json: async () => JSON.parse(slicedBuf.toString('utf8')),
            });
          };

          res.on('data', (chunk) => {
            if (limitHit || settled) return;
            totalBytes += chunk.byteLength || chunk.length || 0;
            if (maxBytes > 0 && totalBytes > maxBytes) {
              limitHit = true;
              if (truncateOnLimit) {
                const remain = Math.max(0, maxBytes - (totalBytes - chunk.length));
                if (remain > 0) chunks.push(chunk.subarray(0, remain));
                res.destroy();
                finishResponse();
                return;
              }
              const err = new Error(`Ukuran respons melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
              err.nonRetryable = true;
              res.destroy();
              req.destroy(err);
              safeReject(err);
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (!limitHit) finishResponse();
          });
          res.on('error', (err) => {
            if (!limitHit) safeReject(err);
          });
        }
      );

      req.on('error', safeReject);

      const onAbort = () => {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        req.destroy(abortErr);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('close', () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      });
      if (body) req.write(body);
      req.end();
    });
  }

  async _performHttpRequest(targetUrl, fetchInit = {}, resolvedRecord = null) {
    // Use native pinned lookup when global fetch isn't mocked in tests to prevent DNS rebinding TOCTOU.
    if (globalThis.fetch !== ORIGINAL_GLOBAL_FETCH || !resolvedRecord) {
      try {
        return await globalThis.fetch(targetUrl, fetchInit);
      } catch (err) {
        throw this._normalizeTlsRequestError(err, targetUrl);
      }
    }
    return this._buildPinnedRequestResponse(targetUrl, {
      method: fetchInit.method || 'GET',
      headers: fetchInit.headers || {},
      body: fetchInit.body || null,
      signal: fetchInit.signal,
      resolvedRecord,
      maxBytes: Number(fetchInit.maxBytes || 0),
      truncateOnLimit: Boolean(fetchInit.truncateOnLimit),
    });
  }

  buildSignature(rawBody, secret) {
    if (!secret) return '';
    return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  }

  emitLog(sessionId, level, message, extra = {}) {
    if (level === 'error' || level === 'warn') {
      appendFileLog(level, `[Webhook:${sessionId}] ${message}`);
    }
    if (!this.io) return;
    this.io.emit('session:log', {
      session_id: sessionId,
      level,
      message,
      timestamp: new Date().toISOString(),
      ...extra,
    });
  }

  _emitDeliveryUpdate(entry = {}) {
    try {
      const sid = entry.session_id || null;
      const metricsNow = this.getMetrics();
      RealtimeBus.emitRealtime(
        'webhook:delivery_updated',
        {
          session_id: sid || 'system',
          logId: entry.id || entry.logId || null,
          endpointId: entry.endpoint_id ?? entry.endpointId ?? null,
          event: entry.event || null,
          status: entry.status || (entry.success ? 'delivered' : 'failed'),
          success: entry.success !== undefined ? Boolean(entry.success) : undefined,
          http_status: entry.http_status ?? null,
          attempt: Number(entry.attempt || 0),
          openCircuits: metricsNow.openCircuits,
          deliveredTotal: metricsNow.deliveredTotal,
          failedTotal: metricsNow.failedTotal,
          action: entry.action || 'delivery',
        },
        sid && sid !== 'system' ? { scope: 'session', sessionId: sid } : { scope: 'master' }
      );
    } catch {}
  }

  _recordWebhookLog(entry) {
    try {
      if (entry.session_id && db.getSessionById(entry.session_id)) {
        const created = db.createWebhookLog(entry);
        this._emitDeliveryUpdate({
          ...entry,
          id: created?.id || null,
        });
      }
    } catch {
      // Ignore DB logging when unit tests call WebhookService without an initialized DB.
    }
  }

  async _readCappedBody(response, maxBytes = 16384) {
    if (!response?.body || typeof response.body.getReader !== 'function') {
      const txt = await response.text().catch(() => '');
      return txt.slice(0, maxBytes);
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(Buffer.from(value));
          total += value.byteLength || value.length || 0;
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
  }

  async _extractMediaHttpErrorDetail(res) {
    try {
      const rawBody = (await this._readCappedBody(res, 2048)).trim();
      if (!rawBody) return '';
      const contentType = String(res?.headers?.get?.('content-type') || '').toLowerCase();
      if (contentType.includes('json') || rawBody.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawBody);
          const msg = parsed?.detail || parsed?.message || parsed?.error || parsed?.title || '';
          const clean = String(msg).replace(/\s+/g, ' ').trim();
          if (clean) return clean.slice(0, 180);
        } catch {
          // Fall through to HTML/text cleanup
        }
      }
      if (contentType.includes('html') || /^<!doctype|^<html/i.test(rawBody)) {
        const titleMatch = rawBody.match(/<title[^>]*>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1]) {
          return `halaman HTML (${titleMatch[1].replace(/\s+/g, ' ').trim().slice(0, 100)})`;
        }
        return 'halaman HTML';
      }
      return rawBody.replace(/\s+/g, ' ').slice(0, 160);
    } catch {
      return '';
    }
  }

  _buildHttpsPathRecoveryUrl(rawUrl, redirectedUrl, resolvedRecord = null) {
    try {
      const origParsed = new URL(rawUrl);
      const redirParsed = new URL(redirectedUrl);
      if (origParsed.protocol !== 'http:' || redirParsed.protocol !== 'https:') return null;
      if (!origParsed.pathname || origParsed.pathname === '/') return null;

      const origHost = this._normalizeHostToken(origParsed.hostname);
      const redirHost = this._normalizeHostToken(redirParsed.hostname);
      if (!origHost || origHost !== redirHost) return null;

      const rawPinned = String(resolvedRecord?.address || '')
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .split('%')[0];
      const targetIp =
        rawPinned && net.isIP(rawPinned)
          ? this._extractMappedIpv4(rawPinned) || rawPinned
          : net.isIP(origHost)
            ? this._extractMappedIpv4(origHost) || origHost
            : '';
      if (!targetIp || !this.isPrivateInternalIp(targetIp)) {
        return null;
      }

      if (redirParsed.pathname === origParsed.pathname) return null;
      const recoveryUrl = new URL(`${origParsed.pathname}${origParsed.search}`, redirParsed.origin).toString();
      return recoveryUrl === redirectedUrl ? null : recoveryUrl;
    } catch {
      return null;
    }
  }

  async _fetchBufferWithSsrfGuard(rawUrl, options = {}) {
    const maxBytes = Number(options.maxBytes || 30 * 1024 * 1024);
    const timeoutMs = Number(options.timeoutMs || 15000);
    const maxRedirects = Number(options.maxRedirects ?? 2);
    let currentUrl = rawUrl;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const check = await this.validateResolvedUrl(currentUrl, options);
      if (!check.ok) {
        const err = new Error(check.reason || 'URL ditolak kebijakan SSRF');
        err.nonRetryable = true;
        throw err;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await this._performHttpRequest(
          currentUrl,
          {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: this._withDefaultRequestHeaders({
              'User-Agent': 'wa-multi-gateway/1.0',
              ...(options.headers || {}),
            }),
            maxBytes,
          },
          check.resolvedRecord || null
        );
        if (res.status >= 300 && res.status < 400) {
          res.body?.cancel?.().catch(() => {});
          const location = res.headers.get('location');
          if (!location || hop >= maxRedirects) {
            const err = new Error('Redirect media tidak diizinkan atau melebihi batas');
            err.nonRetryable = true;
            throw err;
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        if (!res.ok) {
          const serverDetail = await this._extractMediaHttpErrorDetail(res);
          res.body?.cancel?.().catch(() => {});
          if (
            !options._skipHttpsPathRecovery &&
            (res.status === 404 || res.status === 400 || res.status === 405) &&
            currentUrl !== rawUrl
          ) {
            const recoveryUrl = this._buildHttpsPathRecoveryUrl(rawUrl, currentUrl, check.resolvedRecord);
            if (recoveryUrl) {
              clearTimeout(timer);
              return await this._fetchBufferWithSsrfGuard(recoveryUrl, {
                ...options,
                _skipHttpsPathRecovery: true,
              });
            }
          }
          const detailSuffix = serverDetail ? `: ${serverDetail}` : '';
          const urlNote =
            currentUrl !== rawUrl && !options._skipHttpsPathRecovery
              ? ` pada ${currentUrl} setelah redirect dari ${rawUrl}`
              : options._skipHttpsPathRecovery
                ? ` pada ${currentUrl}`
                : '';
          const err = new Error(`Gagal mengunduh media URL (HTTP ${res.status}${detailSuffix})${urlNote}`);
          err.nonRetryable = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
          throw err;
        }

        const contentLen = Number(res.headers.get('content-length') || 0);
        if (contentLen > maxBytes) {
          const err = new Error(`Ukuran media remote melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
          err.nonRetryable = true;
          throw err;
        }

        const mimetype =
          String(res.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim();
        const dispositionFilename =
          mediaStore.parseContentDispositionFilename(res.headers.get('content-disposition')) || null;
        if (!res.body || typeof res.body.getReader !== 'function') {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > maxBytes) {
            const err = new Error(`Ukuran media remote melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
            err.nonRetryable = true;
            throw err;
          }
          return { buffer: buf, mimetype, url: currentUrl, filename: dispositionFilename };
        }

        const reader = res.body.getReader();
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              total += value.byteLength || value.length || 0;
              if (total > maxBytes) {
                const err = new Error(`Ukuran media remote melebihi batas (${Math.round(maxBytes / (1024 * 1024))} MB)`);
                err.nonRetryable = true;
                throw err;
              }
              chunks.push(Buffer.from(value));
            }
          }
        } finally {
          reader.cancel().catch(() => {});
        }
        return { buffer: Buffer.concat(chunks), mimetype, url: currentUrl, filename: dispositionFilename };
      } finally {
        clearTimeout(timer);
      }
    }
    const err = new Error('Terlalu banyak pengalihan URL media');
    err.nonRetryable = true;
    throw err;
  }

  _isEventSubscribed(session, event) {
    if (!session?.webhook_events || event === 'webhook.test' || event === 'webhook.retry') return true;
    try {
      const parsed =
        typeof session.webhook_events === 'string'
          ? JSON.parse(session.webhook_events)
          : session.webhook_events;
      if (!Array.isArray(parsed) || parsed.length === 0) return true;
      return parsed.includes('*') || parsed.includes(event);
    } catch {
      return true;
    }
  }

  async dispatch(session, event, data, options = {}) {
    const resPrimary = await this._dispatchToSingleTarget(
      session,
      options.overrideUrl || session?.webhook_url,
      session?.webhook_secret || process.env.WEBHOOK_SECRET || session?.api_key || '',
      event,
      data,
      {
        ...options,
        endpointId: options.endpointId || null,
        sessionEventsRaw: options.sessionEventsRaw ?? session?.webhook_events,
      }
    );

    if (
      !options.overrideUrl &&
      !options.singleEndpointOnly &&
      !options.skipExtraEndpoints &&
      session?.session_id &&
      typeof db.isDbOpen === 'function' &&
      db.isDbOpen() &&
      typeof db.listWebhookEndpoints === 'function'
    ) {
      let endpoints = [];
      try {
        endpoints = db.listWebhookEndpoints(session.session_id, { activeOnly: true });
      } catch {
        endpoints = [];
      }
      if (endpoints.length > 0) {
        await Promise.allSettled(
          endpoints.map((ep) =>
            this._dispatchToSingleTarget(
              session,
              ep.url,
              ep.secret || session?.webhook_secret || process.env.WEBHOOK_SECRET || session?.api_key || '',
              event,
              data,
              {
                ...options,
                endpointId: ep.id,
                sessionEventsRaw: ep.events,
                retries: ep.max_retries ?? options.retries,
                timeoutMs: ep.timeout_ms ?? options.timeoutMs,
              }
            )
          )
        );
      }
    }

    return resPrimary;
  }

  _buildRetryDelaySec(attemptCount = 1) {
    const schedule = [5, 30, 120, 300, 900];
    const idx = Math.min(Math.max(Number(attemptCount || 1) - 1, 0), schedule.length - 1);
    return schedule[idx];
  }

  _computeNextRetrySqlite(delaySec) {
    return new Date(Date.now() + delaySec * 1000).toISOString().slice(0, 19).replace('T', ' ');
  }

  async _dispatchToSingleTarget(session, initialUrl, secret, event, data, options = {}) {
    if (!session || !this.isValidHttpUrl(initialUrl)) {
      return { delivered: false, success: false, skipped: true, reason: 'no valid webhook_url' };
    }
    const subSession =
      options.sessionEventsRaw !== undefined
        ? { ...session, webhook_events: options.sessionEventsRaw }
        : session;
    if (!this._isEventSubscribed(subSession, event)) {
      return { delivered: false, success: false, skipped: true, reason: 'event filtered by session settings' };
    }

    const payload =
      options.prebuiltPayload ||
      {
        event,
        session_id: session.session_id,
        account_name: session.account_name,
        category: session.category,
        timestamp: new Date().toISOString(),
        data,
      };

    const rawBody = options.prebuiltRawBody || JSON.stringify(payload);
    const storedPayloadJson =
      rawBody.length <= 16384
        ? rawBody
        : JSON.stringify({
            event,
            session_id: session.session_id,
            timestamp: payload.timestamp,
            truncated: true,
            preview: rawBody.slice(0, 12000),
          });
    const rawRetries = Number(options.retries ?? options.maxRetries ?? process.env.WEBHOOK_RETRIES ?? 2);
    const maxRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.min(5, Math.floor(rawRetries))) : 2;
    const syncCap = maxRetries + 1;
    const maxAttempts =
      options.maxAttempts !== undefined
        ? Math.max(syncCap, Math.min(12, Number(options.maxAttempts)))
        : Math.max(syncCap + 2, 5);

    const circuitKey = this._getCircuitKey(session.session_id, initialUrl);
    if (!options.bypassCircuitBreaker && this._isCircuitOpen(circuitKey)) {
      this.metrics.circuitBlockedTotal += 1;
      if (!options.existingLogId) {
        this._recordWebhookLog({
        session_id: session.session_id,
        endpoint_id: options.endpointId || null,
        delivery_id: options.deliveryId || crypto.randomUUID(),
        event,
        target_url: initialUrl,
        http_status: null,
        response_snippet: null,
        success: false,
        attempt: 0,
        max_attempts: maxAttempts,
        status: 'skipped',
        status_reason: 'circuit_open',
        error_message: 'Circuit breaker aktif — pengiriman dilewati sementara',
        payload_json: storedPayloadJson,
        full_payload_json: rawBody,
      });
      }
      return { delivered: false, success: false, skipped: true, reason: 'circuit_open' };
    }
    const maxConcurrent = Math.max(5, Number(process.env.WEBHOOK_MAX_CONCURRENT || 25));
    const deliveryId = options.deliveryId || crypto.randomUUID();
    if (!options.bypassQueueLimit && this.inFlightCount >= maxConcurrent) {
      this.metrics.durableQueuedTotal += 1;
      this.emitLog(session.session_id, 'info', `Webhook ${event} dimasukkan ke antrean tunda persisten`);
      if (!options.existingLogId) {
        this._recordWebhookLog({
          session_id: session.session_id,
          endpoint_id: options.endpointId || null,
          delivery_id: deliveryId,
          event,
          target_url: initialUrl,
          http_status: null,
          response_snippet: null,
          success: false,
          attempt: 0,
          max_attempts: maxAttempts,
          status: 'queued',
          next_retry_at: this._computeNextRetrySqlite(2),
          status_reason: 'webhook_queue_buffered',
          error_message: 'Antrean paralel penuh — dijadwalkan di antrean persisten',
          payload_json: storedPayloadJson,
          full_payload_json: rawBody,
        });
      }
      return { delivered: false, success: false, queued: true, reason: 'webhook_queue_buffered', deliveryId };
    }

    const timeoutMs = Number.isFinite(Number(options.timeoutMs ?? process.env.WEBHOOK_TIMEOUT_MS))
      ? Math.max(500, Number(options.timeoutMs ?? process.env.WEBHOOK_TIMEOUT_MS))
      : 5000;
    const timestampSec = String(Math.floor(Date.now() / 1000));
    const signature = this.buildSignature(rawBody, secret);
    const signatureV2 = secret ? this.buildSignature(`${timestampSec}.${rawBody}`, secret) : '';

    let lastError = null;
    let lastStatus = null;
    let lastSnippet = '';
    let attemptsMade = Number(options.startingAttempt || 0);
    let activeTargetUrl = initialUrl;
    this.metrics.dispatchedTotal += 1;
    this.inFlightCount += 1;
    let handledFinal = false;

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        attemptsMade += 1;
        let currentUrl = initialUrl;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);

        try {
          let response = null;
          for (let hop = 0; hop <= 2; hop += 1) {
            const dnsCheck = await this.validateResolvedUrl(currentUrl, {
              lookupFn: options.lookupFn,
              blockPrivate: options.blockPrivate,
            });
            if (!dnsCheck.ok) {
              if (!options.existingLogId) {
                this._recordWebhookLog({
                  session_id: session.session_id,
                  endpoint_id: options.endpointId || null,
                  delivery_id: deliveryId,
                  event,
                  target_url: currentUrl,
                  http_status: null,
                  response_snippet: null,
                  success: false,
                  attempt: hop === 0 ? 0 : attemptsMade,
                  status: 'dead_letter',
                  status_reason: 'ssrf_blocked',
                  error_message: dnsCheck.reason,
                  payload_json: storedPayloadJson,
                  full_payload_json: rawBody,
                });
              }
              handledFinal = true;
              return { delivered: false, success: false, skipped: false, reason: dnsCheck.reason, error: dnsCheck.reason };
            }

            activeTargetUrl = currentUrl;
            response = await this._performHttpRequest(
              currentUrl,
              {
                method: 'POST',
                redirect: 'manual',
                headers: {
                  'Content-Type': 'application/json',
                  'User-Agent': 'wa-multi-gateway/1.0',
                  'X-Webhook-Event': event,
                  'X-Session-Id': session.session_id,
                  'X-Webhook-Delivery-Id': deliveryId,
                  'X-Webhook-Timestamp': timestampSec,
                  ...(signature ? { 'X-Webhook-Signature': `sha256=${signature}` } : {}),
                  ...(signatureV2 ? { 'X-Webhook-Signature-V2': `t=${timestampSec},v1=${signatureV2}` } : {}),
                },
                body: rawBody,
                signal: controller.signal,
                maxBytes: 16384,
                truncateOnLimit: true,
              },
              dnsCheck.resolvedRecord || null
            );

            if (response.status >= 300 && response.status < 400) {
              response.body?.cancel?.().catch(() => {});
              const loc = response.headers.get('location');
              if (!loc || hop >= 2) {
                throw new Error(`Webhook redirect blocked (HTTP ${response.status})`);
              }
              currentUrl = new URL(loc, currentUrl).toString();
              continue;
            }
            break;
          }

          lastStatus = response.status;
          lastSnippet = (await this._readCappedBody(response, 8192)).slice(0, 300);

          if (response.ok) {
            this.metrics.deliveredTotal += 1;
            this._recordCircuitResult(circuitKey, true);
            this.emitLog(session.session_id, 'info', `Webhook ${event} delivered (${response.status})`);
            if (!options.existingLogId) {
              this._recordWebhookLog({
                session_id: session.session_id,
                endpoint_id: options.endpointId || null,
                delivery_id: deliveryId,
                event,
                target_url: activeTargetUrl,
                http_status: response.status,
                response_snippet: lastSnippet,
                success: true,
                attempt: attemptsMade,
                max_attempts: maxAttempts,
                status: 'delivered',
                status_reason: 'delivered',
                payload_json: storedPayloadJson,
                full_payload_json: rawBody,
              });
            }
            handledFinal = true;
            return {
              delivered: true,
              success: true,
              status: response.status,
              responseSnippet: lastSnippet,
              attempt: attemptsMade,
              deliveryId,
            };
          }

          lastError = `HTTP ${response.status}`;
          if (
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 408 &&
            response.status !== 429
          ) {
            break;
          }
        } catch (err) {
          lastStatus = null;
          lastError = err.name === 'AbortError' ? `Timeout after ${timeoutMs}ms` : err.message;
        } finally {
          clearTimeout(timer);
        }

        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
        }
      }

      this.metrics.failedTotal += 1;
      const transient = !lastStatus || lastStatus >= 500 || lastStatus === 408 || lastStatus === 429;
      if (transient || [401, 403, 404, 410].includes(lastStatus)) {
        this._recordCircuitResult(circuitKey, false);
      }
      const canScheduleDurableRetry =
        transient &&
        event !== 'webhook.test' &&
        options.enableDurableRetry !== false &&
        attemptsMade < maxAttempts &&
        typeof db.isDbOpen === 'function' &&
        db.isDbOpen();

      this.emitLog(session.session_id, 'warn', `Webhook ${event} failed: ${lastError}`);
      if (!canScheduleDurableRetry && event !== 'webhook.test' && !String(event).startsWith('admin.')) {
        this.dispatchAdminAlert('admin.webhook_dead_letter', {
          severity: 'error',
          session_id: session.session_id,
          url: activeTargetUrl,
          event,
          httpStatus: lastStatus,
          error: lastError,
        }).catch(() => {});
      }
      if (!options.existingLogId) {
        const nextRetryAt = canScheduleDurableRetry
          ? this._computeNextRetrySqlite(this._buildRetryDelaySec(1))
          : null;
        this._recordWebhookLog({
          session_id: session.session_id,
          endpoint_id: options.endpointId || null,
          delivery_id: deliveryId,
          event,
          target_url: activeTargetUrl,
          http_status: lastStatus,
          response_snippet: lastSnippet || null,
          success: false,
          attempt: attemptsMade,
          max_attempts: maxAttempts,
          status: canScheduleDurableRetry ? 'retrying' : 'dead_letter',
          next_retry_at: nextRetryAt,
          status_reason: 'delivery_failed',
          error_message: lastError,
          payload_json: storedPayloadJson,
          full_payload_json: rawBody,
        });
      }
      return {
        delivered: false,
        success: false,
        skipped: false,
        status: lastStatus,
        responseSnippet: lastSnippet,
        error: lastError,
        deliveryId,
      };
    } finally {
      this.inFlightCount = Math.max(0, this.inFlightCount - 1);
      if (!handledFinal && lastError && !lastStatus) {
        // Handled cleanly.
      }
    }
  }

  async processDueWebhookRetries() {
    if (this.processingDueRetries) return { processed: 0 };
    if (typeof db.isDbOpen !== 'function' || !db.isDbOpen() || typeof db.listDueWebhookRetries !== 'function') {
      return { processed: 0 };
    }
    this.processingDueRetries = true;
    let processed = 0;
    try {
      const dueRows = db.listDueWebhookRetries(15);
      for (const row of dueRows) {
        const session = db.getSessionById(row.session_id);
        if (!session) {
          db.updateWebhookLogDelivery(row.id, { status: 'dead_letter', next_retry_at: null, error_message: 'Sesi sudah dihapus' });
          continue;
        }
        let endpoint = null;
        if (row.endpoint_id && typeof db.getWebhookEndpointById === 'function') {
          endpoint = db.getWebhookEndpointById(row.endpoint_id, row.session_id);
          if (!endpoint || !endpoint.is_active) {
            db.updateWebhookLogDelivery(row.id, { status: 'dead_letter', next_retry_at: null, error_message: 'Endpoint dinonaktifkan atau dihapus' });
            continue;
          }
        }
        const targetUrl = endpoint?.url || row.target_url || session.webhook_url;
        const secret =
          endpoint?.secret || session.webhook_secret || process.env.WEBHOOK_SECRET || session.api_key || '';
        const rawBody = row.full_payload_json || row.payload_json || '{}';
        const res = await this._dispatchToSingleTarget(session, targetUrl, secret, row.event, null, {
          prebuiltRawBody: rawBody,
          retries: 0,
          bypassQueueLimit: true,
          existingLogId: row.id,
          deliveryId: row.delivery_id || crypto.randomUUID(),
          startingAttempt: Number(row.attempt || 0),
          maxAttempts: Number(row.max_attempts || 5),
          enableDurableRetry: false,
          bypassCircuitBreaker: true,
        });
        processed += 1;
        const nextAttempt = Number(row.attempt || 0) + 1;
        const maxAtt = Number(row.max_attempts || 4);
        if (res.delivered) {
          db.updateWebhookLogDelivery(row.id, {
            success: true,
            status: 'delivered',
            status_reason: 'delivered',
            http_status: res.status || 200,
            response_snippet: res.responseSnippet || '',
            attempt: nextAttempt,
            error_message: null,
            next_retry_at: null,
          });
          this._emitDeliveryUpdate({
            id: row.id,
            session_id: row.session_id,
            endpoint_id: row.endpoint_id,
            event: row.event,
            status: 'delivered',
            success: true,
            http_status: res.status || 200,
            attempt: nextAttempt,
            action: 'retry_delivered',
          });
        } else if (nextAttempt >= maxAtt || res.reason === 'ssrf_blocked') {
          db.updateWebhookLogDelivery(row.id, {
            success: false,
            status: 'dead_letter',
            status_reason: res.reason || 'delivery_failed',
            http_status: res.status || null,
            response_snippet: res.responseSnippet || null,
            attempt: nextAttempt,
            error_message: res.error || res.reason || 'Dead letter',
            next_retry_at: null,
          });
          this._emitDeliveryUpdate({
            id: row.id,
            session_id: row.session_id,
            endpoint_id: row.endpoint_id,
            event: row.event,
            status: 'dead_letter',
            success: false,
            http_status: res.status || null,
            attempt: nextAttempt,
            action: 'retry_dead_letter',
          });
        } else {
          db.updateWebhookLogDelivery(row.id, {
            success: false,
            status: 'retrying',
            http_status: res.status || null,
            response_snippet: res.responseSnippet || null,
            attempt: nextAttempt,
            error_message: res.error || 'Scheduled retry',
            next_retry_at: this._computeNextRetrySqlite(this._buildRetryDelaySec(nextAttempt)),
          });
          this._emitDeliveryUpdate({
            id: row.id,
            session_id: row.session_id,
            endpoint_id: row.endpoint_id,
            event: row.event,
            status: 'retrying',
            success: false,
            http_status: res.status || null,
            attempt: nextAttempt,
            action: 'retry_scheduled',
          });
        }
      }
      return { processed };
    } finally {
      this.processingDueRetries = false;
    }
  }

  async _sendWhatsAppAdminAlert(event, data = {}) {
    try {
      if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return false;
      const targetPhone = String(db.getGatewaySetting('admin_alert_wa_number', '') || '').trim();
      if (!targetPhone) return false;

      const preferredSid = String(db.getGatewaySetting('admin_alert_wa_session_id', '') || '').trim();
      const SessionManager = require('./SessionManager');
      const sessions = typeof db.getAllSessions === 'function' ? db.getAllSessions() : [];
      const candidates = sessions.filter((s) => {
        if (!s || s.session_id === data?.session_id && event === 'admin.session_logged_out') return false;
        const st = SessionManager.getState(s.session_id)?.status || s.status;
        return st === 'connected';
      });
      const chosen =
        (preferredSid ? candidates.find((s) => s.session_id === preferredSid) : null) ||
        candidates.find((s) => s.session_id !== data?.session_id) ||
        candidates[0];
      if (!chosen) return false;

      const lines = [
        `*[ALERT GATEWAY]* \`${event}\``,
        `Sesi: ${data?.session_id || 'system'}`,
        ...(data?.reason ? [`Alasan: ${data.reason}`] : []),
        ...(data?.error ? [`Error: ${data.error}`] : []),
        ...(data?.totalMB !== undefined ? [`Disk: ${data.totalMB} MB / Batas ${data.thresholdMB} MB`] : []),
        `Waktu: ${new Date().toISOString()}`,
      ];
      await SessionManager.sendMessage(chosen.session_id, {
        to: targetPhone,
        message: lines.join('\n'),
        simulateTyping: false,
      });
      return true;
    } catch {
      return false;
    }
  }

  async dispatchAdminAlert(event, data = {}, options = {}) {
    if (!event || (typeof db.isDbOpen === 'function' && !db.isDbOpen())) {
      return { delivered: false, skipped: true, reason: 'db_closed' };
    }
    const alertUrl = String(
      options.overrideUrl || db.getGatewaySetting('admin_alert_webhook_url', '') || ''
    ).trim();
    const alertWaNumber = String(db.getGatewaySetting('admin_alert_wa_number', '') || '').trim();
    if (!alertUrl && !alertWaNumber) {
      return { delivered: false, skipped: true, reason: 'no_admin_alert_target' };
    }

    const throttleMs = Math.max(0, Number(options.throttleMs ?? 300_000));
    const throttleKey = `${event}:${data?.session_id || 'system'}`;
    const lastSent = this.adminAlertLastSent.get(throttleKey) || 0;
    if (!options.force && throttleMs > 0 && Date.now() - lastSent < throttleMs) {
      return { delivered: false, skipped: true, reason: 'throttled' };
    }

    if (this.adminAlertLastSent.size > 300) {
      const cutoff = Date.now() - Math.max(throttleMs, 3600_000);
      for (const [k, ts] of this.adminAlertLastSent.entries()) {
        if (ts < cutoff) this.adminAlertLastSent.delete(k);
      }
      if (this.adminAlertLastSent.size > 300) this.adminAlertLastSent.clear();
    }
    this.adminAlertLastSent.set(throttleKey, Date.now());

    const waPromise = alertWaNumber ? this._sendWhatsAppAdminAlert(event, data) : Promise.resolve(false);
    if (!alertUrl) {
      const waDelivered = await waPromise;
      return { delivered: waDelivered, whatsappDelivered: waDelivered };
    }

    const urlValidation = await this.validateResolvedUrl(alertUrl);
    if (!urlValidation.ok) {
      appendFileLog('warn', `[AdminAlert] URL tidak valid / diblokir SSRF: ${urlValidation.reason}`);
      const waDelivered = await waPromise;
      return {
        delivered: waDelivered,
        whatsappDelivered: waDelivered,
        skipped: !waDelivered,
        reason: 'ssrf_blocked',
        error: urlValidation.reason,
      };
    }
    const payload = {
      event,
      severity: data?.severity || 'warning',
      timestamp: new Date().toISOString(),
      data,
    };
    const rawBody = JSON.stringify(payload);
    const configuredSecret =
      typeof db.getGatewaySetting === 'function' ? db.getGatewaySetting('admin_alert_webhook_secret', '') : '';
    const secret = String(
      configuredSecret ||
        process.env.ADMIN_ALERT_WEBHOOK_SECRET ||
        process.env.WEBHOOK_SECRET ||
        process.env.MASTER_API_KEY ||
        process.env.AUTH_TOKEN_SECRET ||
        ''
    ).trim();
    const signature = secret ? this.buildSignature(rawBody, secret) : '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      const response = await this._performHttpRequest(
        alertUrl,
        {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'wa-multi-gateway/1.0',
            'X-Gateway-Event': event,
            ...(signature ? { 'X-Webhook-Signature': `sha256=${signature}` } : {}),
          },
          body: rawBody,
          signal: controller.signal,
          maxBytes: 8192,
          truncateOnLimit: true,
        },
        urlValidation.resolvedRecord || null
      );
      response.body?.cancel?.().catch(() => {});
      const waDelivered = await waPromise;
      return {
        delivered: response.ok || waDelivered,
        whatsappDelivered: waDelivered,
        status: response.status,
      };
    } catch (err) {
      appendFileLog('warn', `[AdminAlert] Gagal mengirim ${event}: ${err.message}`);
      const waDelivered = await waPromise;
      return { delivered: waDelivered, whatsappDelivered: waDelivered, error: err.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async testWebhook(session, customUrl = null) {
    const startedAt = Date.now();
    const res = await this.dispatch(
      session,
      'webhook.test',
      {
        message: 'Uji pengiriman webhook dari wa-multi-gateway',
        tested_at: new Date().toISOString(),
      },
      {
        retries: 0,
        overrideUrl: customUrl || undefined,
        bypassCircuitBreaker: true,
        bypassQueueLimit: true,
      }
    );
    return {
      ...res,
      durationMs: Date.now() - startedAt,
    };
  }
}

module.exports = new WebhookService();
module.exports.WebhookService = WebhookService;
