const net = require('net');
const db = require('../config/db');
const AuthService = require('../services/AuthService');
const { hmacSha256Hex } = require('../utils/cryptoStore');
const { redactDriverConfig, getDriverCapabilities } = require('../services/drivers/WaTransportAdapter');

const SESSION_PERM_RANK = {
  viewer: 1,
  agent: 2,
  operator: 3,
  owner: 4,
};

function hasMinSessionPermission(perm, minPermission = 'viewer') {
  const minRank = SESSION_PERM_RANK[minPermission] || 1;
  const actualRank = SESSION_PERM_RANK[perm] || 0;
  return actualRank >= minRank;
}

const authTouchCache = new Map();
const apiKeyTouchCache = new Map();
const TOUCH_INTERVAL_MS = 60 * 1000;

function normalizeClientIp(rawIp) {
  const str = String(rawIp || '').trim();
  if (!str) return '';
  return str.startsWith('::ffff:') ? str.slice(7) : str;
}

function isIpAllowedByRule(clientIp, allowedIpsRaw) {
  const cleanRule = String(allowedIpsRaw || '').trim();
  if (!cleanRule) return true;
  const normalizedIp = normalizeClientIp(clientIp);
  if (!normalizedIp) return false;
  const entries = cleanRule
    .split(',')
    .map((entry) => normalizeClientIp(entry))
    .filter(Boolean);
  if (entries.length === 0) return true;
  if (entries.includes('*')) return true;

  const ipVersion = net.isIP(normalizedIp);
  if (!ipVersion) {
    return entries.includes(normalizedIp);
  }
  const clientFamily = ipVersion === 6 ? 'ipv6' : 'ipv4';
  const blockList = new net.BlockList();
  let hasRules = false;
  for (const entry of entries) {
    if (entry === normalizedIp) return true;
    const slashIdx = entry.indexOf('/');
    if (slashIdx > 0) {
      const addrPart = normalizeClientIp(entry.slice(0, slashIdx));
      const prefix = Number(entry.slice(slashIdx + 1));
      const addrVer = net.isIP(addrPart);
      if (
        addrVer &&
        Number.isInteger(prefix) &&
        prefix >= 0 &&
        prefix <= (addrVer === 6 ? 128 : 32)
      ) {
        try {
          blockList.addSubnet(addrPart, prefix, addrVer === 6 ? 'ipv6' : 'ipv4');
          hasRules = true;
        } catch {
          // Skip invalid CIDR range.
        }
      }
      continue;
    }
    const addrVer = net.isIP(entry);
    if (addrVer) {
      try {
        blockList.addAddress(entry, addrVer === 6 ? 'ipv6' : 'ipv4');
        hasRules = true;
      } catch {
        // Skip invalid address.
      }
    }
  }
  return hasRules ? blockList.check(normalizedIp, clientFamily) : false;
}

function throttledTouchAuthSession(jti) {
  if (!jti) return;
  const now = Date.now();
  const prev = authTouchCache.get(jti) || 0;
  if (now - prev >= TOUCH_INTERVAL_MS) {
    authTouchCache.set(jti, now);
    if (authTouchCache.size > 2000) {
      authTouchCache.delete(authTouchCache.keys().next().value);
    }
    db.touchAuthSession(jti);
  }
}

const VALID_API_SCOPES = new Set([
  '*',
  'messages:read',
  'messages:send',
  'sessions:read',
  'sessions:write',
  'contacts:read',
  'contacts:write',
  'automation:read',
  'automation:write',
  'admin:users',
  'admin:system',
]);

function throttledTouchApiKey(keyId) {
  if (!keyId) return;
  const now = Date.now();
  const prev = apiKeyTouchCache.get(keyId) || 0;
  if (now - prev >= TOUCH_INTERVAL_MS) {
    apiKeyTouchCache.set(keyId, now);
    if (apiKeyTouchCache.size > 2000) {
      apiKeyTouchCache.delete(apiKeyTouchCache.keys().next().value);
    }
    db.touchApiKeyLastUsed(keyId);
  }
}

