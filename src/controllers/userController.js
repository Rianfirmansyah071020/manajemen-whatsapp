const db = require('../config/db');
const AuthService = require('../services/AuthService');
const SessionManager = require('../services/SessionManager');
const RealtimeBus = require('../services/RealtimeBus');
const { sendServerError } = require('../utils/errorSanitizer');

const { USERNAME_PATTERN, RESERVED_USERNAMES, MAX_PASSWORD_LENGTH } = AuthService;

function disconnectUserSockets(req, userId) {
  const fn = req.app?.get?.('disconnectUserSockets');
  if (typeof fn === 'function') {
    fn(userId);
  }
}

function syncUserSocketRooms(userId) {
  const io = SessionManager.io;
  if (!io || typeof io.syncUserRooms !== 'function') return;
  io.syncUserRooms(userId, db.getUserSessionIds(userId));
}

function normalizeAssignments(rawAssignments) {
  if (!Array.isArray(rawAssignments)) return [];
  const unique = new Map();
  for (const item of rawAssignments) {
    const sid = String(item?.session_id || '').trim();
    if (!sid || !db.getSessionById(sid)) continue;
    unique.set(sid, {
      session_id: sid,
      permission: db.normalizeSessionPermission ? db.normalizeSessionPermission(item?.permission, 'operator') : (item?.permission === 'owner' ? 'owner' : 'operator'),
    });
  }
  return Array.from(unique.values());
}

