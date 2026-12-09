'use strict';

const core = require('./core');

const {
  getDb,
  isDbOpen,
  invalidateGatewaySummaryStatsCache,
  invalidateMessageTokenCache,
  parseStrictBoolean,
  normalizeSqliteDateStr,
  buildPaginationMeta,
  escapeLikePattern,
  parseJsonSafe,
  getWibTodayUtcBounds,
  canonicalPeerKey,
  hydrateMediaItems,
  ensureColumn,
  ensureDirectoryForFile,
  getGatewaySetting,
} = core;

function sanitizeUser(row) {
  if (!row) return null;
  const { password_hash, totp_secret_enc, totp_recovery_codes_json, ...safe } = row;
  return {
    ...safe,
    can_create_sessions: Boolean(safe.can_create_sessions),
    is_active: Boolean(safe.is_active),
    totp_enabled: Boolean(safe.totp_enabled),
  };
}


function createUser({
  username,
  full_name,
  password_hash,
  role = 'user',
  can_create_sessions = true,
  max_sessions = 3,
  is_active = true,
}) {
  const db = getDb();
  const info = db
    .prepare(
      `INSERT INTO users (username, full_name, password_hash, role, can_create_sessions, max_sessions, is_active)
       VALUES (@username, @full_name, @password_hash, @role, @can_create_sessions, @max_sessions, @is_active)`
    )
    .run({
      username,
      full_name,
      password_hash,
      role,
      can_create_sessions: can_create_sessions ? 1 : 0,
      max_sessions: Number.isFinite(Number(max_sessions)) ? Number(max_sessions) : 3,
      is_active: is_active ? 1 : 0,
    });
  return getUserById(info.lastInsertRowid);
}


function getUserById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
  return sanitizeUser(row);
}


function getUserAuthById(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)) || null;
}


function getUserByUsername(username) {
  if (!username) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(String(username).trim());
  return sanitizeUser(row);
}


function getUserAuthByUsername(username) {
  if (!username) return null;
  const db = getDb();
  return (
    db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(String(username).trim()) ||
    null
  );
}


function hydrateUsersWithSessions(db, rows) {
  if (!rows || rows.length === 0) return [];
  const userIds = rows.map((r) => r.id);
  const byUser = new Map();
  const chunkSize = 400;
  for (let i = 0; i < userIds.length; i += chunkSize) {
    const chunk = userIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const assignments = db
      .prepare(
        `SELECT us.user_id, us.session_id, us.permission, s.account_name, s.status
         FROM user_sessions us
         JOIN sessions s ON s.session_id = us.session_id
         WHERE us.user_id IN (${placeholders})
         ORDER BY us.created_at ASC`
      )
      .all(...chunk);
    for (const a of assignments) {
      if (!byUser.has(a.user_id)) byUser.set(a.user_id, []);
      byUser.get(a.user_id).push({
        session_id: a.session_id,
        permission: a.permission,
        account_name: a.account_name,
        status: a.status,
      });
    }
  }
  return rows.map((row) => {
    const safe = sanitizeUser(row);
    return {
      ...safe,
      sessions: byUser.get(safe.id) || [],
    };
  });
}


function getUserWithSessionsById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
  if (!row) return null;
  return hydrateUsersWithSessions(db, [row])[0] || sanitizeUser(row);
}


function bumpUserTokenVersion(id) {
  const db = getDb();
  const res = db
    .prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?')
    .run(Number(id));
  return res.changes > 0;
}


function getAllUsers() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM users ORDER BY role ASC, created_at ASC, id ASC').all();
  return hydrateUsersWithSessions(db, rows);
}


