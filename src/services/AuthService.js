const crypto = require('crypto');
const { promisify } = require('util');
const db = require('../config/db');
const { isRedisAvailable, getSharedCommandClient } = require('../config/redis');

const scryptAsync = promisify(crypto.scrypt);

const COOKIE_NAME = 'wa_gw_token';
const CSRF_COOKIE_NAME = 'wa_gw_csrf';
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const MAX_LOGIN_FAILURES = Math.max(3, Number(process.env.MAX_LOGIN_FAILURES || 5) || 5);
const ACCOUNT_LOCK_MINUTES = Math.max(1, Number(process.env.ACCOUNT_LOCK_MINUTES || 15) || 15);
const USERNAME_PATTERN = /^[a-zA-Z0-9._-]{3,40}$/;
const RESERVED_USERNAMES = new Set(['system', 'master', 'root', 'anonymous', 'all']);
const WEAK_PASSWORDS_BASIC = new Set(['123456', 'qwerty', 'password', 'admin123']);
const WEAK_PASSWORDS_STRICT = new Set([
  '123456',
  '12345678',
  '123456789',
  'qwerty',
  'password',
  'password123',
  'admin123',
  'admin12345',
  'letmein',
  'welcome123',
]);

const MAX_PASSWORD_LENGTH = 128;

let ephemeralFallbackSecret = null;
const defaultPasswordCache = new Map();
// Fixed valid scrypt hash used for constant-time delay when a username does not exist.
const DUMMY_PASSWORD_HASH =
  'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);

