'use strict';

const VALID_DRIVER_TYPES = ['wwebjs', 'cloud_api'];
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

const DRIVER_CAPABILITIES = Object.freeze({
  wwebjs: Object.freeze({
    driverType: 'wwebjs',
    label: 'WhatsApp Web (Chromium / LocalAuth)',
    supportsQr: true,
    supportsGroups: true,
    supportsPoll: true,
    supportsScheduledEvent: true,
    supportsHistorySync: true,
    supportsContactsSync: true,
    supportsProxy: true,
    supportsTypingIndicator: true,
    supportsTemplatesHsm: false,
    supportsInteractive: false,
  }),
  cloud_api: Object.freeze({
    driverType: 'cloud_api',
    label: 'Meta WhatsApp Cloud API (Official)',
    supportsQr: false,
    supportsGroups: false,
    supportsPoll: false,
    supportsScheduledEvent: false,
    supportsHistorySync: false,
    supportsContactsSync: false,
    supportsProxy: false,
    supportsTypingIndicator: false,
    supportsTemplatesHsm: true,
    supportsInteractive: true,
  }),
});

function normalizeDriverType(raw, { defaultType = 'wwebjs' } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultType;
  }
  const clean = String(raw).trim().toLowerCase();
  return VALID_DRIVER_TYPES.includes(clean) ? clean : null;
}

function getDriverCapabilities(driverType = 'wwebjs') {
  const normalized = normalizeDriverType(driverType) || 'wwebjs';
  return DRIVER_CAPABILITIES[normalized] || DRIVER_CAPABILITIES.wwebjs;
}

function sanitizeProxyUrl(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, proxyUrl: null, serverUrl: null, username: '', password: '', hasAuth: false };
  }
  const text = String(raw).trim();
  if (!text) {
    return { ok: true, proxyUrl: null, serverUrl: null, username: '', password: '', hasAuth: false };
  }
  if (/[\r\n\t\s]/.test(text)) {
    return { ok: false, error: 'proxyUrl tidak boleh mengandung spasi atau karakter kontrol' };
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: 'Format proxyUrl tidak valid (contoh: http://proxy.internal:8080)' };
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      error: 'Protokol proxy harus http://, https://, socks4://, atau socks5://',
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Hostname proxyUrl wajib diisi' };
  }
  const cleanHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    cleanHost === '169.254.169.254' ||
    cleanHost === '169.254.170.2' ||
    cleanHost.startsWith('169.254.') ||
    cleanHost === 'metadata.google.internal' ||
    cleanHost === 'metadata'
  ) {
    return { ok: false, error: 'Hostname/IP proxyUrl diblokir oleh kebijakan keamanan SSRF' };
  }
  const portPart = parsed.port ? `:${parsed.port}` : '';
  const serverUrl = `${parsed.protocol}//${parsed.hostname}${portPart}`;
  const username = parsed.username ? decodeURIComponent(parsed.username) : '';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  const hasAuth = Boolean(username || password);
  const authPart = hasAuth
    ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
    : '';
  const proxyUrl = `${parsed.protocol}//${authPart}${parsed.hostname}${portPart}`;

  return { ok: true, proxyUrl, serverUrl, username, password, hasAuth };
}

function maskProxyUrl(raw) {
  if (!raw) return null;
  const parsedRes = sanitizeProxyUrl(raw);
  if (!parsedRes.ok || !parsedRes.serverUrl) return null;
  if (!parsedRes.hasAuth) return parsedRes.serverUrl;
  const u = new URL(parsedRes.serverUrl);
  const userLabel = parsedRes.username ? encodeURIComponent(parsedRes.username) : 'user';
  return `${u.protocol}//${userLabel}:****@${u.host}`;
}

function resolveOptionalSecretField(incoming, existingVal) {
  if (incoming === undefined) return existingVal || null;
  if (incoming === null) return null;
  const trimmed = String(incoming).trim();
  if (!trimmed) return null;
  if (trimmed === '***' || trimmed === '••••') return existingVal || null;
  return trimmed;
}