function queryUsers({ q = '', role = '', isActive, page = 1, limit = 25 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  if (q && String(q).trim()) {
    clauses.push("(username LIKE @q ESCAPE '\\' OR full_name LIKE @q ESCAPE '\\')");
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }
  if (role === 'admin' || role === 'user') {
    clauses.push('role = @role');
    params.role = role;
  }
  if (isActive !== undefined && isActive !== '' && isActive !== null) {
    const parsedBool = parseStrictBoolean(isActive, null);
    if (parsedBool !== null) {
      clauses.push('is_active = @is_active');
      params.is_active = parsedBool ? 1 : 0;
    }
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM users ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(`SELECT * FROM users ${whereSql} ORDER BY role ASC, created_at ASC, id ASC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pg.limit, offset: pg.offset });

  return {
    rows: hydrateUsersWithSessions(db, rows),
    total: pg.total,
    page: pg.page,
    limit: pg.limit,
    totalPages: pg.totalPages,
  };
}


function updateUser(id, fields = {}) {
  const db = getDb();
  const sets = [];
  const params = { id: Number(id) };

  if (fields.full_name !== undefined) {
    sets.push('full_name = @full_name');
    params.full_name = fields.full_name;
  }
  if (fields.role !== undefined) {
    sets.push('role = @role');
    params.role = fields.role;
  }
  if (fields.password_hash !== undefined) {
    sets.push('password_hash = @password_hash');
    sets.push('token_version = token_version + 1');
    params.password_hash = fields.password_hash;
  }
  if (fields.can_create_sessions !== undefined) {
    sets.push('can_create_sessions = @can_create_sessions');
    params.can_create_sessions = fields.can_create_sessions ? 1 : 0;
  }
  if (fields.max_sessions !== undefined) {
    sets.push('max_sessions = @max_sessions');
    params.max_sessions = Number(fields.max_sessions);
  }
  if (fields.is_active !== undefined) {
    sets.push('is_active = @is_active');
    if (!fields.is_active) {
      sets.push('token_version = token_version + 1');
    }
    params.is_active = fields.is_active ? 1 : 0;
  }
  if (fields.failed_login_count !== undefined) {
    sets.push('failed_login_count = @failed_login_count');
    params.failed_login_count = Math.max(0, Math.floor(Number(fields.failed_login_count) || 0));
  }
  if (fields.locked_until !== undefined) {
    sets.push('locked_until = @locked_until');
    params.locked_until = fields.locked_until ? String(fields.locked_until) : null;
  }

  if (sets.length > 0) {
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }
  return getUserById(id);
}


function deleteUser(id) {
  const db = getDb();
  const uid = Number(id);
  const tx = db.transaction(() => {
    const res = db.prepare('DELETE FROM users WHERE id = ?').run(uid);
    if (res.changes > 0) {
      db.prepare('DELETE FROM inbox_read_state WHERE actor_key = ?').run(`user:${uid}`);
    }
    return res.changes > 0;
  });
  return tx();
}


function countUsers() {
  const db = getDb();
  return db.prepare('SELECT COUNT(*) AS cnt FROM users').get().cnt;
}


function countActiveAdmins() {
  const db = getDb();
  return db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = 1").get().cnt;
}


function touchUserLogin(id) {
  const db = getDb();
  db.prepare(
    "UPDATE users SET last_login_at = datetime('now'), failed_login_count = 0, locked_until = NULL WHERE id = ?"
  ).run(Number(id));
}


function recordFailedLogin(userId, { maxAttempts = 5, lockMinutes = 15 } = {}) {
  const db = getDb();
  const row = db
    .prepare('SELECT id, failed_login_count, locked_until FROM users WHERE id = ?')
    .get(Number(userId));
  if (!row) return null;
  let baseCount = Number(row.failed_login_count || 0);
  if (row.locked_until) {
    const prevLockMs = Date.parse(`${String(row.locked_until).replace(' ', 'T')}Z`);
    if (Number.isFinite(prevLockMs) && prevLockMs <= Date.now()) {
      baseCount = 0;
    }
  }
  const nextCount = baseCount + 1;
  let lockedUntil = null;
  if (nextCount >= Math.max(3, Number(maxAttempts) || 5)) {
    lockedUntil = new Date(Date.now() + Math.max(1, Number(lockMinutes) || 15) * 60_000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ');
  }
  db.prepare('UPDATE users SET failed_login_count = ?, locked_until = ? WHERE id = ?').run(
    nextCount,
    lockedUntil,
    Number(userId)
  );
  return { failed_login_count: nextCount, locked_until: lockedUntil };
}


function unlockUserAccount(userId) {
  const db = getDb();
  db.prepare(
    "UPDATE users SET failed_login_count = 0, locked_until = NULL, updated_at = datetime('now') WHERE id = ?"
  ).run(Number(userId));
  return getUserById(userId);
}


function createAuthSession({ jti, user_id, ip_address = null, user_agent = null, expires_at }) {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO auth_sessions (jti, user_id, ip_address, user_agent, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`
  ).run(
    String(jti),
    Number(user_id),
    ip_address ? String(ip_address).slice(0, 64) : null,
    user_agent ? String(user_agent).slice(0, 240) : null,
    normalizeSqliteDateStr(expires_at)
  );
}


function getAuthSessionStatus(jti) {
  if (!jti || !isDbOpen()) return { exists: false, active: false, reason: 'invalid' };
  const db = getDb();
  const row = db.prepare('SELECT jti, revoked_at, expires_at FROM auth_sessions WHERE jti = ?').get(String(jti));
  if (!row) {
    return { exists: false, active: false, reason: 'missing' };
  }
  if (row.revoked_at) return { exists: true, active: false, reason: 'revoked' };
  const expMs = Date.parse(String(row.expires_at).replace(' ', 'T') + 'Z');
  if (Number.isFinite(expMs) && expMs <= Date.now()) {
    return { exists: true, active: false, reason: 'expired' };
  }
  return { exists: true, active: true };
}


function touchAuthSession(jti) {
  if (!jti || !isDbOpen()) return;
  try {
    core.state.dbInstance
      .prepare("UPDATE auth_sessions SET last_seen_at = datetime('now') WHERE jti = ? AND revoked_at IS NULL")
      .run(String(jti));
  } catch {
    // non-fatal
  }
}


function listUserAuthSessions(userId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT jti, user_id, ip_address, user_agent, created_at, last_seen_at, expires_at, revoked_at
       FROM auth_sessions
       WHERE user_id = ? AND revoked_at IS NULL AND expires_at > datetime('now')
       ORDER BY last_seen_at DESC`
    )
    .all(Number(userId));
}


function revokeAuthSession(jti, userId = null) {
  const db = getDb();
  const res =
    userId !== null && userId !== undefined
      ? db
          .prepare("UPDATE auth_sessions SET revoked_at = datetime('now') WHERE jti = ? AND user_id = ? AND revoked_at IS NULL")
          .run(String(jti), Number(userId))
      : db
          .prepare("UPDATE auth_sessions SET revoked_at = datetime('now') WHERE jti = ? AND revoked_at IS NULL")
          .run(String(jti));
  return res.changes > 0;
}


function revokeAllUserAuthSessions(userId, exceptJti = null) {
  const db = getDb();
  const res = exceptJti
    ? db
        .prepare("UPDATE auth_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND jti != ? AND revoked_at IS NULL")
        .run(Number(userId), String(exceptJti))
    : db
        .prepare("UPDATE auth_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL")
        .run(Number(userId));
  return res.changes;
}


function createApiKeyRecord({
  name,
  key_prefix,
  key_hash,
  session_id = null,
  user_id = null,
  scopes = ['*'],
  allowed_ips = null,
  expires_at = null,
}) {
  const db = getDb();
  const info = db
    .prepare(
      `INSERT INTO api_keys (name, key_prefix, key_hash, session_id, user_id, scopes_json, allowed_ips, expires_at)
       VALUES (@name, @key_prefix, @key_hash, @session_id, @user_id, @scopes_json, @allowed_ips, @expires_at)`
    )
    .run({
      name: String(name || 'API Key').trim().slice(0, 80),
      key_prefix: String(key_prefix || '').slice(0, 16),
      key_hash: String(key_hash),
      session_id: session_id || null,
      user_id: user_id ? Number(user_id) : null,
      scopes_json: JSON.stringify(Array.isArray(scopes) && scopes.length > 0 ? scopes : ['*']),
      allowed_ips: allowed_ips ? String(allowed_ips).trim() : null,
      expires_at: expires_at ? normalizeSqliteDateStr(expires_at) : null,
    });
  return db.prepare('SELECT id, name, key_prefix, session_id, user_id, scopes_json, allowed_ips, expires_at, last_used_at, is_active, created_at FROM api_keys WHERE id = ?').get(info.lastInsertRowid);
}


function getActiveApiKeyById(id) {
  if (!id || !isDbOpen()) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ? AND is_active = 1').get(Number(id));
  if (!row) return null;
  return {
    ...row,
    scopes: parseJsonSafe(row.scopes_json || '["*"]', ['*']),
    is_active: Boolean(row.is_active),
  };
}


function getActiveApiKeyByHash(keyHash) {
  if (!keyHash || !isDbOpen()) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND is_active = 1').get(String(keyHash));
  if (!row) return null;
  return {
    ...row,
    scopes: parseJsonSafe(row.scopes_json || '["*"]', ['*']),
    is_active: Boolean(row.is_active),
  };
}


function touchApiKeyLastUsed(id) {
  if (!id || !isDbOpen()) return;
  try {
    core.state.dbInstance.prepare("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").run(Number(id));
  } catch {
    // ignore
  }
}


function listApiKeysForActor({ userId = null, isAdmin = false } = {}) {
  const db = getDb();
  const rows = isAdmin
    ? db
        .prepare(
          `SELECT id, name, key_prefix, session_id, user_id, scopes_json, allowed_ips, expires_at, last_used_at, is_active, created_at
           FROM api_keys ORDER BY id DESC`
        )
        .all()
    : db
        .prepare(
          `SELECT id, name, key_prefix, session_id, user_id, scopes_json, allowed_ips, expires_at, last_used_at, is_active, created_at
           FROM api_keys WHERE user_id = ? ORDER BY id DESC`
        )
        .all(Number(userId));
  return rows.map((r) => ({
    ...r,
    scopes: parseJsonSafe(r.scopes_json || '["*"]', ['*']),
    is_active: Boolean(r.is_active),
  }));
}


function revokeApiKeyRecord(id, { userId = null, isAdmin = false } = {}) {
  const db = getDb();
  const res = isAdmin
    ? db.prepare('UPDATE api_keys SET is_active = 0 WHERE id = ?').run(Number(id))
    : db.prepare('UPDATE api_keys SET is_active = 0 WHERE id = ? AND user_id = ?').run(Number(id), Number(userId));
  return res.changes > 0;
}


const VALID_SESSION_PERMISSIONS = new Set(['owner', 'operator', 'agent', 'viewer']);

function normalizeSessionPermission(rawPerm, fallback = 'operator') {
  const clean = String(rawPerm || '').trim().toLowerCase();
  if (VALID_SESSION_PERMISSIONS.has(clean)) return clean;
  return fallback;
}

function assignUserToSession({ user_id, session_id, permission = 'operator' }) {
  const db = getDb();
  db.prepare(
    `INSERT INTO user_sessions (user_id, session_id, permission)
     VALUES (@user_id, @session_id, @permission)
     ON CONFLICT(user_id, session_id) DO UPDATE SET permission = excluded.permission`
  ).run({
    user_id: Number(user_id),
    session_id,
    permission: normalizeSessionPermission(permission, 'operator'),
  });
}


function removeUserFromSession(userId, sessionId) {
  const db = getDb();
  const res = db
    .prepare('DELETE FROM user_sessions WHERE user_id = ? AND session_id = ?')
    .run(Number(userId), sessionId);
  return res.changes > 0;
}


function setUserSessions(userId, assignments = []) {
  const db = getDb();
  const tx = db.transaction((uid, list) => {
    db.prepare('DELETE FROM user_sessions WHERE user_id = ?').run(uid);
    const stmt = db.prepare(
      `INSERT INTO user_sessions (user_id, session_id, permission)
       VALUES (?, ?, ?)`
    );
    for (const item of list) {
      stmt.run(uid, item.session_id, normalizeSessionPermission(item.permission, 'operator'));
    }
  });
  tx(Number(userId), assignments);
}


function getUserSessionPermission(userId, sessionId) {
  const db = getDb();
  const row = db
    .prepare('SELECT permission FROM user_sessions WHERE user_id = ? AND session_id = ?')
    .get(Number(userId), sessionId);
  return row ? row.permission : null;
}


function getUserSessionIds(userId) {
  const db = getDb();
  return db
    .prepare('SELECT session_id FROM user_sessions WHERE user_id = ? ORDER BY created_at ASC')
    .all(Number(userId))
    .map((r) => r.session_id);
}


function getSessionsForUser(userId, filters = {}) {
  const db = getDb();
  const clauses = ['us.user_id = @user_id'];
  const params = { user_id: Number(userId) };

  if (filters.category) {
    clauses.push('s.category = @category');
    params.category = filters.category;
  }
  if (filters.status) {
    clauses.push('s.status = @status');
    params.status = filters.status;
  }

  const { hydrateSessionRow } = require('./sessions');
  return db
    .prepare(
      `SELECT s.*, us.permission AS my_permission
       FROM sessions s
       JOIN user_sessions us ON us.session_id = s.session_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY s.created_at DESC, s.rowid DESC`
    )
    .all(params)
    .map(hydrateSessionRow);
}


function getSessionUsers(sessionId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT u.id AS user_id, u.username, u.full_name, u.role, u.is_active, us.permission
       FROM user_sessions us
       JOIN users u ON u.id = us.user_id
       WHERE us.session_id = ?
       ORDER BY us.permission DESC, u.username ASC`
    )
    .all(sessionId);
}


function getSessionUsersMap(sessionIds = []) {
  const db = getDb();
  const map = new Map();
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return map;
  const chunkSize = 400;
  for (let i = 0; i < sessionIds.length; i += chunkSize) {
    const chunk = sessionIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT us.session_id, u.id AS user_id, u.username, u.full_name, u.role, u.is_active, us.permission
         FROM user_sessions us
         JOIN users u ON u.id = us.user_id
         WHERE us.session_id IN (${placeholders})
         ORDER BY us.permission DESC, u.username ASC`
      )
      .all(...chunk);
    for (const r of rows) {
      if (!map.has(r.session_id)) map.set(r.session_id, []);
      map.get(r.session_id).push({
        user_id: r.user_id,
        username: r.username,
        full_name: r.full_name,
        role: r.role,
        is_active: r.is_active,
        permission: r.permission,
      });
    }
  }
  return map;
}


function setUserTotpConfig(userId, { enabled, secretEnc, recoveryCodesJson } = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')", 'totp_last_step = NULL'];
  const params = { id: Number(userId) };
  if (enabled !== undefined) {
    sets.push('totp_enabled = @totp_enabled');
    params.totp_enabled = enabled ? 1 : 0;
  }
  if (secretEnc !== undefined) {
    sets.push('totp_secret_enc = @totp_secret_enc');
    params.totp_secret_enc = secretEnc || null;
  }
  if (recoveryCodesJson !== undefined) {
    sets.push('totp_recovery_codes_json = @totp_recovery_codes_json');
    params.totp_recovery_codes_json =
      recoveryCodesJson === null
        ? null
        : typeof recoveryCodesJson === 'string'
          ? recoveryCodesJson
          : JSON.stringify(recoveryCodesJson);
  }
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getUserById(userId);
}


function hasUserRecoveryCode(userId, codeHash) {
  if (!userId || !codeHash) return false;
  const db = getDb();
  const row = db
    .prepare('SELECT totp_recovery_codes_json FROM users WHERE id = ?')
    .get(Number(userId));
  if (!row || !row.totp_recovery_codes_json) return false;
  const list = parseJsonSafe(row.totp_recovery_codes_json, []);
  return Array.isArray(list) && list.includes(codeHash);
}


function consumeUserTotpStep(userId, step) {
  const numericStep = Number(step);
  if (!userId || !Number.isInteger(numericStep)) return false;
  const db = getDb();
  const res = db
    .prepare(
      `UPDATE users
       SET totp_last_step = ?, updated_at = datetime('now')
       WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)`
    )
    .run(numericStep, Number(userId), numericStep);
  return res.changes > 0;
}


function consumeUserRecoveryCode(userId, codeHash) {
  if (!userId || !codeHash) return false;
  const db = getDb();
  const tx = db.transaction(() => {
    const row = db
      .prepare('SELECT totp_recovery_codes_json FROM users WHERE id = ?')
      .get(Number(userId));
    if (!row || !row.totp_recovery_codes_json) return false;
    const list = parseJsonSafe(row.totp_recovery_codes_json, []);
    if (!Array.isArray(list)) return false;
    const idx = list.indexOf(codeHash);
    if (idx === -1) return false;
    const next = list.slice(0, idx).concat(list.slice(idx + 1));
    db.prepare(
      "UPDATE users SET totp_recovery_codes_json = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(JSON.stringify(next), Number(userId));
    return true;
  });
  return tx();
}


function countOwnedSessions(userId) {
  const db = getDb();
  return db
    .prepare("SELECT COUNT(*) AS cnt FROM user_sessions WHERE user_id = ? AND permission = 'owner'")
    .get(Number(userId)).cnt;
}


function getAssignableUsersForSession(sessionId) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT u.id, u.username, u.full_name, u.role, COALESCE(us.permission, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'operator' END) AS permission
       FROM users u
       LEFT JOIN user_sessions us ON us.user_id = u.id AND us.session_id = ?
       LEFT JOIN sessions s ON s.session_id = ?
       WHERE u.is_active = 1
         AND (u.role = 'admin' OR us.user_id IS NOT NULL OR s.created_by_user_id = u.id)
       GROUP BY u.id
       ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END ASC, u.full_name ASC, u.username ASC`
    )
    .all(sessionId, sessionId);
  return rows.map((r) => ({
    id: Number(r.id),
    username: r.username,
    full_name: r.full_name || r.username,
    role: r.role,
    permission: r.permission,
  }));
}