function getTokenSecret() {
  if (process.env.AUTH_TOKEN_SECRET) {
    return process.env.AUTH_TOKEN_SECRET;
  }
  if (process.env.MASTER_API_KEY) {
    return crypto.createHash('sha256').update(`jwt:${process.env.MASTER_API_KEY}`).digest('hex');
  }
  if (!ephemeralFallbackSecret) {
    ephemeralFallbackSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralFallbackSecret;
}

function toBase64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(input) {
  const padded = String(input).replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function validatePasswordStrength(plainPassword, username = '') {
  const password = String(plainPassword || '');
  const strict = String(process.env.REQUIRE_STRONG_PASSWORD || '').toLowerCase() === 'true';
  const minLen = strict ? 10 : 6;
  if (password.length < minLen || password.length > MAX_PASSWORD_LENGTH) {
    return {
      ok: false,
      error: `Password wajib ${minLen}-${MAX_PASSWORD_LENGTH} karakter`,
    };
  }
  if (!password.trim()) {
    return { ok: false, error: 'Password tidak boleh hanya berisi spasi' };
  }
  const cleanUser = String(username || '').trim().toLowerCase();
  if (cleanUser && password.toLowerCase() === cleanUser) {
    return { ok: false, error: 'Password tidak boleh sama dengan username' };
  }
  const lower = password.toLowerCase();
  if (strict) {
    if (WEAK_PASSWORDS_STRICT.has(lower)) {
      return { ok: false, error: 'Password terlalu umum; gunakan kombinasi huruf besar, kecil, angka, dan simbol' };
    }
    const classes =
      (/[a-z]/.test(password) ? 1 : 0) +
      (/[A-Z]/.test(password) ? 1 : 0) +
      (/[0-9]/.test(password) ? 1 : 0) +
      (/[^a-zA-Z0-9]/.test(password) ? 1 : 0);
    if (classes < 3) {
      return {
        ok: false,
        error: 'Password harus mengandung minimal 3 dari 4 unsur: huruf besar, huruf kecil, angka, dan simbol',
      };
    }
  } else if (WEAK_PASSWORDS_BASIC.has(lower)) {
    return { ok: false, error: 'Password terlalu lemah dan mudah ditebak' };
  }
  return { ok: true };
}

function hashPassword(plainPassword) {
  const password = String(plainPassword || '');
  if (password.length < 6) {
    throw new Error('Password minimal 6 karakter');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password maksimal ${MAX_PASSWORD_LENGTH} karakter`);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

async function hashPasswordAsync(plainPassword) {
  const password = String(plainPassword || '');
  if (password.length < 6) {
    throw new Error('Password minimal 6 karakter');
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password maksimal ${MAX_PASSWORD_LENGTH} karakter`);
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedBuf = await scryptAsync(password, salt, 64);
  return `scrypt$${salt}$${Buffer.from(derivedBuf).toString('hex')}`;
}

function verifyPassword(plainPassword, storedHash) {
  if (!plainPassword || typeof storedHash !== 'string') return false;
  const pwdStr = String(plainPassword);
  if (pwdStr.length > MAX_PASSWORD_LENGTH) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

  const [, salt, expectedHex] = parts;
  try {
    const derived = crypto.scryptSync(pwdStr, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

async function verifyPasswordAsync(plainPassword, storedHash) {
  if (!plainPassword || typeof storedHash !== 'string') return false;
  const pwdStr = String(plainPassword);
  if (pwdStr.length > MAX_PASSWORD_LENGTH) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;

  const [, salt, expectedHex] = parts;
  try {
    const derived = Buffer.from(await scryptAsync(pwdStr, salt, 64));
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function verifyDummyPassword(plainPassword) {
  verifyPassword(plainPassword, DUMMY_PASSWORD_HASH);
}

async function verifyDummyPasswordAsync(plainPassword) {
  await verifyPasswordAsync(plainPassword, DUMMY_PASSWORD_HASH);
}

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey || '')).digest('hex');
}

function maskApiKey(rawKey, { isMaster = false } = {}) {
  const clean = String(rawKey || '').trim();
  if (isMaster) return 'master••••';
  if (!clean) return null;
  if (clean.startsWith('wa_sk_') || clean.startsWith('wa_ak_')) {
    if (clean.length <= 14) return `${clean.slice(0, 8)}••••`;
    return `${clean.slice(0, 12)}••••${clean.slice(-4)}`;
  }
  if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
  return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
}

function generateApiKeySecret(prefix = 'wa_ak_') {
  return `${prefix}${crypto.randomBytes(24).toString('hex')}`;
}

function isDefaultAdminPasswordHash(storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  if (defaultPasswordCache.has(storedHash)) {
    return defaultPasswordCache.get(storedHash);
  }
  const initialEnvPwd = String(process.env.INITIAL_ADMIN_PASSWORD || '').trim();
  const matches =
    verifyPassword('admin12345', storedHash) ||
    (initialEnvPwd && initialEnvPwd !== 'admin12345' && verifyPassword(initialEnvPwd, storedHash));
  if (defaultPasswordCache.size >= 100) {
    const oldest = defaultPasswordCache.keys().next().value;
    defaultPasswordCache.delete(oldest);
  }
  defaultPasswordCache.set(storedHash, Boolean(matches));
  return Boolean(matches);
}

async function isDefaultAdminPasswordHashAsync(storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  if (defaultPasswordCache.has(storedHash)) {
    return defaultPasswordCache.get(storedHash);
  }
  const initialEnvPwd = String(process.env.INITIAL_ADMIN_PASSWORD || '').trim();
  let matches = await verifyPasswordAsync('admin12345', storedHash);
  if (!matches && initialEnvPwd && initialEnvPwd !== 'admin12345') {
    matches = await verifyPasswordAsync(initialEnvPwd, storedHash);
  }
  if (defaultPasswordCache.size >= 100) {
    const oldest = defaultPasswordCache.keys().next().value;
    defaultPasswordCache.delete(oldest);
  }
  defaultPasswordCache.set(storedHash, Boolean(matches));
  return Boolean(matches);
}

function getDefaultTokenTtlSeconds() {
  const parsed = Number(process.env.AUTH_TOKEN_TTL_SECONDS);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : TOKEN_TTL_SECONDS;
}

function signToken(user, ttlSeconds = getDefaultTokenTtlSeconds()) {
  const safeTtl =
    Number.isFinite(Number(ttlSeconds)) && Number(ttlSeconds) > 0
      ? Math.floor(Number(ttlSeconds))
      : TOKEN_TTL_SECONDS;
  const now = Math.floor(Date.now() / 1000);
  const jti = crypto.randomUUID();
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: user.id,
      jti,
      username: user.username,
      role: user.role,
      tv: Number(user.token_version || 1),
      iat: now,
      exp: now + safeTtl,
    })
  );
  const data = `${header}.${payload}`;
  const sig = crypto
    .createHmac('sha256', getTokenSecret())
    .update(data)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

  return {
    token: `${data}.${sig}`,
    jti,
    expiresInSeconds: safeTtl,
    expiresAt: new Date((now + safeTtl) * 1000).toISOString(),
  };
}

function generateCsrfToken() {
  return crypto.randomBytes(24).toString('hex');
}

function signApiKeyToken(authDescriptor, keyDigest, ttlSeconds = getDefaultTokenTtlSeconds()) {
  const safeTtl =
    Number.isFinite(Number(ttlSeconds)) && Number(ttlSeconds) > 0
      ? Math.floor(Number(ttlSeconds))
      : TOKEN_TTL_SECONDS;
  const now = Math.floor(Date.now() / 1000);
  const jti = crypto.randomUUID();
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      sub: authDescriptor.userId || 0,
      jti,
      kind: 'apikey',
      role: authDescriptor.role,
      sid: authDescriptor.sessionId || null,
      kid: authDescriptor.apiKeyId || null,
      kh: keyDigest || '',
      actor: authDescriptor.actor || 'apikey:session',
      scopes: Array.isArray(authDescriptor.scopes) ? authDescriptor.scopes : ['*'],
      scope: 'auth',
      iat: now,
      exp: now + safeTtl,
    })
  );
  const data = `${header}.${payload}`;
  const sig = crypto
    .createHmac('sha256', getTokenSecret())
    .update(data)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

  return {
    token: `${data}.${sig}`,
    jti,
    expiresInSeconds: safeTtl,
    expiresAt: new Date((now + safeTtl) * 1000).toISOString(),
  };
}

