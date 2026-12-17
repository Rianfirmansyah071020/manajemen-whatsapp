'use strict';

const crypto = require('crypto');

const ENCRYPTED_PREFIX = 'enc:v1:';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
let warnedDefaultEncKey = false;

function hasExplicitDataEncryptionKey() {
  const explicit = String(process.env.DATA_ENCRYPTION_KEY || '').trim();
  return Boolean(explicit && !explicit.startsWith('change-this'));
}

function resolvePreviousSecretInputs() {
  const combinedRaw = [
    String(process.env.PREVIOUS_DATA_ENCRYPTION_KEY || '').trim(),
    String(process.env.IMPORT_ALLOWED_DECRYPTION_KEYS || '').trim(),
  ]
    .filter(Boolean)
    .join(',');
  if (!combinedRaw) return [];
  const primary = resolveMasterSecretInput();
  return Array.from(
    new Set(
      combinedRaw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => Boolean(s) && s !== primary)
    )
  );
}

function resolveMasterSecretInput() {
  const explicit = String(process.env.DATA_ENCRYPTION_KEY || '').trim();
  if (explicit) return explicit;
  const fallbackAuth = String(process.env.AUTH_TOKEN_SECRET || process.env.MASTER_API_KEY || '').trim();
  if (fallbackAuth) {
    if (!warnedDefaultEncKey && process.env.NODE_ENV === 'production') {
      warnedDefaultEncKey = true;
      console.warn(
        '[Crypto] PERINGATAN: DATA_ENCRYPTION_KEY belum diatur terpisah; memakai fallback AUTH_TOKEN_SECRET/MASTER_API_KEY. Set DATA_ENCRYPTION_KEY terpisah agar rotasi JWT tidak merusak dekripsi database.'
      );
    }
    return fallbackAuth;
  }
  if (!warnedDefaultEncKey) {
    warnedDefaultEncKey = true;
    if (process.env.NODE_ENV !== 'test') {
      console.warn(
        '[Crypto] DATA_ENCRYPTION_KEY / AUTH_TOKEN_SECRET belum diisi; memakai kunci fallback internal sementara.'
      );
    }
  }
  return 'wa-multi-gateway-dev-fallback-key-v1';
}

const keyDerivationCache = new Map();
const MAX_KEY_DERIVATION_CACHE = 32;

function getOrDeriveKey(purpose, salt, info, secretOverride = null) {
  const input = secretOverride ? String(secretOverride) : resolveMasterSecretInput();
  const cacheKey = `${purpose}:${input}`;
  const existing = keyDerivationCache.get(cacheKey);
  if (existing) return existing;

  const derived = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(input, 'utf8'),
      Buffer.from(salt, 'utf8'),
      Buffer.from(info, 'utf8'),
      32
    )
  );
  if (keyDerivationCache.size >= MAX_KEY_DERIVATION_CACHE) {
    keyDerivationCache.clear();
  }
  keyDerivationCache.set(cacheKey, derived);
  return derived;
}

function deriveAesKey(secretOverride = null) {
  return getOrDeriveKey('aes', 'wa-gw-enc-salt-v1', 'wa-gw-aes-256-gcm', secretOverride);
}

function deriveHmacLookupKey(secretOverride = null) {
  return getOrDeriveKey('hmac', 'wa-gw-hmac-salt-v1', 'wa-gw-api-key-lookup', secretOverride);
}

function isEncryptedSecret(val) {
  return typeof val === 'string' && val.startsWith(ENCRYPTED_PREFIX);
}

function encryptSecretWithKey(plaintext, secretOverride = null) {
  if (plaintext === null || plaintext === undefined) return null;
  const raw = String(plaintext);
  if (!raw) return null;
  if (isEncryptedSecret(raw)) return raw;
  const key = deriveAesKey(secretOverride);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptSecretWithKey(stored, secretOverride = null) {
  if (stored === null || stored === undefined) return null;
  const raw = String(stored);
  if (!raw) return null;
  if (!isEncryptedSecret(raw)) return raw;
  const parts = raw.slice(ENCRYPTED_PREFIX.length).split(':');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    const key = deriveAesKey(secretOverride);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function encryptSecret(plaintext) {
  return encryptSecretWithKey(plaintext, null);
}

function decryptSecret(stored) {
  if (stored === null || stored === undefined) return null;
  const raw = String(stored);
  if (!raw) return null;
  if (!isEncryptedSecret(raw)) return raw;
  const primaryRes = decryptSecretWithKey(raw, null);
  if (primaryRes !== null) return primaryRes;
  for (const prevSecret of resolvePreviousSecretInputs()) {
    const fallbackRes = decryptSecretWithKey(raw, prevSecret);
    if (fallbackRes !== null) return fallbackRes;
  }
  return null;
}

function hmacSha256HexWithKey(rawValue, secretOverride = null) {
  if (!rawValue) return null;
  return crypto
    .createHmac('sha256', deriveHmacLookupKey(secretOverride))
    .update(String(rawValue))
    .digest('hex');
}

function hmacSha256Hex(rawValue) {
  return hmacSha256HexWithKey(rawValue, null);
}

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < buf.length; i += 1) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '')
    .toUpperCase()
    .replace(/=+$/g, '')
    .replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpSecret(numBytes = 20) {
  return base32Encode(crypto.randomBytes(numBytes));
}