function resolveApiKeyCredential(rawKey, clientIp = null) {
  const cleanKey = String(rawKey || '').trim();
  if (!cleanKey) return null;
  const rawFingerprint = String(hmacSha256Hex(cleanKey) || '').slice(0, 16) || null;

  const masterKey = process.env.MASTER_API_KEY;
  if (masterKey && AuthService.timingSafeEqualStr(cleanKey, masterKey)) {
    return {
      ok: true,
      auth: {
        type: 'apikey',
        role: 'master',
        sessionId: null,
        scopes: ['*'],
        keyType: 'master_key',
        keyPrefix: AuthService.maskApiKey(cleanKey, { isMaster: true }),
        keyFingerprint: rawFingerprint,
        apiKeyName: 'Master API Key',
        actor: 'apikey:master',
      },
    };
  }

  const keyHash = AuthService.hashApiKey(cleanKey);
  const scopedKey = db.getActiveApiKeyByHash(keyHash);
  if (scopedKey) {
    if (scopedKey.expires_at) {
      const expMs = Date.parse(String(scopedKey.expires_at).replace(' ', 'T') + 'Z');
      if (Number.isFinite(expMs) && expMs <= Date.now()) {
        return { ok: false, error: 'API key sudah kedaluwarsa' };
      }
    }
    if (scopedKey.allowed_ips && !isIpAllowedByRule(clientIp, scopedKey.allowed_ips)) {
      return { ok: false, error: 'Alamat IP tidak diizinkan oleh API key ini' };
    }
    const scopes = Array.isArray(scopedKey.scopes)
      ? scopedKey.scopes.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    if (scopes.length === 0) {
      return { ok: false, error: 'API key tidak memiliki scope izin aktif' };
    }
    const maskedScopedPrefix = AuthService.maskApiKey(cleanKey);
    const scopedFingerprint = rawFingerprint || String(scopedKey.key_hash || '').slice(0, 16) || null;
    if (scopedKey.session_id) {
      const sess = db.getSessionById(scopedKey.session_id);
      if (!sess) {
        return { ok: false, error: 'Sesi untuk API key ini tidak ditemukan' };
      }
      if (scopedKey.user_id) {
        const owner = db.getUserById(scopedKey.user_id);
        if (!owner || !owner.is_active) {
          return { ok: false, error: 'Pemilik API key tidak aktif' };
        }
        if (owner.role !== 'admin' && db.getUserSessionPermission(owner.id, scopedKey.session_id) !== 'owner') {
          return { ok: false, error: 'Pemilik API key tidak lagi memiliki izin owner pada sesi ini' };
        }
      }
      throttledTouchApiKey(scopedKey.id);
      return {
        ok: true,
        auth: {
          type: 'apikey',
          role: 'session',
          userId: scopedKey.user_id || null,
          sessionId: sess.session_id,
          session: sess,
          scopes,
          apiKeyId: scopedKey.id,
          apiKeyName: scopedKey.name || 'Scoped API Key',
          keyType: 'scoped_key',
          keyPrefix: maskedScopedPrefix,
          keyFingerprint: scopedFingerprint,
          actor: `apikey:${sess.session_id}#${scopedKey.id}`,
        },
      };
    }
    if (scopedKey.user_id) {
      const owner = db.getUserById(scopedKey.user_id);
      if (!owner || !owner.is_active) {
        return { ok: false, error: 'Pemilik API key tidak aktif' };
      }
      throttledTouchApiKey(scopedKey.id);
      return {
        ok: true,
        auth: {
          type: 'apikey',
          role: owner.role,
          userId: owner.id,
          username: owner.username,
          fullName: owner.full_name,
          canCreateSessions: owner.can_create_sessions,
          maxSessions: owner.max_sessions,
          sessionId: null,
          scopes,
          apiKeyId: scopedKey.id,
          apiKeyName: scopedKey.name || 'Scoped API Key',
          keyType: 'scoped_key',
          keyPrefix: maskedScopedPrefix,
          keyFingerprint: scopedFingerprint,
          actor: `apikey:user:${owner.username}#${scopedKey.id}`,
        },
      };
    }
  }

  const session = db.getSessionByApiKey(cleanKey);
  if (session) {
    return {
      ok: true,
      auth: {
        type: 'apikey',
        role: 'session',
        sessionId: session.session_id,
        session,
        scopes: ['*'],
        keyType: 'session_key',
        keyPrefix: AuthService.maskApiKey(cleanKey),
        keyFingerprint: rawFingerprint,
        apiKeyName: session.account_name ? `Session: ${session.account_name}` : 'Session Key',
        actor: `apikey:${session.session_id}`,
      },
    };
  }

  return { ok: false, error: 'Invalid API key' };
}