async function listUsers(req, res) {
  try {
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined || req.query.q !== undefined || req.query.role !== undefined;
    const result = db.queryUsers({
      q: req.query.q ? String(req.query.q).trim() : '',
      role: req.query.role ? String(req.query.role).trim() : '',
      isActive: req.query.isActive,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : hasPagination ? 25 : 200,
    });
    return res.json({
      success: true,
      data: result.rows,
      pagination: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createUser(req, res) {
  try {
    const {
      username,
      full_name,
      password,
      role = 'user',
      can_create_sessions = true,
      max_sessions,
      is_active = true,
      session_assignments,
    } = req.body || {};

    const cleanUsername = String(username || '').trim();
    const cleanFullName = String(full_name || '').trim();
    const cleanPassword = String(password || '');
    if (role !== undefined && role !== 'admin' && role !== 'user') {
      return res.status(400).json({
        success: false,
        error: 'role harus bernilai admin atau user',
      });
    }
    const cleanRole = role === 'admin' ? 'admin' : 'user';

    if (
      !USERNAME_PATTERN.test(cleanUsername) ||
      RESERVED_USERNAMES.has(cleanUsername.toLowerCase())
    ) {
      return res.status(400).json({
        success: false,
        error: 'Username wajib 3-40 karakter (huruf, angka, titik, _, -) dan bukan nama terlarang',
      });
    }
    if (!cleanFullName || cleanFullName.length > 80) {
      return res.status(400).json({
        success: false,
        error: 'Nama lengkap wajib diisi (maksimal 80 karakter)',
      });
    }
    const pwdCheck = AuthService.validatePasswordStrength(cleanPassword, cleanUsername);
    if (!pwdCheck.ok) {
      return res.status(400).json({
        success: false,
        error: pwdCheck.error,
      });
    }
    if (db.getUserByUsername(cleanUsername)) {
      return res.status(409).json({
        success: false,
        error: `Username "${cleanUsername}" sudah digunakan`,
      });
    }

    const defaultQuota = Number(process.env.DEFAULT_USER_MAX_SESSIONS ?? 3);
    let parsedQuota = cleanRole === 'admin' ? 0 : defaultQuota;
    if (max_sessions !== undefined && max_sessions !== '' && max_sessions !== null) {
      const numQuota = Number(max_sessions);
      if (!Number.isFinite(numQuota) || numQuota < 0) {
        return res.status(400).json({
          success: false,
          error: 'max_sessions harus berupa angka >= 0',
        });
      }
      parsedQuota = cleanRole === 'admin' ? 0 : Math.floor(numQuota);
    }

    const parsedCanCreate = db.parseStrictBoolean(can_create_sessions, true);
    const parsedIsActive = db.parseStrictBoolean(is_active, true);
    const created = db.createUser({
      username: cleanUsername,
      full_name: cleanFullName,
      password_hash: await AuthService.hashPasswordAsync(cleanPassword),
      role: cleanRole,
      can_create_sessions: cleanRole === 'admin' ? true : parsedCanCreate,
      max_sessions: cleanRole === 'admin' ? 0 : parsedQuota,
      is_active: parsedIsActive,
    });

    if (Array.isArray(session_assignments)) {
      const valid = normalizeAssignments(session_assignments);
      db.setUserSessions(created.id, valid);
    }

    const fullUser = db.getUserWithSessionsById(created.id) || created;
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'user.create',
      target: cleanUsername,
      detail: `role=${cleanRole}, can_create=${Boolean(can_create_sessions)}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'created', userId: fullUser.id, username: cleanUsername, role: cleanRole },
      { scope: 'master' }
    );
    return res.status(201).json({ success: true, data: fullUser });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateUser(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, error: 'userId tidak valid' });
    }
    const existing = db.getUserById(userId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    const {
      full_name,
      password,
      role,
      can_create_sessions,
      max_sessions,
      is_active,
      session_assignments,
    } = req.body || {};

    if (role !== undefined && role !== 'admin' && role !== 'user') {
      return res.status(400).json({ success: false, error: 'role harus bernilai admin atau user' });
    }
    const nextRole = role === 'admin' ? 'admin' : role === 'user' ? 'user' : existing.role;
    const nextActive =
      is_active !== undefined ? db.parseStrictBoolean(is_active, existing.is_active) : existing.is_active;

    if (req.auth.userId && req.auth.userId === userId && !nextActive) {
      return res.status(400).json({
        success: false,
        error: 'Anda tidak dapat menonaktifkan akun Anda sendiri',
      });
    }

    const wasActiveAdmin = existing.role === 'admin' && existing.is_active;
    const staysActiveAdmin = nextRole === 'admin' && nextActive;
    if (wasActiveAdmin && !staysActiveAdmin && db.countActiveAdmins() <= 1) {
      return res.status(400).json({
        success: false,
        error: 'Minimal harus ada satu akun admin aktif di sistem',
      });
    }

    const patch = {};
    if (full_name !== undefined) {
      const cleanName = String(full_name).trim();
      if (!cleanName || cleanName.length > 80) {
        return res.status(400).json({ success: false, error: 'Nama lengkap wajib diisi (maksimal 80 karakter)' });
      }
      patch.full_name = cleanName;
    }
    let passwordChanged = false;
    if (password !== undefined && String(password) !== '') {
      const passStr = String(password);
      const pwdCheck = AuthService.validatePasswordStrength(passStr, existing.username);
      if (!pwdCheck.ok) {
        return res.status(400).json({
          success: false,
          error: pwdCheck.error,
        });
      }
      patch.password_hash = await AuthService.hashPasswordAsync(passStr);
      passwordChanged = true;
    }
    if (role !== undefined) patch.role = nextRole;
    if (can_create_sessions !== undefined) {
      patch.can_create_sessions =
        nextRole === 'admin' ? true : db.parseStrictBoolean(can_create_sessions, existing.can_create_sessions);
    }
    if (max_sessions !== undefined && max_sessions !== '' && max_sessions !== null) {
      const parsedQuota = Number(max_sessions);
      if (!Number.isFinite(parsedQuota) || parsedQuota < 0) {
        return res.status(400).json({ success: false, error: 'max_sessions harus berupa angka >= 0' });
      }
      patch.max_sessions = nextRole === 'admin' ? 0 : Math.floor(parsedQuota);
    }
    if (is_active !== undefined) patch.is_active = nextActive;

    db.updateUser(userId, patch);

    if (passwordChanged || !nextActive || nextRole !== existing.role) {
      db.bumpUserTokenVersion(userId);
      db.revokeAllUserAuthSessions(userId);
    }
    if (!nextActive || passwordChanged || nextRole !== existing.role) {
      disconnectUserSockets(req, userId);
    }

    if (Array.isArray(session_assignments)) {
      db.setUserSessions(userId, normalizeAssignments(session_assignments));
      syncUserSocketRooms(userId);
    }

    const updated = db.getUserWithSessionsById(userId) || db.getUserById(userId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'user.update',
      target: existing.username,
      detail: `role=${nextRole}, active=${nextActive}${passwordChanged ? ', passwordReset=true' : ''}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'updated', userId, username: existing.username, role: nextRole, is_active: Boolean(nextActive) },
      { scope: 'master' }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteUser(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, error: 'userId tidak valid' });
    }
    const existing = db.getUserById(userId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    if (req.auth.userId && req.auth.userId === userId) {
      return res.status(400).json({
        success: false,
        error: 'Anda tidak dapat menghapus akun Anda sendiri',
      });
    }

    if (existing.role === 'admin' && existing.is_active && db.countActiveAdmins() <= 1) {
      return res.status(400).json({
        success: false,
        error: 'Tidak dapat menghapus satu-satunya admin aktif',
      });
    }

    db.deleteUser(userId);
    disconnectUserSockets(req, userId);
    syncUserSocketRooms(userId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'user.delete',
      target: existing.username,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'deleted', userId, username: existing.username },
      { scope: 'master' }
    );
    return res.json({ success: true, message: `Pengguna "${existing.username}" dihapus` });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateUserSessions(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, error: 'userId tidak valid' });
    }
    if (!Array.isArray(req.body?.assignments)) {
      return res.status(400).json({ success: false, error: 'assignments wajib berupa array' });
    }
    const existing = db.getUserById(userId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    const assignments = normalizeAssignments(req.body?.assignments);
    db.setUserSessions(userId, assignments);
    syncUserSocketRooms(userId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'user.sessions_update',
      target: existing.username,
      detail: `${assignments.length} sesi ditetapkan`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'sessions_updated', userId, username: existing.username },
      { scope: 'master' }
    );

    const updated = db.getUserWithSessionsById(userId);
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function unlockUser(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, error: 'userId tidak valid' });
    }
    const existing = db.getUserById(userId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }
    const unlocked = db.unlockUserAccount(userId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'user.unlock',
      target: existing.username,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'unlocked', userId, username: existing.username },
      { scope: 'master' }
    );
    return res.json({ success: true, data: unlocked, message: `Kunci akun "${existing.username}" dibuka` });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getUser(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, error: 'userId tidak valid' });
    }
    const existing = db.getUserWithSessionsById(userId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }
    return res.json({ success: true, data: existing });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function resetUser2fa(req, res) {
  try {
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ success: false, error: 'userId tidak valid' });
    }
    const existing = db.getUserById(userId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }
    const updated = db.setUserTotpConfig(userId, {
      enabled: false,
      secretEnc: null,
      recoveryCodesJson: '[]',
    });
    db.revokeAllUserAuthSessions(userId);
    db.bumpUserTokenVersion(userId);
    disconnectUserSockets(req, userId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'user.reset_2fa',
      target: existing.username,
      detail: 'Admin menonaktifkan paksa 2FA pengguna',
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'reset_2fa', userId, username: existing.username },
      { scope: 'master' }
    );
    return res.json({ success: true, data: updated, message: `2FA pengguna "${existing.username}" direset` });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  listUsers,
  getUser,
  createUser,
  updateUser,
  deleteUser,
  updateUserSessions,
  unlockUser,
  resetUser2fa,
  syncUserSocketRooms,
};