function buildOtpAuthUri({ secret, issuer = 'WA-Gateway', accountName = 'operator' } = {}) {
  const cleanIssuer = encodeURIComponent(String(issuer || 'WA-Gateway'));
  const cleanAccount = encodeURIComponent(String(accountName || 'operator'));
  return `otpauth://totp/${cleanIssuer}:${cleanAccount}?secret=${encodeURIComponent(
    String(secret || '')
  )}&issuer=${cleanIssuer}&algorithm=SHA1&digits=6&period=30`;
}

function generateTotpCode(secret, counter) {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, '0');
}

function verifyTotpToken(secret, code, { window = 1, nowMs = Date.now(), returnStep = false } = {}) {
  const cleanCode = String(code || '').replace(/\s+/g, '');
  if (!secret || !/^\d{6}$/.test(cleanCode)) {
    return returnStep ? { valid: false, step: null } : false;
  }
  const currentCounter = Math.floor(nowMs / 1000 / 30);
  const safeWindow = Math.min(Math.max(Number(window) || 0, 0), 3);
  const codeBuf = Buffer.from(cleanCode, 'utf8');
  for (let step = -safeWindow; step <= safeWindow; step += 1) {
    const targetCounter = currentCounter + step;
    const candidate = generateTotpCode(secret, targetCounter);
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === codeBuf.length && crypto.timingSafeEqual(candBuf, codeBuf)) {
      return returnStep ? { valid: true, step: targetCounter } : true;
    }
  }
  return returnStep ? { valid: false, step: null } : false;
}

function normalizeRecoveryCode(rawCode) {
  return String(rawCode || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function decryptBinaryBuffer(inputBuffer, secretOverride = null) {
  const buf = Buffer.isBuffer(inputBuffer) ? inputBuffer : Buffer.from(inputBuffer || '');
  const magic = buf.subarray(0, 5).toString('utf8');
  if (magic !== 'WABK1' || buf.length < 33) {
    throw new Error('Format file backup terenkripsi tidak valid (bukan WABK1)');
  }
  const iv = buf.subarray(5, 17);
  const authTag = buf.subarray(17, 33);
  const encrypted = buf.subarray(33);
  const decryptWith = (override) => {
    const key = deriveAesKey(override);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]);
  };

  const candidates = Array.isArray(secretOverride)
    ? secretOverride.map((s) => String(s || '').trim()).filter(Boolean)
    : secretOverride !== null && secretOverride !== undefined && String(secretOverride).trim()
      ? [String(secretOverride).trim()]
      : null;

  if (candidates && candidates.length > 0) {
    let lastErr = null;
    for (const candidate of candidates) {
      try {
        return decryptWith(candidate);
      } catch (err) {
        lastErr = err;
      }
    }
    const safeErr = new Error('Gagal mendekripsi arsip backup: kunci dekripsi tidak cocok atau data rusak');
    safeErr.statusCode = 400;
    safeErr.cause = lastErr;
    throw safeErr;
  }

  try {
    return decryptWith(null);
  } catch (err) {
    for (const prevSecret of resolvePreviousSecretInputs()) {
      try {
        return decryptWith(prevSecret);
      } catch {
        // Try next keyring secret
      }
    }
    const safeErr = new Error('Gagal mendekripsi arsip backup: kunci dekripsi tidak cocok atau data rusak');
    safeErr.statusCode = 400;
    safeErr.cause = err;
    throw safeErr;
  }
}

function encryptBinaryBuffer(rawBuffer, secretOverride = null) {
  const plain = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || '');
  const key = deriveAesKey(secretOverride);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from('WABK1', 'utf8'), iv, authTag, encrypted]);
}

function hashRecoveryCode(rawCode) {
  const norm = normalizeRecoveryCode(rawCode);
  if (!norm) return '';
  return crypto.createHash('sha256').update(`rec:${norm}`).digest('hex');
}

function generateRecoveryCodes(count = 6) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const partA = crypto.randomBytes(2).toString('hex').toUpperCase();
    const partB = crypto.randomBytes(2).toString('hex').toUpperCase();
    codes.push(`${partA}-${partB}`);
  }
  return codes;
}

module.exports = {
  ENCRYPTED_PREFIX,
  hasExplicitDataEncryptionKey,
  resolvePreviousSecretInputs,
  isEncryptedSecret,
  encryptSecret,
  decryptSecret,
  encryptSecretWithKey,
  decryptSecretWithKey,
  encryptBinaryBuffer,
  decryptBinaryBuffer,
  hmacSha256Hex,
  hmacSha256HexWithKey,
  base32Encode,
  base32Decode,
  generateTotpSecret,
  buildOtpAuthUri,
  generateTotpCode,
  verifyTotpToken,
  hashRecoveryCode,
  generateRecoveryCodes,
};