function resolveAuthFromRequest({ apiKeyHeader, authHeader, cookieHeader, clientIp = null }) {
  if (apiKeyHeader) {
    const resolved = resolveApiKeyCredential(apiKeyHeader, clientIp);
    if (resolved?.ok && resolved.auth) {
      resolved.auth.authChannel = 'x_api_key';
    }
    return resolved;
  }

  let bearerToken = '';
  if (authHeader && String(authHeader).toLowerCase().startsWith('bearer ')) {
    bearerToken = String(authHeader).slice(7).trim();
  }

  // Allow Bearer <apiKey> for non-JWT external clients while routing 3-part JWTs to user auth.
  if (bearerToken && bearerToken.split('.').length !== 3) {
    const resolvedKey = resolveApiKeyCredential(bearerToken, clientIp);
    if (resolvedKey && !resolvedKey.ok) {
      return { ok: false, error: resolvedKey.error || 'Invalid API key or token' };
    }
    if (resolvedKey?.ok && resolvedKey.auth) {
      resolvedKey.auth.authChannel = 'bearer';
    }
    return resolvedKey || { ok: false, error: 'Invalid API key or token' };
  }

  const cookies = AuthService.parseCookies(cookieHeader);
  const jwt = bearerToken || cookies[AuthService.COOKIE_NAME] || '';
  if (!jwt) {
    return { ok: false, error: 'Autentikasi diperlukan (login akun atau X-API-Key)' };
  }

  const payload = AuthService.verifyToken(jwt);
  if (!payload || payload.sub === undefined || payload.sub === null) {
    return { ok: false, error: 'Sesi login tidak valid atau kedaluwarsa' };
  }

  const jwtChannel = bearerToken ? 'bearer' : 'apikey_cookie';

  if (payload.kind === 'apikey') {
    if (payload.role === 'master') {
      const masterKey = String(process.env.MASTER_API_KEY || '');
      if (!masterKey || !AuthService.timingSafeEqualStr(hmacSha256Hex(masterKey) || '', String(payload.kh || ''))) {
        return { ok: false, error: 'Kunci API Master telah berubah atau tidak valid' };
      }
      return {
        ok: true,
        auth: {
          type: 'apikey',
          role: 'master',
          sessionId: null,
          scopes: ['*'],
          keyType: 'master_key',
          keyPrefix: 'master••••',
          keyFingerprint: String(payload.kh || '').slice(0, 16) || null,
          apiKeyName: 'Master API Key',
          authChannel: jwtChannel,
          actor: payload.actor || 'apikey:master',
          viaCookie: !bearerToken,
        },
      };
    }

    if (payload.kid) {
      const scopedKey = typeof db.getActiveApiKeyById === 'function' ? db.getActiveApiKeyById(payload.kid) : null;
      if (!scopedKey) {
        return { ok: false, error: 'API key telah dicabut atau kedaluwarsa' };
      }
      if (scopedKey.expires_at) {
        const expMs = Date.parse(String(scopedKey.expires_at).replace(' ', 'T') + 'Z');
        if (Number.isFinite(expMs) && expMs <= Date.now()) {
          return { ok: false, error: 'API key sudah kedaluwarsa' };
        }
      }
      if (scopedKey.allowed_ips && !isIpAllowedByRule(clientIp, scopedKey.allowed_ips)) {
        return { ok: false, error: 'Alamat IP tidak diizinkan oleh API key ini' };
      }
      const cookieScopedPrefix = scopedKey.key_prefix ? `${scopedKey.key_prefix}••••` : 'wa_ak_••••';
      const cookieScopedFp = String(scopedKey.key_hash || '').slice(0, 16) || null;
      if (scopedKey.user_id) {
        const owner = db.getUserById(scopedKey.user_id);
        if (!owner || !owner.is_active) {
          return { ok: false, error: 'Pemilik API key tidak aktif' };
        }
        throttledTouchApiKey(scopedKey.id);
        if (scopedKey.session_id) {
          if (owner.role !== 'admin' && db.getUserSessionPermission(owner.id, scopedKey.session_id) !== 'owner') {
            return { ok: false, error: 'Pemilik API key tidak lagi memiliki izin owner pada sesi ini' };
          }
          const sess = db.getSessionById(scopedKey.session_id);
          if (!sess) return { ok: false, error: 'Sesi untuk API key ini tidak ditemukan' };
          return {
            ok: true,
            auth: {
              type: 'apikey',
              role: 'session',
              userId: owner.id,
              sessionId: sess.session_id,
              session: sess,
              scopes: scopedKey.scopes,
              apiKeyId: scopedKey.id,
              apiKeyName: scopedKey.name || 'Scoped API Key',
              keyType: 'scoped_key',
              keyPrefix: cookieScopedPrefix,
              keyFingerprint: cookieScopedFp,
              authChannel: jwtChannel,
              actor: `apikey:${sess.session_id}#${scopedKey.id}`,
              viaCookie: !bearerToken,
            },
          };
        }
        return {
          ok: true,
          auth: {
            type: 'apikey',
            role: owner.role,
            userId: owner.id,
            username: owner.username,
            fullName: owner.full_name,
            canCreateSessions: owner.can_create_sessions,
            maxSessions: owner.max_sessions,
            sessionId: null,
            scopes: scopedKey.scopes,
            apiKeyId: scopedKey.id,
            apiKeyName: scopedKey.name || 'Scoped API Key',
            keyType: 'scoped_key',
            keyPrefix: cookieScopedPrefix,
            keyFingerprint: cookieScopedFp,
            authChannel: jwtChannel,
            actor: `apikey:user:${owner.username}#${scopedKey.id}`,
            viaCookie: !bearerToken,
          },
        };
      }
    }

    if (payload.sid) {
      const sess = db.getSessionById(payload.sid);
      if (!sess || !AuthService.timingSafeEqualStr(hmacSha256Hex(sess.api_key) || '', String(payload.kh || ''))) {
        return { ok: false, error: 'API key sesi telah diputar atau sesi dihapus' };
      }
      return {
        ok: true,
        auth: {
          type: 'apikey',
          role: 'session',
          sessionId: sess.session_id,
          session: sess,
          scopes: ['*'],
          keyType: 'session_key',
          keyPrefix: AuthService.maskApiKey(sess.api_key),
          keyFingerprint: String(hmacSha256Hex(sess.api_key) || payload.kh || '').slice(0, 16) || null,
          apiKeyName: sess.account_name ? `Session: ${sess.account_name}` : 'Session Key',
          authChannel: jwtChannel,
          actor: `apikey:${sess.session_id}`,
          viaCookie: !bearerToken,
        },
      };
    }

    return { ok: false, error: 'Sesi API key tidak valid' };
  }

  if (!payload.sub) {
    return { ok: false, error: 'Sesi login tidak valid atau kedaluwarsa' };
  }

  if (payload.jti) {
    const sessStatus = db.getAuthSessionStatus(payload.jti);
    if (!sessStatus.active) {
      return { ok: false, error: 'Sesi perangkat ini telah dicabut atau berakhir. Silakan masuk ulang.' };
    }
  }

  const user = db.getUserById(payload.sub);
  if (!user || !user.is_active) {
    return { ok: false, error: 'Akun pengguna tidak aktif atau tidak ditemukan' };
  }
  if (payload.tv !== undefined && Number(payload.tv) !== Number(user.token_version || 1)) {
    return { ok: false, error: 'Sesi login telah dicabut. Silakan masuk ulang.' };
  }

  if (payload.jti) {
    throttledTouchAuthSession(payload.jti);
  }

  return {
    ok: true,
    auth: {
      type: 'user',
      role: user.role,
      userId: user.id,
      jti: payload.jti || null,
      username: user.username,
      fullName: user.full_name,
      canCreateSessions: user.can_create_sessions,
      maxSessions: user.max_sessions,
      scopes: ['*'],
      keyType: bearerToken ? 'bearer_jwt' : null,
      keyPrefix: bearerToken ? 'bearer_jwt' : null,
      keyFingerprint: null,
      apiKeyName: bearerToken ? `JWT (${user.username})` : null,
      authChannel: bearerToken ? 'bearer' : 'cookie_user',
      actor: `user:${user.username}`,
    },
  };
}

