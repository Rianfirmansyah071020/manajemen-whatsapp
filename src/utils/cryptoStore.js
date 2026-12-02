'use strict';

const crypto = require('crypto');

const ENCRYPTED_PREFIX = 'enc:v1:';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
let warnedDefaultEncKey = false;

function resolveMasterSecretInput() {
  const explicit = String(process.env.DATA_ENCRYPTION_KEY || '').trim();
  if (explicit) return explicit;
  const fallbackAuth = String(process.env.AUTH_TOKEN_SECRET || process.env.MASTER_API_KEY || '').trim();
  if (fallbackAuth) return fallbackAuth;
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

function deriveAesKey() {
  const input = resolveMasterSecretInput();
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(input, 'utf8'),
      Buffer.from('wa-gw-enc-salt-v1', 'utf8'),
      Buffer.from('wa-gw-aes-256-gcm', 'utf8'),
      32
    )
  );
}

function deriveHmacLookupKey() {
  const input = resolveMasterSecretInput();
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(input, 'utf8'),
      Buffer.from('wa-gw-hmac-salt-v1', 'utf8'),
      Buffer.from('wa-gw-api-key-lookup', 'utf8'),
      32
    )
  );
}

function isEncryptedSecret(val) {
  return typeof val === 'string' && val.startsWith(ENCRYPTED_PREFIX);
}

function encryptSecret(plaintext) {
  if (plaintext === null || plaintext === undefined) return null;
  const raw = String(plaintext);
  if (!raw) return null;
  if (isEncryptedSecret(raw)) return raw;
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(raw, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptSecret(stored) {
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
    const key = deriveAesKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function hmacSha256Hex(rawValue) {
  if (!rawValue) return null;
  return crypto
    .createHmac('sha256', deriveHmacLookupKey())
    .update(String(rawValue))
    .digest('hex');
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

function verifyTotpToken(secret, code, { window = 1, nowMs = Date.now() } = {}) {
  const cleanCode = String(code || '').replace(/\s+/g, '');
  if (!secret || !/^\d{6}$/.test(cleanCode)) return false;
  const currentCounter = Math.floor(nowMs / 1000 / 30);
  const safeWindow = Math.min(Math.max(Number(window) || 0, 0), 3);
  const codeBuf = Buffer.from(cleanCode, 'utf8');
  for (let step = -safeWindow; step <= safeWindow; step += 1) {
    const candidate = generateTotpCode(secret, currentCounter + step);
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === codeBuf.length && crypto.timingSafeEqual(candBuf, codeBuf)) {
      return true;
    }
  }
  return false;
}

function normalizeRecoveryCode(rawCode) {
  return String(rawCode || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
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
  isEncryptedSecret,
  encryptSecret,
  decryptSecret,
  hmacSha256Hex,
  base32Encode,
  base32Decode,
  generateTotpSecret,
  buildOtpAuthUri,
  generateTotpCode,
  verifyTotpToken,
  hashRecoveryCode,
  generateRecoveryCodes,
};
