const QRCode = require('qrcode');
const db = require('../config/db');
const AuthService = require('../services/AuthService');
const RealtimeBus = require('../services/RealtimeBus');
const cryptoStore = require('../utils/cryptoStore');
const { VALID_API_SCOPES, resolveApiKeyCredential, resolveAuthFromRequest } = require('../middlewares/authMiddleware');
const { sendServerError } = require('../utils/errorSanitizer');

const loginLimiter = new AuthService.LoginRateLimiter();
const loginIpLimiter = new AuthService.SlidingRateLimiter(
  Math.max(0, Number(process.env.LOGIN_IP_RATE_LIMIT_MAX ?? 40) || 0),
  5 * 60 * 1000
);
const registerLimiter = new AuthService.SlidingRateLimiter(
  Math.max(0, Number(process.env.REGISTER_IP_RATE_LIMIT_MAX ?? 10) || 0),
  10 * 60 * 1000
);

async function enforceLoginIpLimit(req, res, next) {
  const rate = await loginIpLimiter.checkAndHitAsync(`loginip:${req.ip || 'local'}`);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: `Terlalu banyak permintaan autentikasi dari IP ini. Coba lagi dalam ${rate.retryAfterSeconds} detik.`,
    });
  }
  return next();
}

function getPublicRegistrationConfig() {
  const enabled = db.getGatewaySetting('allow_public_registration', 'true') !== 'false';
  const canCreateSessions =
    db.getGatewaySetting('registration_default_can_create', 'true') !== 'false';
  const rawMax = Number(
    db.getGatewaySetting(
      'registration_default_max_sessions',
      process.env.DEFAULT_USER_MAX_SESSIONS ?? '3'
    )
  );
  const maxSessions = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 3;
  return { enabled, canCreateSessions, maxSessions };
}