function isAdminOrMaster(auth) {
  return Boolean(auth && (auth.role === 'admin' || auth.role === 'master'));
}

function hasApiScope(auth, requiredScope) {
  if (!requiredScope || !auth) return true;
  if (auth.type === 'user' && isAdminOrMaster(auth)) return true;
  if (auth.role === 'master') return true;
  const scopes = auth.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0) return false;
  if (scopes.includes('*')) return true;
  if (Array.isArray(requiredScope)) {
    return requiredScope.some((reqItem) => scopes.includes(reqItem));
  }
  return scopes.includes(requiredScope);
}

function requireScope(requiredScope) {
  const label = Array.isArray(requiredScope) ? requiredScope.join(' | ') : requiredScope;
  return (req, res, next) => {
    if (!req.auth) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (!hasApiScope(req.auth, requiredScope)) {
      return res.status(403).json({
        success: false,
        error: `API key tidak memiliki izin scope "${label}"`,
      });
    }
    return next();
  };
}

function canAccessTemplate(auth, templateRow, { forWrite = false } = {}) {
  if (!auth || !templateRow) return false;
  if (isAdminOrMaster(auth)) return true;

  if (forWrite) {
    if (auth.type === 'apikey' && auth.role === 'session') {
      return templateRow.session_id !== null && templateRow.session_id === auth.sessionId;
    }
    if (auth.userId) {
      if (templateRow.session_id && !hasMinSessionPermission(db.getUserSessionPermission(auth.userId, templateRow.session_id), 'operator')) {
        return false;
      }
      if (templateRow.owner_user_id === auth.userId) return true;
      if (templateRow.session_id && templateRow.owner_user_id === null) {
        return db.getUserSessionPermission(auth.userId, templateRow.session_id) === 'owner';
      }
    }
    return false;
  }

  if (templateRow.is_shared && templateRow.session_id === null) {
    return true;
  }

  if (auth.type === 'apikey' && auth.role === 'session') {
    return templateRow.session_id !== null && templateRow.session_id === auth.sessionId;
  }

  if (auth.userId) {
    if (templateRow.session_id) {
      return Boolean(db.getUserSessionPermission(auth.userId, templateRow.session_id));
    }
    return templateRow.owner_user_id === auth.userId;
  }

  return false;
}