function signScopedJwt(payloadObj, ttlSeconds = 300) {
  const safeTtl = Math.max(30, Math.floor(Number(ttlSeconds) || 300));
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      ...payloadObj,
      iat: now,
      exp: now + safeTtl,
    })
  );
  const data = `${header}.${payload}`;
  const sig = crypto
    .createHmac('sha256', getTokenSecret())
    .update(data)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  return `${data}.${sig}`;
}

function verifyScopedJwt(token, expectedScope) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, sigPart] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getTokenSecret())
    .update(`${headerPart}.${payloadPart}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  if (!timingSafeEqualStr(sigPart, expectedSig)) return null;
  try {
    const payload = JSON.parse(fromBase64Url(payloadPart));
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || now >= payload.exp) return null;
    if (expectedScope && payload.scope !== expectedScope) return null;
    return payload;
  } catch {
    return null;
  }
}

function signTemp2faToken(user) {
  return signScopedJwt(
    {
      sub: user.id,
      username: user.username,
      tv: Number(user.token_version || 1),
      scope: '2fa_pending',
    },
    300
  );
}

function verifyTemp2faToken(token) {
  return verifyScopedJwt(token, '2fa_pending');
}

function sign2faSetupToken(userId, secret) {
  return signScopedJwt(
    {
      sub: userId,
      secret,
      scope: '2fa_setup',
    },
    600
  );
}

function verify2faSetupToken(token) {
  return verifyScopedJwt(token, '2fa_setup');
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerPart, payloadPart, sigPart] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getTokenSecret())
    .update(`${headerPart}.${payloadPart}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');

  if (!timingSafeEqualStr(sigPart, expectedSig)) {
    return null;
  }

  try {
    const payload = JSON.parse(fromBase64Url(payloadPart));
    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || now >= payload.exp) {
      return null;
    }
    if (payload.scope && payload.scope !== 'auth') {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

function ensureInitialAdmin() {
  if (String(process.env.SKIP_INITIAL_ADMIN || '').toLowerCase() === 'true') {
    return null;
  }
  if (db.countUsers() > 0) {
    return null;
  }

  const username = String(process.env.INITIAL_ADMIN_USERNAME || 'admin').trim();
  const password = String(process.env.INITIAL_ADMIN_PASSWORD || 'admin12345').trim();
  const fullName = String(process.env.INITIAL_ADMIN_NAME || 'Administrator Gateway').trim();

  if (password.length < 6) {
    console.warn('[Auth] INITIAL_ADMIN_PASSWORD minimal 6 karakter; admin awal tidak dibuat.');
    return null;
  }

  const created = db.createUser({
    username,
    full_name: fullName,
    password_hash: hashPassword(password),
    role: 'admin',
    can_create_sessions: true,
    max_sessions: 0,
    is_active: true,
  });
  console.log(`[Auth] Admin awal "${username}" dibuat. Segera ubah password bawaan setelah login.`);
  return created;
}

class LoginRateLimiter {
  constructor() {
    this.attempts = new Map();
  }

  _prune(entry, now) {
    if (!entry) return null;
    if (now - entry.firstFailedAt > LOGIN_WINDOW_MS) {
      return null;
    }
    return entry;
  }

  check(key) {
    const now = Date.now();
    const entry = this._prune(this.attempts.get(key), now);
    if (!entry) {
      this.attempts.delete(key);
      return { allowed: true };
    }
    if (entry.count >= MAX_LOGIN_FAILURES) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((LOGIN_WINDOW_MS - (now - entry.firstFailedAt)) / 1000)
      );
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true };
  }

  recordFailure(key) {
    const now = Date.now();
    if (this.attempts.size > 5000) {
      for (const [k, entry] of this.attempts.entries()) {
        if (!this._prune(entry, now)) {
          this.attempts.delete(k);
        }
      }
      while (this.attempts.size > 5000) {
        const oldestKey = this.attempts.keys().next().value;
        this.attempts.delete(oldestKey);
      }
    }
    const existing = this._prune(this.attempts.get(key), now);
    if (!existing) {
      this.attempts.set(key, { count: 1, firstFailedAt: now });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }

  clear(key) {
    this.attempts.delete(key);
  }

  async checkAsync(key) {
    if (!isRedisAvailable()) return this.check(key);
    const client = getSharedCommandClient();
    if (!client) return this.check(key);
    const redisKey = `wa_login_fail:${String(key)}`;
    try {
      const [cntRaw, pttl] = await Promise.all([client.get(redisKey), client.pttl(redisKey)]);
      const count = Number(cntRaw || 0);
      if (count >= MAX_LOGIN_FAILURES) {
        const msLeft = pttl > 0 ? pttl : LOGIN_WINDOW_MS;
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(msLeft / 1000)),
        };
      }
      return { allowed: true };
    } catch {
      return this.check(key);
    }
  }

  async recordFailureAsync(key) {
    if (!isRedisAvailable()) return this.recordFailure(key);
    const client = getSharedCommandClient();
    if (!client) return this.recordFailure(key);
    const redisKey = `wa_login_fail:${String(key)}`;
    try {
      const count = await client.incr(redisKey);
      if (count === 1) {
        await client.pexpire(redisKey, LOGIN_WINDOW_MS);
      }
      return count;
    } catch {
      return this.recordFailure(key);
    }
  }

  async clearAsync(key) {
    this.attempts.delete(key);
    if (!isRedisAvailable()) return;
    const client = getSharedCommandClient();
    if (!client) return;
    try {
      await client.del(`wa_login_fail:${String(key)}`);
    } catch {}
  }
}