function setCsrfCookie(req, res, maxAgeSeconds) {
  const token = AuthService.generateCsrfToken();
  const parts = [
    `${AuthService.CSRF_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (req.secure || process.env.COOKIE_SECURE === 'true') {
    parts.push('Secure');
  }
  res.append('Set-Cookie', parts.join('; '));
  return token;
}

function setAuthCookie(req, res, token, maxAgeSeconds) {
  const parts = [
    `${AuthService.COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (req.secure || process.env.COOKIE_SECURE === 'true') {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
  setCsrfCookie(req, res, maxAgeSeconds);
}

function clearAuthCookie(req, res) {
  const parts = [
    `${AuthService.COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  const csrfParts = [
    `${AuthService.CSRF_COOKIE_NAME}=`,
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (req?.secure || process.env.COOKIE_SECURE === 'true') {
    parts.push('Secure');
    csrfParts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
  res.append('Set-Cookie', csrfParts.join('; '));
}

async function loginWithApiKey(req, res) {
  try {
    const rawKey = String(req.body?.apiKey || req.body?.api_key || req.get('X-API-Key') || '').trim();
    if (!rawKey) {
      return res.status(400).json({ success: false, error: 'API Key wajib diisi' });
    }
    const clientIp = req.ip || req.socket?.remoteAddress || null;
    const rateKey = `key:${clientIp || 'local'}`;
    if (!(await loginLimiter.checkAsync(rateKey)).allowed) {
      return res.status(429).json({
        success: false,
        error: 'Terlalu banyak percobaan login API key gagal. Tunggu 5 menit.',
      });
    }
    const resolved = resolveApiKeyCredential(rawKey, clientIp);
    if (!resolved || !resolved.ok) {
      await loginLimiter.recordFailureAsync(rateKey);
      return res.status(401).json({
        success: false,
        error: resolved?.error || 'API Key tidak valid atau ditolak',
      });
    }
    await loginLimiter.clearAsync(rateKey);
    const keyDigest = cryptoStore.hmacSha256Hex(rawKey);
    const { token, expiresInSeconds, expiresAt } = AuthService.signApiKeyToken(resolved.auth, keyDigest);
    setAuthCookie(req, res, token, expiresInSeconds);
    db.createAuditLog({
      actor: resolved.auth.actor || 'apikey:login',
      action: 'auth.login_key',
      target: resolved.auth.sessionId || resolved.auth.role,
      ip_address: clientIp,
    });
    return res.json({
      success: true,
      data: {
        type: 'apikey',
        role: resolved.auth.role,
        sessionId: resolved.auth.sessionId || null,
        expiresAt,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

function verifyUserTotpOrRecovery(
  userRow,
  rawCode,
  { consumeRecovery = true, enforceLoginReplay = false } = {}
) {
  const cleanCode = String(rawCode || '').trim();
  if (!cleanCode) return { ok: false, usedRecovery: false };
  const secret = userRow?.totp_secret_enc ? cryptoStore.decryptSecret(userRow.totp_secret_enc) : null;
  if (secret) {
    const check = cryptoStore.verifyTotpToken(secret, cleanCode, { window: 1, returnStep: true });
    if (check?.valid) {
      if (enforceLoginReplay && !db.consumeUserTotpStep(userRow.id, check.step)) {
        return { ok: false, usedRecovery: false, replayed: true };
      }
      return { ok: true, usedRecovery: false };
    }
  }
  const codeHash = cryptoStore.hashRecoveryCode(cleanCode);
  if (codeHash) {
    const matched = consumeRecovery
      ? db.consumeUserRecoveryCode(userRow.id, codeHash)
      : db.hasUserRecoveryCode(userRow.id, codeHash);
    if (matched) {
      return { ok: true, usedRecovery: consumeRecovery };
    }
  }
  return { ok: false, usedRecovery: false };
}

async function issueUserLoginSuccess(req, res, userRow) {
  const safeUser = db.getUserById(userRow.id);
  const { token, jti, expiresInSeconds, expiresAt } = AuthService.signToken(safeUser);
  db.createAuthSession({
    jti,
    user_id: safeUser.id,
    ip_address: req.ip || null,
    user_agent: req.get('User-Agent') || null,
    expires_at: expiresAt,
  });
  setAuthCookie(req, res, token, expiresInSeconds);
  const usingDefaultPassword =
    userRow.role === 'admin' && (await AuthService.isDefaultAdminPasswordHashAsync(userRow.password_hash));

  return res.json({
    success: true,
    data: {
      user: safeUser,
      expiresAt,
      usingDefaultPassword,
      ownedSessionsCount: db.countOwnedSessions(safeUser.id),
    },
  });
}

async function completeLoginAfterTotpCheck(req, res, userRow, rateKey, supplied2faCode) {
  if (userRow.totp_enabled && userRow.totp_secret_enc) {
    if (!supplied2faCode) {
      const tempToken = AuthService.signTemp2faToken(userRow);
      return res.json({
        success: true,
        requires2fa: true,
        data: {
          requires2fa: true,
          tempToken,
          username: userRow.username,
        },
      });
    }
    const totpCheck = verifyUserTotpOrRecovery(userRow, supplied2faCode, { enforceLoginReplay: true });
    if (!totpCheck.ok) {
      await loginLimiter.recordFailureAsync(rateKey);
      db.recordFailedLogin(userRow.id, {
        maxAttempts: AuthService.MAX_LOGIN_FAILURES,
        lockMinutes: AuthService.ACCOUNT_LOCK_MINUTES,
      });
      db.createAuditLog({
        actor: `anonymous:${userRow.username}`,
        action: 'auth.login_failed',
        target: userRow.username,
        detail: 'Kode verifikasi 2FA tidak valid',
        ip_address: req.ip || null,
      });
      return res.status(401).json({
        success: false,
        error: 'Kode verifikasi 2FA / recovery code tidak valid',
      });
    }
  }
  await loginLimiter.clearAsync(rateKey);
  db.touchUserLogin(userRow.id);
  db.createAuditLog({
    actor: `user:${userRow.username}`,
    action: 'auth.login',
    target: userRow.username,
    detail: `Role ${userRow.role}${userRow.totp_enabled ? ' (2FA)' : ''}`,
    ip_address: req.ip || null,
  });
  return issueUserLoginSuccess(req, res, userRow);
}

async function login(req, res) {
  try {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');

    if (!username || !password) {
      return res.status(400).json({
        success: false,
        error: 'Username dan password wajib diisi',
      });
    }

    if (password.length > AuthService.MAX_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        error: `Password maksimal ${AuthService.MAX_PASSWORD_LENGTH} karakter`,
      });
    }

    const ipRate = await loginIpLimiter.checkAndHitAsync(`loginip:${req.ip || 'local'}`);
    if (!ipRate.allowed) {
      res.setHeader('Retry-After', String(ipRate.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: `Terlalu banyak permintaan login dari IP ini. Coba lagi dalam ${ipRate.retryAfterSeconds} detik.`,
      });
    }

    const rateKey = `${req.ip || 'local'}:${username.toLowerCase()}`;
    const check = await loginLimiter.checkAsync(rateKey);
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${check.retryAfterSeconds} detik.`,
      });
    }

    const userRow = db.getUserAuthByUsername(username);
    if (userRow && userRow.locked_until) {
      const lockedUntilMs = Date.parse(String(userRow.locked_until).replace(' ', 'T') + 'Z');
      if (Number.isFinite(lockedUntilMs) && lockedUntilMs > Date.now()) {
        const retrySec = Math.max(1, Math.ceil((lockedUntilMs - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        return res.status(429).json({
          success: false,
          error: `Akun dikunci sementara karena terlalu banyak percobaan login gagal. Coba lagi dalam ${retrySec} detik atau minta admin membuka kunci.`,
        });
      }
    }

    const passwordMatches = userRow
      ? await AuthService.verifyPasswordAsync(password, userRow.password_hash)
      : await AuthService.verifyDummyPasswordAsync(password);
    if (!userRow || !passwordMatches) {
      await loginLimiter.recordFailureAsync(rateKey);
      if (userRow) {
        db.recordFailedLogin(userRow.id, {
          maxAttempts: AuthService.MAX_LOGIN_FAILURES,
          lockMinutes: AuthService.ACCOUNT_LOCK_MINUTES,
        });
      }
      db.createAuditLog({
        actor: `anonymous:${username}`,
        action: 'auth.login_failed',
        target: username,
        detail: 'Password atau username salah',
        ip_address: req.ip || null,
      });
      return res.status(401).json({
        success: false,
        error: 'Username atau password salah',
      });
    }

    if (!userRow.is_active) {
      return res.status(403).json({
        success: false,
        error: 'Akun pengguna ini sedang dinonaktifkan oleh admin',
      });
    }

    const suppliedCode = String(req.body?.totpCode || req.body?.code || req.body?.recoveryCode || '').trim();
    return completeLoginAfterTotpCheck(req, res, userRow, rateKey, suppliedCode);
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function register(req, res) {
  try {
    const regCfg = getPublicRegistrationConfig();
    if (!regCfg.enabled) {
      return res.status(403).json({
        success: false,
        error: 'Pendaftaran akun mandiri saat ini dinonaktifkan oleh admin.',
      });
    }

    const rateKey = `reg:${req.ip || 'local'}`;
    const rate = await registerLimiter.checkAndHitAsync(rateKey);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: `Terlalu banyak percobaan pendaftaran. Coba lagi dalam ${rate.retryAfterSeconds} detik.`,
      });
    }

    const body = req.body || {};
    const cleanFullName = String(body.full_name || '').trim();
    const cleanUsername = String(body.username || '').trim();
    const password = String(body.password || '');

    if (cleanFullName.length < 2 || cleanFullName.length > 80) {
      return res.status(400).json({
        success: false,
        error: 'Nama lengkap wajib diisi (2-80 karakter)',
      });
    }
    if (
      !AuthService.USERNAME_PATTERN.test(cleanUsername) ||
      AuthService.RESERVED_USERNAMES.has(cleanUsername.toLowerCase())
    ) {
      return res.status(400).json({
        success: false,
        error: 'Username wajib 3-40 karakter (huruf, angka, titik, _, -) dan bukan nama terlarang',
      });
    }
    const pwdCheck = AuthService.validatePasswordStrength(password, cleanUsername);
    if (!pwdCheck.ok) {
      return res.status(400).json({
        success: false,
        error: pwdCheck.error,
      });
    }
    if (body.confirmPassword !== undefined && password !== String(body.confirmPassword)) {
      return res.status(400).json({
        success: false,
        error: 'Konfirmasi password tidak cocok',
      });
    }
    if (db.getUserByUsername(cleanUsername)) {
      return res.status(409).json({
        success: false,
        error: `Username "${cleanUsername}" sudah digunakan`,
      });
    }

    const created = db.createUser({
      username: cleanUsername,
      full_name: cleanFullName,
      password_hash: await AuthService.hashPasswordAsync(password),
      role: 'user',
      can_create_sessions: regCfg.canCreateSessions,
      max_sessions: regCfg.maxSessions,
      is_active: true,
    });
    db.touchUserLogin(created.id);

    db.createAuditLog({
      actor: `user:${created.username}`,
      action: 'auth.register',
      target: created.username,
      detail: `Registrasi mandiri (can_create=${regCfg.canCreateSessions}, max_sessions=${regCfg.maxSessions})`,
      ip_address: req.ip || null,
    });

    const safeUser = db.getUserById(created.id);
    const { token, jti, expiresInSeconds, expiresAt } = AuthService.signToken(safeUser);
    db.createAuthSession({
      jti,
      user_id: safeUser.id,
      ip_address: req.ip || null,
      user_agent: req.get('User-Agent') || null,
      expires_at: expiresAt,
    });
    setAuthCookie(req, res, token, expiresInSeconds);

    return res.status(201).json({
      success: true,
      data: {
        user: safeUser,
        expiresAt,
        usingDefaultPassword: false,
        ownedSessionsCount: 0,
      },
    });
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE constraint')) {
      return res.status(409).json({
        success: false,
        error: 'Username sudah digunakan',
      });
    }
    return sendServerError(res, err);
  }
}

async function logout(req, res) {
  try {
    const resolved = resolveAuthFromRequest({
      apiKeyHeader: req.get('X-API-Key'),
      authHeader: req.get('Authorization'),
      cookieHeader: req.headers.cookie,
      clientIp: req.ip || null,
    });
    if (resolved.ok && resolved.auth?.type === 'user') {
      const revokeAll = req.body?.all === true || req.query?.all === 'true';
      if (revokeAll || !resolved.auth.jti) {
        db.revokeAllUserAuthSessions(resolved.auth.userId);
        db.bumpUserTokenVersion(resolved.auth.userId);
        const disconnectUser = req.app?.get?.('disconnectUserSockets');
        if (typeof disconnectUser === 'function') {
          disconnectUser(resolved.auth.userId);
        }
      } else {
        db.revokeAuthSession(resolved.auth.jti, resolved.auth.userId);
        const disconnectUserJti = req.app?.get?.('disconnectUserSocketsByJti');
        if (typeof disconnectUserJti === 'function') {
          disconnectUserJti(resolved.auth.userId, resolved.auth.jti);
        }
      }
      db.createAuditLog({
        actor: resolved.auth.actor,
        action: 'auth.logout',
        target: resolved.auth.username,
        detail: revokeAll ? 'Keluar dari semua perangkat' : 'Pengguna keluar dari konsol',
        ip_address: req.ip || null,
      });
    }
  } catch {
    // Always clear cookie even if server is shutting down.
  }
  clearAuthCookie(req, res);
  return res.json({ success: true, message: 'Berhasil keluar' });
}

async function logoutAll(req, res) {
  if (req.auth?.type !== 'user') {
    return res.status(400).json({ success: false, error: 'Hanya tersedia untuk autentikasi akun pengguna' });
  }
  const revoked = db.revokeAllUserAuthSessions(req.auth.userId);
  db.bumpUserTokenVersion(req.auth.userId);
  const disconnectUser = req.app?.get?.('disconnectUserSockets');
  if (typeof disconnectUser === 'function') {
    disconnectUser(req.auth.userId);
  }
  db.createAuditLog({
    actor: req.auth.actor,
    action: 'auth.logout_all',
    target: req.auth.username,
    detail: `${revoked} sesi perangkat dicabut`,
    ip_address: req.ip || null,
  });
  clearAuthCookie(req, res);
  return res.json({ success: true, message: 'Semua sesi perangkat telah dicabut' });
}

async function listAuthSessions(req, res) {
  if (req.auth?.type !== 'user') {
    return res.json({ success: true, data: [] });
  }
  const rows = db.listUserAuthSessions(req.auth.userId).map((s) => ({
    ...s,
    isCurrent: Boolean(req.auth.jti && s.jti === req.auth.jti),
  }));
  return res.json({ success: true, data: rows });
}

async function revokeAuthSessionById(req, res) {
  if (req.auth?.type !== 'user') {
    return res.status(400).json({ success: false, error: 'Hanya tersedia untuk autentikasi akun pengguna' });
  }
  const targetJti = String(req.params.jti || '').trim();
  if (!targetJti) {
    return res.status(400).json({ success: false, error: 'ID sesi perangkat tidak valid' });
  }
  const ok = db.revokeAuthSession(targetJti, req.auth.userId);
  if (!ok) {
    return res.status(404).json({ success: false, error: 'Sesi perangkat tidak ditemukan atau sudah dicabut' });
  }
  const disconnectUserJti = req.app?.get?.('disconnectUserSocketsByJti');
  if (typeof disconnectUserJti === 'function') {
    disconnectUserJti(req.auth.userId, targetJti);
  }
  if (req.auth.jti === targetJti) {
    clearAuthCookie(req, res);
  }
  db.createAuditLog({
    actor: req.auth.actor,
    action: 'auth.session_revoke',
    target: targetJti,
    ip_address: req.ip || null,
  });
  return res.json({ success: true, message: 'Sesi perangkat dicabut' });
}

async function listApiKeys(req, res) {
  if (!req.auth || req.auth.type !== 'user') {
    return res.status(403).json({ success: false, error: 'Kelola API key melalui akun pengguna login' });
  }
  const isAdmin = req.auth.role === 'admin';
  const rows = db.listApiKeysForActor({ userId: req.auth.userId, isAdmin });
  return res.json({ success: true, data: rows });
}

async function createApiKey(req, res) {
  try {
    if (!req.auth || req.auth.type !== 'user') {
      return res.status(403).json({ success: false, error: 'Kelola API key melalui akun pengguna login' });
    }
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name || name.length > 80) {
      return res.status(400).json({ success: false, error: 'Nama API key wajib diisi (1-80 karakter)' });
    }
    const sessionId = body.session_id ? String(body.session_id).trim() : null;
    const isAdmin = req.auth.role === 'admin';
    if (sessionId) {
      if (!db.getSessionById(sessionId)) {
        return res.status(404).json({ success: false, error: 'Sesi target tidak ditemukan' });
      }
      if (!isAdmin) {
        const perm = db.getUserSessionPermission(req.auth.userId, sessionId);
        if (perm !== 'owner') {
          return res.status(403).json({
            success: false,
            error: 'Hanya pemilik sesi atau admin yang dapat membuat scoped API key untuk sesi ini',
          });
        }
      }
    } else if (!isAdmin) {
      return res.status(403).json({
        success: false,
        error: 'Operator non-admin wajib mengikat API key ke session_id miliknya',
      });
    }

    let cleanScopes;
    if (body.scopes === undefined) {
      cleanScopes = ['*'];
    } else if (!Array.isArray(body.scopes)) {
      return res.status(400).json({ success: false, error: 'scopes harus berupa array string yang valid' });
    } else {
      cleanScopes = Array.from(new Set(body.scopes.map((s) => String(s || '').trim()).filter(Boolean)));
      if (cleanScopes.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Pilih minimal satu scope izin untuk API key',
        });
      }
      const invalidScopes = cleanScopes.filter((s) => !VALID_API_SCOPES.has(s));
      if (invalidScopes.length > 0) {
        return res.status(400).json({
          success: false,
          error: `Scope API key tidak dikenal: ${invalidScopes.join(', ')}`,
        });
      }
      if (!isAdmin && cleanScopes.some((s) => s.startsWith('admin:'))) {
        return res.status(403).json({
          success: false,
          error: 'Operator non-admin tidak diizinkan menetapkan scope admin',
        });
      }
    }
    const allowedIps = body.allowed_ips ? String(body.allowed_ips).trim().slice(0, 500) : null;
    let expiresAt = null;
    if (body.expires_in_days !== undefined && body.expires_in_days !== null && body.expires_in_days !== '') {
      const days = Number(body.expires_in_days);
      if (!Number.isFinite(days) || days <= 0 || days > 3650) {
        return res.status(400).json({ success: false, error: 'expires_in_days harus bernilai 1-3650' });
      }
      expiresAt = new Date(Date.now() + Math.floor(days) * 86400_000).toISOString();
    }

    const rawSecret = AuthService.generateApiKeySecret('wa_ak_');
    const created = db.createApiKeyRecord({
      name,
      key_prefix: rawSecret.slice(0, 12),
      key_hash: AuthService.hashApiKey(rawSecret),
      session_id: sessionId,
      user_id: req.auth.userId,
      scopes: cleanScopes,
      allowed_ips: allowedIps,
      expires_at: expiresAt,
    });
    db.createAuditLog({
      actor: req.auth.actor,
      action: 'auth.api_key_create',
      target: `${name} (${sessionId || 'global'})`,
      detail: `scopes=${cleanScopes.join(',')}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'apikeys:changed',
      { action: 'created', keyId: created.id, session_id: sessionId || null, user_id: req.auth.userId },
      { scope: 'user', userId: req.auth.userId, includeMaster: req.auth.role === 'admin' }
    );
    return res.status(201).json({
      success: true,
      data: {
        ...created,
        key: rawSecret,
      },
      message: 'API key dibuat. Salin sekarang karena tidak akan ditampilkan ulang.',
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function revokeApiKey(req, res) {
  if (!req.auth || req.auth.type !== 'user') {
    return res.status(403).json({ success: false, error: 'Kelola API key melalui akun pengguna login' });
  }
  const keyId = Number(req.params.keyId);
  if (!Number.isInteger(keyId) || keyId <= 0) {
    return res.status(400).json({ success: false, error: 'ID API key tidak valid' });
  }
  const ok = db.revokeApiKeyRecord(keyId, {
    userId: req.auth.userId,
    isAdmin: req.auth.role === 'admin',
  });
  if (!ok) {
    return res.status(404).json({ success: false, error: 'API key tidak ditemukan' });
  }
  db.createAuditLog({
    actor: req.auth.actor,
    action: 'auth.api_key_revoke',
    target: String(keyId),
    ip_address: req.ip || null,
  });
  RealtimeBus.emitRealtime(
    'apikeys:changed',
    { action: 'revoked', keyId, user_id: req.auth.userId },
    { scope: 'user', userId: req.auth.userId, includeMaster: req.auth.role === 'admin' }
  );
  req.app?.get?.('disconnectApiKeySockets')?.(keyId);
  return res.json({ success: true, message: 'API key dicabut' });
}

async function status(req, res) {
  const regCfg = getPublicRegistrationConfig();
  const resolved = resolveAuthFromRequest({
    apiKeyHeader: req.get('X-API-Key'),
    authHeader: req.get('Authorization'),
    cookieHeader: req.headers.cookie,
    clientIp: req.ip || req.socket?.remoteAddress || null,
  });

  if (!resolved.ok) {
    return res.json({
      success: true,
      authenticated: false,
      registrationEnabled: regCfg.enabled,
      registrationDefaults: {
        canCreateSessions: regCfg.canCreateSessions,
        maxSessions: regCfg.maxSessions,
      },
      data: null,
    });
  }

  if (resolved.ok) {
    const reqCookies = AuthService.parseCookies(req.headers.cookie);
    if (reqCookies[AuthService.COOKIE_NAME] && !reqCookies[AuthService.CSRF_COOKIE_NAME]) {
      setCsrfCookie(req, res, AuthService.TOKEN_TTL_SECONDS);
    }
  }

  req.auth = resolved.auth;
  if (req.auth.type === 'user') {
    const user = db.getUserById(req.auth.userId);
    const userAuth = db.getUserAuthById(req.auth.userId);
    if (!user || !userAuth) {
      return res.json({
        success: true,
        authenticated: false,
        registrationEnabled: regCfg.enabled,
        registrationDefaults: {
          canCreateSessions: regCfg.canCreateSessions,
          maxSessions: regCfg.maxSessions,
        },
        data: null,
      });
    }
    const usingDefaultPassword =
      user.role === 'admin' && (await AuthService.isDefaultAdminPasswordHashAsync(userAuth.password_hash));
    return res.json({
      success: true,
      authenticated: true,
      registrationEnabled: regCfg.enabled,
      data: {
        type: 'user',
        user,
        usingDefaultPassword,
        ownedSessionsCount: db.countOwnedSessions(user.id),
        assignedSessionIds: db.getUserSessionIds(user.id),
      },
    });
  }

  return res.json({
    success: true,
    authenticated: true,
    registrationEnabled: regCfg.enabled,
    data: {
      type: 'apikey',
      role: req.auth.role,
      sessionId: req.auth.sessionId || null,
    },
  });
}

async function me(req, res) {
  if (req.auth.type === 'user') {
    const user = db.getUserById(req.auth.userId);
    const userAuth = db.getUserAuthById(req.auth.userId);
    if (!user || !userAuth) {
      return res.status(401).json({ success: false, error: 'Akun tidak ditemukan' });
    }
    const usingDefaultPassword =
      user.role === 'admin' && (await AuthService.isDefaultAdminPasswordHashAsync(userAuth.password_hash));
    return res.json({
      success: true,
      data: {
        type: 'user',
        user,
        usingDefaultPassword,
        ownedSessionsCount: db.countOwnedSessions(user.id),
        assignedSessionIds: db.getUserSessionIds(user.id),
      },
    });
  }

  return res.json({
    success: true,
    data: {
      type: 'apikey',
      role: req.auth.role,
      sessionId: req.auth.sessionId || null,
    },
  });
}

async function changePassword(req, res) {
  try {
    if (req.auth.type !== 'user') {
      return res.status(400).json({
        success: false,
        error: 'Perubahan password hanya tersedia untuk login akun pengguna',
      });
    }

    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const confirmPassword = req.body?.confirmPassword;

    if (!currentPassword || currentPassword.length > AuthService.MAX_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        error: 'Password saat ini wajib diisi',
      });
    }
    if (confirmPassword !== undefined && newPassword !== String(confirmPassword)) {
      return res.status(400).json({
        success: false,
        error: 'Konfirmasi password baru tidak cocok',
      });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({
        success: false,
        error: 'Password baru tidak boleh sama dengan password saat ini',
      });
    }
    const pwdCheck = AuthService.validatePasswordStrength(newPassword, req.auth.username);
    if (!pwdCheck.ok) {
      return res.status(400).json({
        success: false,
        error: pwdCheck.error,
      });
    }

    const userRow = db.getUserAuthById(req.auth.userId);
    if (!userRow || !(await AuthService.verifyPasswordAsync(currentPassword, userRow.password_hash))) {
      return res.status(401).json({
        success: false,
        error: 'Password saat ini tidak cocok',
      });
    }
    if (userRow.totp_enabled && userRow.totp_secret_enc) {
      const mfaCode = String(req.body?.totpCode || req.body?.code || req.body?.recoveryCode || '').trim();
      const mfaCheck = verifyUserTotpOrRecovery(userRow, mfaCode);
      if (!mfaCheck.ok) {
        return res.status(401).json({
          success: false,
          error: 'Akun mengaktifkan 2FA; sertakan kode Authenticator atau recovery code yang valid',
        });
      }
    }

    db.updateUser(req.auth.userId, {
      password_hash: await AuthService.hashPasswordAsync(newPassword),
    });
    db.revokeAllUserAuthSessions(req.auth.userId);
    const disconnectUser = req.app?.get?.('disconnectUserSockets');
    if (typeof disconnectUser === 'function') {
      disconnectUser(req.auth.userId);
    }
    const updatedUser = db.getUserById(req.auth.userId);
    const { token, jti, expiresInSeconds, expiresAt } = AuthService.signToken(updatedUser);
    db.createAuthSession({
      jti,
      user_id: updatedUser.id,
      ip_address: req.ip || null,
      user_agent: req.get('User-Agent') || null,
      expires_at: expiresAt,
    });
    setAuthCookie(req, res, token, expiresInSeconds);

    db.createAuditLog({
      actor: req.auth.actor,
      action: 'auth.change_password',
      target: req.auth.username,
      detail: 'Password diperbarui oleh pengguna',
      ip_address: req.ip || null,
    });

    return res.json({ success: true, message: 'Password berhasil diperbarui' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateProfile(req, res) {
  try {
    if (!req.auth || req.auth.type !== 'user') {
      return res.status(400).json({
        success: false,
        error: 'Perubahan profil hanya tersedia untuk akun pengguna login',
      });
    }
    const fullName = String(req.body?.full_name ?? req.body?.fullName ?? '').trim();
    if (fullName.length < 2 || fullName.length > 100) {
      return res.status(400).json({
        success: false,
        error: 'Nama lengkap wajib diisi (2-100 karakter)',
      });
    }
    const updated = db.updateUser(req.auth.userId, { full_name: fullName });
    db.createAuditLog({
      actor: req.auth.actor,
      action: 'auth.profile_update',
      target: req.auth.username,
      detail: `full_name=${fullName}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: updated, message: 'Nama profil diperbarui' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function verify2faLogin(req, res) {
  try {
    const tempToken = String(req.body?.tempToken || '').trim();
    const code = String(req.body?.code || req.body?.totpCode || req.body?.recoveryCode || '').trim();
    if (!tempToken || !code) {
      return res.status(400).json({ success: false, error: 'tempToken dan kode 2FA wajib diisi' });
    }
    const payload = AuthService.verifyTemp2faToken(tempToken);
    if (!payload || !payload.sub) {
      return res.status(401).json({ success: false, error: 'Sesi verifikasi 2FA telah kedaluwarsa, silakan login ulang' });
    }
    const userRow = db.getUserAuthById(payload.sub);
    if (!userRow || !userRow.is_active || Number(userRow.token_version || 1) !== Number(payload.tv || 1)) {
      return res.status(401).json({ success: false, error: 'Akun tidak aktif atau token tidak valid' });
    }
    if (!userRow.totp_enabled || !userRow.totp_secret_enc) {
      return res.status(400).json({ success: false, error: '2FA belum aktif pada akun ini' });
    }
    if (userRow.locked_until) {
      const lockedUntilMs = Date.parse(`${String(userRow.locked_until).replace(' ', 'T')}Z`);
      if (Number.isFinite(lockedUntilMs) && lockedUntilMs > Date.now()) {
        const retrySec = Math.max(1, Math.ceil((lockedUntilMs - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retrySec));
        return res.status(429).json({
          success: false,
          error: `Akun dikunci sementara karena terlalu banyak percobaan gagal. Coba lagi dalam ${retrySec} detik.`,
        });
      }
    }
    const rateKey = `${req.ip || 'local'}:2fa:${userRow.username.toLowerCase()}`;
    const check = await loginLimiter.checkAsync(rateKey);
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds));
      return res.status(429).json({
        success: false,
        error: `Terlalu banyak percobaan 2FA. Coba lagi dalam ${check.retryAfterSeconds} detik.`,
      });
    }
    const verified = verifyUserTotpOrRecovery(userRow, code, { enforceLoginReplay: true });
    if (!verified.ok) {
      await loginLimiter.recordFailureAsync(rateKey);
      db.recordFailedLogin(userRow.id, {
        maxAttempts: AuthService.MAX_LOGIN_FAILURES,
        lockMinutes: AuthService.ACCOUNT_LOCK_MINUTES,
      });
      db.createAuditLog({
        actor: `anonymous:${userRow.username}`,
        action: 'auth.login_failed',
        target: userRow.username,
        detail: 'Kode 2FA tidak valid saat verify-login',
        ip_address: req.ip || null,
      });
      return res.status(401).json({ success: false, error: 'Kode Authenticator atau recovery code salah' });
    }
    await loginLimiter.clearAsync(rateKey);
    db.touchUserLogin(userRow.id);
    db.createAuditLog({
      actor: `user:${userRow.username}`,
      action: 'auth.login_2fa',
      target: userRow.username,
      detail: verified.usedRecovery ? 'Login 2FA via recovery code' : 'Login 2FA via TOTP',
      ip_address: req.ip || null,
    });
    return await issueUserLoginSuccess(req, res, userRow);
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function setup2fa(req, res) {
  try {
    if (!req.auth || req.auth.type !== 'user') {
      return res.status(400).json({ success: false, error: '2FA hanya tersedia untuk akun pengguna login' });
    }
    const userRow = db.getUserAuthById(req.auth.userId);
    if (userRow?.totp_enabled && userRow?.totp_secret_enc) {
      const currentPwd = String(req.body?.currentPassword || '');
      const currentCode = String(req.body?.currentTotpCode || req.body?.totpCode || req.body?.code || '').trim();
      const pwdOk = currentPwd ? await AuthService.verifyPasswordAsync(currentPwd, userRow.password_hash) : false;
      const totpOk = currentCode
        ? verifyUserTotpOrRecovery(userRow, currentCode, { consumeRecovery: false }).ok
        : false;
      if (!pwdOk && !totpOk) {
        return res.status(401).json({
          success: false,
          error: '2FA sudah aktif. Masukkan password saat ini atau kode 2FA aktif untuk mengganti konfigurasi.',
        });
      }
    }
    const secret = cryptoStore.generateTotpSecret(20);
    const otpauthUri = cryptoStore.buildOtpAuthUri({
      secret,
      issuer: process.env.TOTP_ISSUER || 'WA-Multi-Gateway',
      accountName: req.auth.username || `user-${req.auth.userId}`,
    });
    const qrDataUrl = await QRCode.toDataURL(otpauthUri, { width: 220, margin: 1 });
    const setupToken = AuthService.sign2faSetupToken(req.auth.userId, secret);
    return res.json({
      success: true,
      data: {
        secret,
        otpauthUri,
        qrDataUrl,
        setupToken,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function enable2fa(req, res) {
  try {
    if (!req.auth || req.auth.type !== 'user') {
      return res.status(400).json({ success: false, error: '2FA hanya tersedia untuk akun pengguna login' });
    }
    const userRow = db.getUserAuthById(req.auth.userId);
    if (userRow?.totp_enabled && userRow?.totp_secret_enc) {
      const currentPwd = String(req.body?.currentPassword || '');
      const currentCode = String(req.body?.currentTotpCode || '').trim();
      const pwdOk = currentPwd ? await AuthService.verifyPasswordAsync(currentPwd, userRow.password_hash) : false;
      const totpOk = currentCode
        ? verifyUserTotpOrRecovery(userRow, currentCode, { consumeRecovery: false }).ok
        : false;
      if (!pwdOk && !totpOk) {
        return res.status(401).json({
          success: false,
          error: '2FA sudah aktif. Verifikasi dengan password saat ini atau currentTotpCode diperlukan.',
        });
      }
    }
    const setupToken = String(req.body?.setupToken || '').trim();
    const code = String(req.body?.code || req.body?.totpCode || '').trim();
    if (!setupToken || !code) {
      return res.status(400).json({ success: false, error: 'setupToken dan kode 6-digit wajib diisi' });
    }
    const payload = AuthService.verify2faSetupToken(setupToken);
    if (!payload || Number(payload.sub) !== Number(req.auth.userId) || !payload.secret) {
      return res.status(400).json({ success: false, error: 'Token setup 2FA tidak valid atau sudah kedaluwarsa' });
    }
    if (!cryptoStore.verifyTotpToken(payload.secret, code, { window: 1 })) {
      return res.status(400).json({ success: false, error: 'Kode TOTP 6-digit tidak cocok' });
    }
    const recoveryCodes = cryptoStore.generateRecoveryCodes(6);
    const recoveryHashes = recoveryCodes.map((c) => cryptoStore.hashRecoveryCode(c));
    const updatedUser = db.setUserTotpConfig(req.auth.userId, {
      enabled: true,
      secretEnc: cryptoStore.encryptSecret(payload.secret),
      recoveryCodesJson: JSON.stringify(recoveryHashes),
    });
    const revokedOtherCount = db.revokeAllUserAuthSessions(req.auth.userId, req.auth.jti || null);
    const disconnectOtherUserSockets = req.app?.get?.('disconnectOtherUserSockets');
    if (typeof disconnectOtherUserSockets === 'function') {
      disconnectOtherUserSockets(req.auth.userId, req.auth.jti || null);
    }
    db.createAuditLog({
      actor: req.auth.actor,
      action: 'auth.2fa_enable',
      target: req.auth.username,
      detail: `2FA diaktifkan; ${revokedOtherCount} sesi perangkat lain dicabut`,
      ip_address: req.ip || null,
    });
    return res.json({
      success: true,
      data: {
        user: updatedUser,
        recoveryCodes,
      },
      message: 'Autentikasi dua faktor (2FA) berhasil diaktifkan',
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function disable2fa(req, res) {
  try {
    if (!req.auth || req.auth.type !== 'user') {
      return res.status(400).json({ success: false, error: '2FA hanya tersedia untuk akun pengguna login' });
    }
    const password = String(req.body?.password || '');
    const code = String(req.body?.code || req.body?.totpCode || req.body?.recoveryCode || '').trim();
    if (!password || !code) {
      return res.status(400).json({ success: false, error: 'Password saat ini dan kode 2FA wajib diisi' });
    }
    const userRow = db.getUserAuthById(req.auth.userId);
    if (!userRow || !(await AuthService.verifyPasswordAsync(password, userRow.password_hash))) {
      return res.status(401).json({ success: false, error: 'Password saat ini salah' });
    }
    if (!userRow.totp_enabled) {
      return res.status(400).json({ success: false, error: '2FA tidak aktif pada akun ini' });
    }
    const verified = verifyUserTotpOrRecovery(userRow, code, { enforceLoginReplay: false });
    if (!verified.ok) {
      return res.status(401).json({ success: false, error: 'Kode 2FA / recovery code tidak valid' });
    }
    const updatedUser = db.setUserTotpConfig(req.auth.userId, {
      enabled: false,
      secretEnc: null,
      recoveryCodesJson: null,
    });
    const revokedOtherCount = db.revokeAllUserAuthSessions(req.auth.userId, req.auth.jti || null);
    const disconnectOtherUserSockets = req.app?.get?.('disconnectOtherUserSockets');
    if (typeof disconnectOtherUserSockets === 'function') {
      disconnectOtherUserSockets(req.auth.userId, req.auth.jti || null);
    }
    db.createAuditLog({
      actor: req.auth.actor,
      action: 'auth.2fa_disable',
      target: req.auth.username,
      detail: `2FA dinonaktifkan; ${revokedOtherCount} sesi perangkat lain dicabut`,
      ip_address: req.ip || null,
    });
    return res.json({
      success: true,
      data: { user: updatedUser },
      message: 'Autentikasi dua faktor (2FA) dinonaktifkan',
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  login,
  loginWithApiKey,
  register,
  logout,
  logoutAll,
  listAuthSessions,
  revokeAuthSessionById,
  listApiKeys,
  createApiKey,
  revokeApiKey,
  status,
  me,
  updateProfile,
  changePassword,
  verify2faLogin,
  setup2fa,
  enable2fa,
  disable2fa,
  loginLimiter,
  loginIpLimiter,
  registerLimiter,
  enforceLoginIpLimit,
  setAuthCookie,
};