function redactSessionForAuth(sessionView, auth) {
  if (!sessionView || typeof sessionView !== 'object') return sessionView;
  const hasWebhookSecret = Boolean(sessionView.webhook_secret);
  const safeDriverType = sessionView.driver_type || 'wwebjs';
  const safeDriverConfig = redactDriverConfig(sessionView.driver_config || {});
  const capabilities = sessionView.capabilities || getDriverCapabilities(safeDriverType);
  const { driver_config_enc: _dropEnc, ...cleanSessionView } = sessionView;

  const baseEnriched = {
    ...cleanSessionView,
    driver_type: safeDriverType,
    driver_config: safeDriverConfig,
    capabilities,
    webhook_secret_configured: hasWebhookSecret,
  };

  if (isAdminOrMaster(auth)) {
    return baseEnriched;
  }
  if (auth?.type === 'apikey' && auth.role === 'session') {
    return { ...baseEnriched, webhook_secret: null };
  }

  const perm = sessionView.my_permission;
  const isUserScopedActor = Boolean(auth && (auth.type === 'user' || (auth.type === 'apikey' && auth.userId)));
  if (isUserScopedActor && perm !== 'owner' && perm !== 'admin') {
    const rawKey = String(sessionView.api_key || '');
    const masked = rawKey.length >= 4 ? `wa_sk_••••${rawKey.slice(-4)}` : '••••';
    const isReadOnlyOrAgent = perm === 'viewer' || perm === 'agent';
    return {
      ...baseEnriched,
      api_key: null,
      api_key_masked: masked,
      api_key_redacted: true,
      webhook_secret: null,
      ...(isReadOnlyOrAgent ? { qrDataUrl: null, hasQr: false } : {}),
    };
  }
  return baseEnriched;
}

function authenticate(req, res, next) {
  const resolved = resolveAuthFromRequest({
    apiKeyHeader: req.get('X-API-Key'),
    authHeader: req.get('Authorization'),
    cookieHeader: req.headers.cookie,
    clientIp: req.ip || req.socket?.remoteAddress || null,
  });

  if (!resolved.ok) {
    return res.status(401).json({
      success: false,
      error: resolved.error,
    });
  }

  req.auth = resolved.auth;
  return next();
}

function requireAdmin(req, res, next) {
  if (!isAdminOrMaster(req.auth)) {
    return res.status(403).json({
      success: false,
      error: 'Akses khusus admin atau Master API key',
    });
  }
  return next();
}