class SlidingRateLimiter {
  constructor(maxRequests = 180, windowMs = 60 * 1000) {
    this.maxRequests = Number(maxRequests);
    this.windowMs = Number(windowMs) || 60 * 1000;
    this.buckets = new Map();
  }

  checkAndHit(key) {
    if (!Number.isFinite(this.maxRequests) || this.maxRequests <= 0) {
      return { allowed: true, remaining: 9999, retryAfterSeconds: 0 };
    }
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const timestamps = (this.buckets.get(key) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= this.maxRequests) {
      const oldest = timestamps[0] || now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.buckets.set(key, timestamps);
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    timestamps.push(now);
    this.buckets.set(key, timestamps);
    if (this.buckets.size > 5000) {
      for (const [k, list] of this.buckets.entries()) {
        if (!list.some((ts) => ts > cutoff)) this.buckets.delete(k);
      }
      while (this.buckets.size > 5000) {
        const oldestKey = this.buckets.keys().next().value;
        this.buckets.delete(oldestKey);
      }
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      retryAfterSeconds: 0,
    };
  }

  async checkAndHitAsync(key) {
    if (!Number.isFinite(this.maxRequests) || this.maxRequests <= 0) {
      return { allowed: true, remaining: 9999, retryAfterSeconds: 0 };
    }
    if (!isRedisAvailable()) {
      return this.checkAndHit(key);
    }
    const client = getSharedCommandClient();
    if (!client) {
      return this.checkAndHit(key);
    }
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const redisKey = `wa_rl:${String(key)}`;
    const member = `${now}:${crypto.randomBytes(4).toString('hex')}`;
    try {
      const results = await client
        .multi()
        .zremrangebyscore(redisKey, 0, cutoff)
        .zadd(redisKey, now, member)
        .zcard(redisKey)
        .zrange(redisKey, 0, 0, 'WITHSCORES')
        .pexpire(redisKey, this.windowMs + 5000)
        .exec();
      const count = Number(results?.[2]?.[1] || 0);
      if (count > this.maxRequests) {
        await client.zrem(redisKey, member).catch(() => {});
        const oldestScore = Number(results?.[3]?.[1]?.[1] || now);
        const retryAfterSeconds = Math.max(1, Math.ceil((oldestScore + this.windowMs - now) / 1000));
        return { allowed: false, remaining: 0, retryAfterSeconds };
      }
      return {
        allowed: true,
        remaining: Math.max(0, this.maxRequests - count),
        retryAfterSeconds: 0,
      };
    } catch {
      return this.checkAndHit(key);
    }
  }

  clear() {
    this.buckets.clear();
  }
}

function warnMissingAuthSecrets() {
  const masterVal = String(process.env.MASTER_API_KEY || '').trim();
  const jwtVal = String(process.env.AUTH_TOKEN_SECRET || '').trim();
  const dataEncVal = String(process.env.DATA_ENCRYPTION_KEY || '').trim();
  const isProd = process.env.NODE_ENV === 'production';
  const usesPlaceholder =
    masterVal.startsWith('change-this') ||
    jwtVal.startsWith('change-this') ||
    dataEncVal.startsWith('change-this');

  if (isProd) {
    if (!masterVal || !jwtVal || usesPlaceholder) {
      const err = new Error(
        '[Auth] MASTER_API_KEY, AUTH_TOKEN_SECRET, dan DATA_ENCRYPTION_KEY tidak boleh memakai placeholder change-this atau kosong saat NODE_ENV=production.'
      );
      err.code = 'ERR_INSECURE_PRODUCTION_SECRET';
      throw err;
    }
    if (!dataEncVal) {
      console.warn(
        '[Crypto] PERINGATAN PRODUKSI: DATA_ENCRYPTION_KEY belum diatur terpisah; sangat disarankan mengisi DATA_ENCRYPTION_KEY agar enkripsi database tidak bergantung pada AUTH_TOKEN_SECRET.'
      );
    }
    return;
  }

  if (!masterVal && !jwtVal) {
    console.warn(
      '[Auth] PERINGATAN: AUTH_TOKEN_SECRET dan MASTER_API_KEY belum diisi. Sesi login akan memakai secret sementara dan reset saat restart.'
    );
  }
}

module.exports = {
  COOKIE_NAME,
  CSRF_COOKIE_NAME,
  TOKEN_TTL_SECONDS,
  MAX_PASSWORD_LENGTH,
  MAX_LOGIN_FAILURES,
  ACCOUNT_LOCK_MINUTES,
  USERNAME_PATTERN,
  RESERVED_USERNAMES,
  timingSafeEqualStr,
  generateCsrfToken,
  validatePasswordStrength,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  verifyDummyPassword,
  verifyDummyPasswordAsync,
  hashApiKey,
  maskApiKey,
  generateApiKeySecret,
  isDefaultAdminPasswordHash,
  isDefaultAdminPasswordHashAsync,
  signToken,
  signApiKeyToken,
  verifyToken,
  signTemp2faToken,
  verifyTemp2faToken,
  sign2faSetupToken,
  verify2faSetupToken,
  parseCookies,
  ensureInitialAdmin,
  warnMissingAuthSecrets,
  LoginRateLimiter,
  SlidingRateLimiter,
};