module.exports = {
  createUser,
  getUserById,
  getUserAuthById,
  getUserByUsername,
  getUserAuthByUsername,
  getUserWithSessionsById,
  bumpUserTokenVersion,
  getAllUsers,
  queryUsers,
  updateUser,
  deleteUser,
  countUsers,
  countActiveAdmins,
  touchUserLogin,
  recordFailedLogin,
  unlockUserAccount,
  createAuthSession,
  getAuthSessionStatus,
  touchAuthSession,
  listUserAuthSessions,
  revokeAuthSession,
  revokeAllUserAuthSessions,
  createApiKeyRecord,
  getActiveApiKeyById,
  getActiveApiKeyByHash,
  touchApiKeyLastUsed,
  listApiKeysForActor,
  revokeApiKeyRecord,
  VALID_SESSION_PERMISSIONS,
  normalizeSessionPermission,
  assignUserToSession,
  removeUserFromSession,
  setUserSessions,
  getUserSessionPermission,
  getUserSessionIds,
  getSessionsForUser,
  getSessionUsers,
  getSessionUsersMap,
  countOwnedSessions,
  getAssignableUsersForSession,
  setUserTotpConfig,
  hasUserRecoveryCode,
  consumeUserTotpStep,
  consumeUserRecoveryCode,
};