function authorizeSessionParam(paramName = 'sessionId', options = {}) {
  return (req, res, next) => {
    if (!req.auth) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }
    if (isAdminOrMaster(req.auth)) {
      return next();
    }

    const paramVal = req.params[paramName];
    const bodyVal = req.body?.[paramName];
    const queryVal = req.query?.[paramName];

    for (const candidate of [paramVal, bodyVal, queryVal]) {
      if (candidate !== undefined && candidate !== null && typeof candidate !== 'string') {
        return res.status(400).json({
          success: false,
          error: `Parameter ${paramName} harus berupa string`,
        });
      }
    }

    const cleanParam = typeof paramVal === 'string' ? paramVal.trim() : '';
    const cleanBody = typeof bodyVal === 'string' ? bodyVal.trim() : '';
    const cleanQuery = typeof queryVal === 'string' ? queryVal.trim() : '';

    if (!cleanParam && cleanBody && cleanQuery && cleanBody !== cleanQuery) {
      return res.status(400).json({
        success: false,
        error: `Konflik parameter ${paramName} antara query dan body`,
      });
    }

    const isReadMethod = req.method === 'GET' || req.method === 'HEAD';
    const targetId = cleanParam || (isReadMethod ? cleanQuery : cleanBody || cleanQuery);

    if (req.auth.type === 'apikey' && req.auth.role === 'session') {
      if (options.disallowSessionApiKey) {
        return res.status(403).json({
          success: false,
          error: 'API key sesi tidak diizinkan untuk operasi ini',
        });
      }
      if (targetId && targetId !== req.auth.sessionId) {
        return res.status(403).json({
          success: false,
          error: 'Session API key cannot access another session',
        });
      }
      return next();
    }

    if (req.auth.type === 'user' || req.auth.userId) {
      if (!targetId) {
        if (cleanBody && isReadMethod) {
          return res.status(400).json({
            success: false,
            error: `Parameter ${paramName} pada body tidak valid untuk permintaan ${req.method}`,
          });
        }
        return next();
      }
      const perm = db.getUserSessionPermission(req.auth.userId, targetId);
      if (!perm) {
        return res.status(403).json({
          success: false,
          error: 'Anda tidak memiliki akses ke sesi WhatsApp ini',
        });
      }
      if (options.requireOwner && perm !== 'owner') {
        return res.status(403).json({
          success: false,
          error: 'Hanya pemilik sesi atau admin yang dapat melakukan tindakan ini',
        });
      }
      const minPerm = options.minPermission || (isReadMethod ? 'viewer' : 'operator');
      if (!hasMinSessionPermission(perm, minPerm)) {
        return res.status(403).json({
          success: false,
          error: `Peran akses Anda ("${perm}") hanya diizinkan melakukan tindakan tingkat "${minPerm}" atau lebih tinggi pada sesi ini`,
        });
      }
      req.sessionPermission = perm;
      return next();
    }

    return res.status(403).json({ success: false, error: 'Forbidden' });
  };
}

function resolveRateLimitActorKey(req, scope) {
  if (req.auth?.actor) return `${req.auth.actor}:${scope}`;
  const rawApiKey = req.get('X-API-Key');
  const authHeader = req.get('Authorization') || '';
  if (rawApiKey || authHeader.toLowerCase().startsWith('bearer ')) {
    const resolved = resolveAuthFromRequest({
      apiKeyHeader: rawApiKey,
      authHeader,
      cookieHeader: req.headers.cookie,
      clientIp: req.ip || req.socket?.remoteAddress || null,
    });
    if (resolved?.ok && resolved.auth?.actor) {
      return `${resolved.auth.actor}:${scope}`;
    }
    return `ip:${normalizeClientIp(req.ip) || 'local'}:${scope}`;
  }
  const cookies = AuthService.parseCookies(req.headers.cookie);
  const jwt = cookies[AuthService.COOKIE_NAME];
  if (jwt) {
    const payload = AuthService.verifyToken(jwt);
    if (payload?.sub) return `uid:${payload.sub}:${scope}`;
  }
  return `ip:${normalizeClientIp(req.ip) || 'local'}:${scope}`;
}