function validateDriverConfig(driverType, rawConfig, { existingConfig = {} } = {}) {
  const normalizedType = normalizeDriverType(driverType) || 'wwebjs';
  if (rawConfig === undefined) {
    return { ok: true, config: existingConfig && typeof existingConfig === 'object' ? { ...existingConfig } : {} };
  }
  if (rawConfig === null) {
    return { ok: true, config: {} };
  }
  if (typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
    return { ok: false, error: 'driver_config harus berupa objek JSON' };
  }

  const base = existingConfig && typeof existingConfig === 'object' ? { ...existingConfig } : {};
  const next = { ...base };

  if (Object.prototype.hasOwnProperty.call(rawConfig, 'proxyUrl')) {
    const proxyRes = sanitizeProxyUrl(rawConfig.proxyUrl);
    if (!proxyRes.ok) {
      return { ok: false, error: proxyRes.error };
    }
    if (proxyRes.proxyUrl) {
      next.proxyUrl = proxyRes.proxyUrl;
    } else {
      delete next.proxyUrl;
    }
  }

  if (Object.prototype.hasOwnProperty.call(rawConfig, 'cloudPhoneNumberId')) {
    const cleanPhoneId = rawConfig.cloudPhoneNumberId ? String(rawConfig.cloudPhoneNumberId).trim() : '';
    if (cleanPhoneId && !/^[a-zA-Z0-9_-]{4,64}$/.test(cleanPhoneId)) {
      return { ok: false, error: 'cloudPhoneNumberId harus 4-64 karakter alfanumerik' };
    }
    if (cleanPhoneId) next.cloudPhoneNumberId = cleanPhoneId;
    else delete next.cloudPhoneNumberId;
  }

  if (Object.prototype.hasOwnProperty.call(rawConfig, 'cloudWabaId')) {
    const cleanWabaId = rawConfig.cloudWabaId ? String(rawConfig.cloudWabaId).trim() : '';
    if (cleanWabaId && !/^[a-zA-Z0-9_-]{4,64}$/.test(cleanWabaId)) {
      return { ok: false, error: 'cloudWabaId harus 4-64 karakter alfanumerik' };
    }
    if (cleanWabaId) next.cloudWabaId = cleanWabaId;
    else delete next.cloudWabaId;
  }

  const resolvedToken = resolveOptionalSecretField(rawConfig.cloudAccessToken, base.cloudAccessToken);
  if (resolvedToken) next.cloudAccessToken = resolvedToken;
  else delete next.cloudAccessToken;

  const resolvedVerify = resolveOptionalSecretField(rawConfig.cloudVerifyToken, base.cloudVerifyToken);
  if (resolvedVerify) next.cloudVerifyToken = resolvedVerify;
  else delete next.cloudVerifyToken;

  const resolvedAppSecret = resolveOptionalSecretField(rawConfig.cloudAppSecret, base.cloudAppSecret);
  if (resolvedAppSecret) next.cloudAppSecret = resolvedAppSecret;
  else delete next.cloudAppSecret;

  if (Object.prototype.hasOwnProperty.call(rawConfig, 'cloudGraphVersion')) {
    const cleanVer = rawConfig.cloudGraphVersion ? String(rawConfig.cloudGraphVersion).trim() : '';
    if (cleanVer && !/^v\d+\.\d+$/.test(cleanVer)) {
      return { ok: false, error: 'cloudGraphVersion harus berformat seperti v21.0' };
    }
    if (cleanVer) next.cloudGraphVersion = cleanVer;
    else delete next.cloudGraphVersion;
  }

  if (normalizedType === 'cloud_api') {
    if (!next.cloudPhoneNumberId) {
      return { ok: false, error: 'cloudPhoneNumberId wajib diisi untuk driver cloud_api' };
    }
    if (!next.cloudAccessToken) {
      return { ok: false, error: 'cloudAccessToken wajib diisi untuk driver cloud_api' };
    }
  }

  return { ok: true, config: next };
}

function redactDriverConfig(driverConfig = {}) {
  const cfg = driverConfig && typeof driverConfig === 'object' ? driverConfig : {};
  return {
    proxyUrl: maskProxyUrl(cfg.proxyUrl),
    proxy_configured: Boolean(cfg.proxyUrl),
    cloudPhoneNumberId: cfg.cloudPhoneNumberId || null,
    cloudWabaId: cfg.cloudWabaId || null,
    cloudGraphVersion: cfg.cloudGraphVersion || null,
    cloud_access_token_configured: Boolean(cfg.cloudAccessToken),
    cloud_verify_token_configured: Boolean(cfg.cloudVerifyToken),
    cloud_app_secret_configured: Boolean(cfg.cloudAppSecret),
  };
}

class WaTransportAdapter {
  constructor(driverType = 'wwebjs') {
    this.driverType = normalizeDriverType(driverType) || 'wwebjs';
  }

  getCapabilities() {
    return getDriverCapabilities(this.driverType);
  }

  supports(capability) {
    return Boolean(this.getCapabilities()[capability]);
  }
}

module.exports = {
  VALID_DRIVER_TYPES,
  DRIVER_CAPABILITIES,
  WaTransportAdapter,
  normalizeDriverType,
  getDriverCapabilities,
  sanitizeProxyUrl,
  maskProxyUrl,
  validateDriverConfig,
  redactDriverConfig,
};