function createApiRateLimiter(options = {}) {
  const maxReq = Number(options.maxRequests ?? process.env.API_RATE_LIMIT_MAX ?? 180);
  const windowMs = Number(options.windowMs ?? 60 * 1000);
  const limiter = new AuthService.SlidingRateLimiter(maxReq, windowMs);
  const scope = options.scope || 'api';
  const useIpOnly = Boolean(options.useIpOnly);
  const middleware = async (req, res, next) => {
    const actorKey = useIpOnly
      ? `ip:${normalizeClientIp(req.ip) || 'local'}:${scope}`
      : resolveRateLimitActorKey(req, scope);
    const verdict = await limiter.checkAndHitAsync(actorKey);
    if (Number.isFinite(maxReq) && maxReq > 0) {
      res.setHeader('X-RateLimit-Limit', String(maxReq));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, verdict.remaining ?? 0)));
      const resetEpoch = Math.ceil((Date.now() + windowMs) / 1000);
      res.setHeader('X-RateLimit-Reset', String(resetEpoch));
    }
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: `Terlalu banyak permintaan API. Coba lagi dalam ${verdict.retryAfterSeconds} detik.`,
      });
    }
    return next();
  };
  middleware.limiter = limiter;
  return middleware;
}

const UNSAFE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function parseOriginHost(rawHeader) {
  if (!rawHeader || typeof rawHeader !== 'string') return null;
  try {
    const parsed = new URL(rawHeader);
    return {
      origin: parsed.origin.toLowerCase(),
      host: parsed.host.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function getAllowedCrossOrigins() {
  const raw = String(process.env.CORS_ORIGIN || '').trim();
  if (!raw || raw === '*') return new Set();
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );
}

function enforceSameOriginOnCookieAuth(req, res, next) {
  if (!UNSAFE_HTTP_METHODS.has(String(req.method || '').toUpperCase())) {
    return next();
  }
  if (req.get('X-API-Key')) {
    return next();
  }
  const authHeader = req.get('Authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return next();
  }

  const allowedCors = getAllowedCrossOrigins();
  const secFetchSite = String(req.get('Sec-Fetch-Site') || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    const originHeader = parseOriginHost(req.get('Origin') || req.get('Referer'));
    if (!originHeader || !allowedCors.has(originHeader.origin)) {
      return res.status(403).json({
        success: false,
        error: 'Permintaan cross-site ditolak oleh kebijakan Sec-Fetch-Site',
      });
    }
  }

  const cookies = AuthService.parseCookies(req.headers.cookie);
  const csrfCookie = cookies[AuthService.CSRF_COOKIE_NAME] || '';
  const csrfHeader = req.get('X-CSRF-Token') || '';
  const strictCsrf = String(process.env.STRICT_CSRF_TOKEN || '').toLowerCase() === 'true';
  if (csrfCookie || csrfHeader || (strictCsrf && cookies[AuthService.COOKIE_NAME])) {
    if (!csrfCookie || !csrfHeader || !AuthService.timingSafeEqualStr(csrfCookie, csrfHeader)) {
      return res.status(403).json({
        success: false,
        error: 'Token CSRF tidak valid atau tidak ditemukan',
      });
    }
  }

  const originRaw = req.get('Origin') || req.get('Referer');
  if (!originRaw) {
    return next();
  }

  const parsedOrigin = parseOriginHost(originRaw);
  const requestHost = String(req.get('Host') || '').toLowerCase();
  if (!parsedOrigin || !requestHost) {
    return res.status(403).json({
      success: false,
      error: 'Permintaan lintas origin ditolak oleh pemeriksaan keamanan Origin',
    });
  }

  const expectedOrigin = `${String(req.protocol || 'http').toLowerCase()}://${requestHost}`;
  const strictSchemeMatch = parsedOrigin.origin === expectedOrigin;
  if (strictSchemeMatch || allowedCors.has(parsedOrigin.origin)) {
    return next();
  }

  return res.status(403).json({
    success: false,
    error: 'Permintaan lintas origin tidak diizinkan untuk autentikasi cookie',
  });
}

module.exports = {
  VALID_API_SCOPES,
  SESSION_PERM_RANK,
  hasMinSessionPermission,
  resolveApiKeyCredential,
  resolveAuthFromRequest,
  isAdminOrMaster,
  hasApiScope,
  requireScope,
  canAccessTemplate,
  redactSessionForAuth,
  authenticate,
  requireAdmin,
  requireMaster: requireAdmin,
  authorizeSessionParam,
  createApiRateLimiter,
  enforceSameOriginOnCookieAuth,
  normalizeClientIp,
  isIpAllowedByRule,
  timingSafeEqualStr: AuthService.timingSafeEqualStr,
};
