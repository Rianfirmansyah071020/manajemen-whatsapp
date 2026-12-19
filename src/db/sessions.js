'use strict';

const core = require('./core');
const { encryptSecret, decryptSecret, hmacSha256Hex } = require('../utils/cryptoStore');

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

function serializeWebhookEvents(events) {
  if (events === undefined || events === null || events === '') return null;
  if (Array.isArray(events)) {
    const clean = Array.from(new Set(events.map((e) => String(e || '').trim()).filter(Boolean)));
    return clean.length > 0 ? JSON.stringify(clean) : null;
  }
  if (typeof events === 'string') {
    const trimmed = events.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      const parsed = parseJsonSafe(trimmed, null);
      if (Array.isArray(parsed)) {
        const clean = Array.from(new Set(parsed.map((e) => String(e || '').trim()).filter(Boolean)));
        return clean.length > 0 ? JSON.stringify(clean) : null;
      }
    }
    const parts = Array.from(
      new Set(
        trimmed
          .split(',')
          .map((e) => e.trim())
          .filter(Boolean)
      )
    );
    return parts.length > 0 ? JSON.stringify(parts) : null;
  }
  return null;
}


function getWibTodayDateStr(now = new Date()) {
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  return wib.toISOString().slice(0, 10);
}


function normalizeWarmupStartDate(raw, fallbackToday = true) {
  const str = String(raw || '').trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  return fallbackToday ? getWibTodayDateStr() : null;
}


function computeSessionWarmupLimit(sessionRow, now = new Date()) {
  if (!sessionRow || !sessionRow.warmup_enabled) return 0;
  const startStr = normalizeWarmupStartDate(sessionRow.warmup_start_date, true);
  const startMs = Date.parse(`${startStr}T00:00:00.000+07:00`);
  const todayMs = Date.parse(`${getWibTodayDateStr(now)}T00:00:00.000+07:00`);
  const daysElapsed =
    Number.isFinite(startMs) && Number.isFinite(todayMs)
      ? Math.max(0, Math.floor((todayMs - startMs) / 86400_000))
      : 0;
  const initial = Math.max(1, Math.floor(Number(sessionRow.warmup_initial_limit ?? 20) || 20));
  const inc = Math.max(0, Math.floor(Number(sessionRow.warmup_daily_increment ?? 20) || 0));
  const maxCap = Math.max(0, Math.floor(Number(sessionRow.warmup_max_limit ?? 500) || 0));
  const rawLimit = initial + daysElapsed * inc;
  return maxCap > 0 ? Math.min(maxCap, rawLimit) : rawLimit;
}


function safeDecryptField(value) {
  if (!value) return value;
  try {
    return decryptSecret(value);
  } catch {
    return null;
  }
}


function hydrateSessionRow(row) {
  if (!row) return null;
  const parsedEvents = row.webhook_events ? parseJsonSafe(row.webhook_events, null) : null;
  const plainApiKey = safeDecryptField(row.api_key);
  const plainWebhookSecret = safeDecryptField(row.webhook_secret);
  const decryptedDriverJson = row.driver_config_enc ? safeDecryptField(row.driver_config_enc) : null;
  const driverDecryptFailed = Boolean(row.driver_config_enc && decryptedDriverJson === null);
  const plainDriverConfig = decryptedDriverJson ? parseJsonSafe(decryptedDriverJson, {}) : {};
  const { driver_config_enc: _enc, ...rowWithoutEnc } = row;
  const hydrated = {
    ...rowWithoutEnc,
    api_key: plainApiKey,
    webhook_secret: plainWebhookSecret,
    driver_type: row.driver_type || 'wwebjs',
    driver_config: plainDriverConfig && typeof plainDriverConfig === 'object' ? plainDriverConfig : {},
    driver_config_configured: Boolean(row.driver_config_enc),
    ...(driverDecryptFailed ? { driver_config_decrypt_failed: true } : {}),
    idle_hibernate_minutes: Math.max(0, Number(row.idle_hibernate_minutes || 0)),
    last_activity_at: row.last_activity_at || row.last_active || null,
    daily_limit: Number(row.daily_limit || 0),
    hourly_limit: Number(row.hourly_limit || 0),
    warmup_enabled: Boolean(row.warmup_enabled),
    warmup_start_date: row.warmup_start_date || null,
    warmup_initial_limit: Number(row.warmup_initial_limit ?? 20),
    warmup_daily_increment: Number(row.warmup_daily_increment ?? 20),
    warmup_max_limit: Number(row.warmup_max_limit ?? 500),
    queue_manual_paused: Boolean(row.queue_manual_paused),
    auto_reject_calls: Boolean(row.auto_reject_calls),
    call_reject_message: row.call_reject_message || null,
    is_hibernated: Boolean(row.is_hibernated),
    webhook_events_list: Array.isArray(parsedEvents) ? parsedEvents : null,
    quiet_hours_respect_override:
      row.quiet_hours_respect_override === null || row.quiet_hours_respect_override === undefined
        ? null
        : Boolean(row.quiet_hours_respect_override),
  };
  hydrated.warmup_current_limit = hydrated.warmup_enabled ? computeSessionWarmupLimit(hydrated) : 0;
  hydrated.effective_daily_limit = isDbOpen() ? getSessionEffectiveDailyLimit(hydrated) : hydrated.warmup_current_limit || hydrated.daily_limit;
  return hydrated;
}


function setSessionManualPaused(sessionId, paused) {
  if (!sessionId || !isDbOpen()) return;
  core.state.dbInstance
    .prepare("UPDATE sessions SET queue_manual_paused = ?, updated_at = datetime('now') WHERE session_id = ?")
    .run(paused ? 1 : 0, String(sessionId));
}


function createSession({
  session_id,
  account_name,
  category = 'general',
  phone_number = null,
  status = 'disconnected',
  api_key,
  webhook_url = null,
  webhook_secret = null,
  webhook_events = null,
  daily_limit = 0,
  hourly_limit = 0,
  queue_min_delay_ms = null,
  queue_max_delay_ms = null,
  quiet_hours_respect_override = null,
  auto_reject_calls = false,
  call_reject_message = null,
  warmup_enabled = false,
  warmup_start_date = null,
  warmup_initial_limit = 20,
  warmup_daily_increment = 20,
  warmup_max_limit = 500,
  driver_type = 'wwebjs',
  driver_config = null,
  idle_hibernate_minutes = 0,
  created_by_user_id = null,
}) {
  const db = getDb();
  const safeLimit = Math.max(0, Math.floor(Number(daily_limit || 0) || 0));
  const safeHourlyLimit = Math.max(0, Math.floor(Number(hourly_limit || 0) || 0));
  const minDelay =
    queue_min_delay_ms !== null && queue_min_delay_ms !== undefined && queue_min_delay_ms !== ''
      ? Math.max(500, Math.floor(Number(queue_min_delay_ms) || 500))
      : null;
  const maxDelay =
    queue_max_delay_ms !== null && queue_max_delay_ms !== undefined && queue_max_delay_ms !== ''
      ? Math.max(minDelay || 500, Math.floor(Number(queue_max_delay_ms) || 500))
      : null;
  const qhOverride =
    quiet_hours_respect_override === null || quiet_hours_respect_override === undefined || quiet_hours_respect_override === ''
      ? null
      : parseStrictBoolean(quiet_hours_respect_override, true)
        ? 1
        : 0;
  const autoRejectInt = parseStrictBoolean(auto_reject_calls, false) === true ? 1 : 0;
  const cleanRejectMsg =
    call_reject_message && String(call_reject_message).trim() ? String(call_reject_message).trim() : null;
  const warmupInt = parseStrictBoolean(warmup_enabled, false) === true ? 1 : 0;
  const warmupDate = warmupInt
    ? normalizeWarmupStartDate(warmup_start_date, true)
    : normalizeWarmupStartDate(warmup_start_date, false);
  const warmupInit = Math.max(1, Math.floor(Number(warmup_initial_limit ?? 20) || 20));
  const warmupInc = Math.max(0, Math.floor(Number(warmup_daily_increment ?? 20) || 0));
  const warmupMax = Math.max(0, Math.floor(Number(warmup_max_limit ?? 500) || 0));
  const cleanApiKey = api_key ? String(api_key).trim() : '';
  const cleanWebhookSecret = webhook_secret ? String(webhook_secret).trim() : null;
  const cleanDriverType = driver_type === 'cloud_api' ? 'cloud_api' : 'wwebjs';
  const cleanDriverConfigEnc =
    driver_config && typeof driver_config === 'object' && Object.keys(driver_config).length > 0
      ? encryptSecret(JSON.stringify(driver_config))
      : null;
  const safeIdleMinutes = Math.max(0, Math.floor(Number(idle_hibernate_minutes || 0) || 0));
  const stmt = db.prepare(`
    INSERT INTO sessions (
      session_id, account_name, category, phone_number, status, api_key, api_key_hash,
      webhook_url, webhook_secret, webhook_events, daily_limit, hourly_limit,
      queue_min_delay_ms, queue_max_delay_ms, quiet_hours_respect_override,
      auto_reject_calls, call_reject_message,
      warmup_enabled, warmup_start_date, warmup_initial_limit, warmup_daily_increment, warmup_max_limit,
      driver_type, driver_config_enc, idle_hibernate_minutes, last_activity_at,
      created_by_user_id
    )
    VALUES (
      @session_id, @account_name, @category, @phone_number, @status, @api_key, @api_key_hash,
      @webhook_url, @webhook_secret, @webhook_events, @daily_limit, @hourly_limit,
      @queue_min_delay_ms, @queue_max_delay_ms, @quiet_hours_respect_override,
      @auto_reject_calls, @call_reject_message,
      @warmup_enabled, @warmup_start_date, @warmup_initial_limit, @warmup_daily_increment, @warmup_max_limit,
      @driver_type, @driver_config_enc, @idle_hibernate_minutes, datetime('now'),
      @created_by_user_id
    )
  `);
  stmt.run({
    session_id,
    account_name,
    category: category || 'general',
    phone_number,
    status,
    api_key: encryptSecret(cleanApiKey),
    api_key_hash: hmacSha256Hex(cleanApiKey),
    webhook_url: webhook_url || null,
    webhook_secret: cleanWebhookSecret ? encryptSecret(cleanWebhookSecret) : null,
    webhook_events: serializeWebhookEvents(webhook_events),
    daily_limit: safeLimit,
    hourly_limit: safeHourlyLimit,
    queue_min_delay_ms: minDelay,
    queue_max_delay_ms: maxDelay,
    quiet_hours_respect_override: qhOverride,
    auto_reject_calls: autoRejectInt,
    call_reject_message: cleanRejectMsg,
    warmup_enabled: warmupInt,
    warmup_start_date: warmupDate,
    warmup_initial_limit: warmupInit,
    warmup_daily_increment: warmupInc,
    warmup_max_limit: warmupMax,
    driver_type: cleanDriverType,
    driver_config_enc: cleanDriverConfigEnc,
    idle_hibernate_minutes: safeIdleMinutes,
    created_by_user_id: created_by_user_id || null,
  });
  invalidateGatewaySummaryStatsCache();
  return getSessionById(session_id);
}


function getSessionById(sessionId) {
  const db = getDb();
  return hydrateSessionRow(db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) || null);
}


function getSessionByApiKey(apiKey) {
  if (!apiKey) return null;
  const cleanKey = String(apiKey).trim();
  const db = getDb();
  const keyHash = hmacSha256Hex(cleanKey);
  const byHash = keyHash
    ? db.prepare('SELECT * FROM sessions WHERE api_key_hash = ?').get(keyHash)
    : null;
  if (byHash) return hydrateSessionRow(byHash);
  return hydrateSessionRow(db.prepare('SELECT * FROM sessions WHERE api_key = ?').get(cleanKey) || null);
}


function getAllSessions(filters = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  if (filters.session_id) {
    clauses.push('session_id = @session_id');
    params.session_id = filters.session_id;
  }
  if (filters.category) {
    clauses.push('category = @category');
    params.category = filters.category;
  }
  if (filters.status) {
    clauses.push('status = @status');
    params.status = filters.status;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM sessions ${whereSql} ORDER BY created_at DESC, rowid DESC`)
    .all(params)
    .map(hydrateSessionRow);
}


function querySessions({ session_ids = null, userId = null, isAdmin = true, category = '', status = '', q = '', page = 1, limit = 25, maxLimit = 200 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};
  let joinSql = '';

  if (!isAdmin) {
    if (userId) {
      joinSql = 'JOIN user_sessions us ON us.session_id = s.session_id';
      clauses.push('us.user_id = @uid');
      params.uid = Number(userId);
    } else if (Array.isArray(session_ids)) {
      if (session_ids.length === 0) {
        return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1 };
      }
      const ph = session_ids.map((_, i) => `@sid_${i}`);
      session_ids.forEach((sid, i) => {
        params[`sid_${i}`] = sid;
      });
      clauses.push(`s.session_id IN (${ph.join(', ')})`);
    }
  }
  if (category && String(category).trim()) {
    clauses.push('s.category = @category');
    params.category = String(category).trim();
  }
  if (status && String(status).trim()) {
    clauses.push('s.status = @status');
    params.status = String(status).trim();
  }
  if (q && String(q).trim()) {
    clauses.push(
      "(s.session_id LIKE @q ESCAPE '\\' OR s.account_name LIKE @q ESCAPE '\\' OR COALESCE(s.phone_number, '') LIKE @q ESCAPE '\\' OR s.category LIKE @q ESCAPE '\\')"
    );
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions s ${joinSql} ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, maxLimit);
  const selectCol = userId && !isAdmin ? 's.*, us.permission AS my_permission' : 's.*';
  const rows = db
    .prepare(
      `SELECT ${selectCol}
       FROM sessions s
       ${joinSql}
       ${whereSql}
       ORDER BY s.created_at DESC, s.rowid DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(hydrateSessionRow);

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function getTodayOutboundCountsMap(sessionIds = []) {
  if (!Array.isArray(sessionIds) || sessionIds.length === 0 || !isDbOpen()) return new Map();
  const db = getDb();
  const { startUtc, endUtc } = getWibTodayUtcBounds();
  const map = new Map();
  const chunkSize = 400;
  for (let i = 0; i < sessionIds.length; i += chunkSize) {
    const chunk = sessionIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM message_logs
         WHERE session_id IN (${placeholders})
           AND direction = 'outbound'
           AND COALESCE(LOWER(triggered_by), '') NOT IN ('history_sync', 'phone_sync')
           AND COALESCE(LOWER(source_channel), '') NOT IN ('history_sync', 'phone_sync')
           AND status != 'failed'
           AND created_at >= ?
           AND created_at < ?
         GROUP BY session_id`
      )
      .all(...chunk, startUtc, endUtc);
    for (const r of rows) {
      map.set(r.session_id, Number(r.cnt || 0));
    }
  }
  try {
    const { safeAddDeletedQuotaBySessionMap } = require('./messages');
    safeAddDeletedQuotaBySessionMap(db, map, startUtc, { endUtc, sessionIds });
  } catch {
    // Non-fatal if ledger helper unavailable
  }
  return map;
}


function getRestorableSessions() {
  const db = getDb();
  return db
    .prepare(
      `SELECT * FROM sessions
       WHERE status IN ('connected', 'authenticated', 'connecting', 'qr_ready')
       ORDER BY created_at ASC, rowid ASC`
    )
    .all()
    .map(hydrateSessionRow);
}


function updateSessionStatus(sessionId, status, extra = {}) {
  const db = getDb();
  const sets = ['status = @status', "updated_at = datetime('now')"];
  const params = { session_id: sessionId, status };

  if (Object.prototype.hasOwnProperty.call(extra, 'phone_number')) {
    sets.push('phone_number = @phone_number');
    params.phone_number = extra.phone_number;
  }
  if (Object.prototype.hasOwnProperty.call(extra, 'device_platform')) {
    sets.push('device_platform = @device_platform');
    params.device_platform = extra.device_platform;
  }
  if (Object.prototype.hasOwnProperty.call(extra, 'device_pushname')) {
    sets.push('device_pushname = @device_pushname');
    params.device_pushname = extra.device_pushname;
  }
  if (Object.prototype.hasOwnProperty.call(extra, 'is_hibernated')) {
    sets.push('is_hibernated = @is_hibernated');
    params.is_hibernated = extra.is_hibernated ? 1 : 0;
  } else if (['connecting', 'qr_ready', 'authenticated', 'connected', 'logged_out'].includes(status)) {
    sets.push('is_hibernated = 0');
  }
  if (extra.touchLastActive) {
    sets.push("last_active = datetime('now')", "last_activity_at = datetime('now')");
  }

  db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE session_id = @session_id`).run(params);
  invalidateGatewaySummaryStatsCache();
  return getSessionById(sessionId);
}


function updateSessionMeta(sessionId, fields = {}) {
  const db = getDb();
  const allowed = [
    'account_name',
    'category',
    'webhook_url',
    'webhook_secret',
    'webhook_events',
    'api_key',
    'daily_limit',
    'hourly_limit',
    'queue_min_delay_ms',
    'queue_max_delay_ms',
    'quiet_hours_respect_override',
    'auto_reject_calls',
    'call_reject_message',
    'warmup_enabled',
    'warmup_start_date',
    'warmup_initial_limit',
    'warmup_daily_increment',
    'warmup_max_limit',
    'driver_type',
    'driver_config',
    'idle_hibernate_minutes',
  ];
  const sets = [];
  const params = { session_id: sessionId };

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(fields, key) && fields[key] !== undefined) {
      if (key === 'driver_config') {
        sets.push('driver_config_enc = @driver_config_enc');
        const cfgObj = fields.driver_config;
        params.driver_config_enc =
          cfgObj && typeof cfgObj === 'object' && Object.keys(cfgObj).length > 0
            ? encryptSecret(JSON.stringify(cfgObj))
            : null;
        continue;
      }
      sets.push(`${key} = @${key}`);
      if (
        key === 'daily_limit' ||
        key === 'hourly_limit' ||
        key === 'warmup_daily_increment' ||
        key === 'warmup_max_limit' ||
        key === 'idle_hibernate_minutes'
      ) {
        params[key] = Math.max(0, Math.floor(Number(fields[key]) || 0));
      } else if (key === 'driver_type') {
        params[key] = fields[key] === 'cloud_api' ? 'cloud_api' : 'wwebjs';
      } else if (key === 'warmup_initial_limit') {
        params[key] = Math.max(1, Math.floor(Number(fields[key]) || 20));
      } else if (key === 'queue_min_delay_ms' || key === 'queue_max_delay_ms') {
        params[key] =
          fields[key] === null || fields[key] === ''
            ? null
            : Math.max(500, Math.floor(Number(fields[key]) || 500));
      } else if (key === 'quiet_hours_respect_override') {
        if (fields[key] === null || fields[key] === '') {
          params[key] = null;
        } else {
          params[key] = parseStrictBoolean(fields[key], true) ? 1 : 0;
        }
      } else if (key === 'auto_reject_calls' || key === 'warmup_enabled') {
        params[key] = parseStrictBoolean(fields[key], false) === true ? 1 : 0;
      } else if (key === 'warmup_start_date') {
        const normalizedStart = normalizeWarmupStartDate(fields[key], false);
        if (normalizedStart) {
          params[key] = normalizedStart;
        } else {
          // Only allow clearing warmup_start_date when warmup isn't active/being enabled.
          const curWarm = db
            .prepare('SELECT warmup_enabled, warmup_start_date FROM sessions WHERE session_id = ?')
            .get(sessionId);
          const nextWarmEnabled =
            fields.warmup_enabled !== undefined
              ? parseStrictBoolean(fields.warmup_enabled, false) === true
              : Boolean(curWarm?.warmup_enabled);
          params[key] = nextWarmEnabled ? curWarm?.warmup_start_date || getWibTodayDateStr() : null;
        }
      } else if (key === 'webhook_events') {
        params[key] = serializeWebhookEvents(fields[key]);
      } else if (key === 'api_key') {
        const plainApi = String(fields[key] || '').trim();
        params[key] = encryptSecret(plainApi);
        sets.push('api_key_hash = @api_key_hash');
        params.api_key_hash = hmacSha256Hex(plainApi);
      } else if (key === 'webhook_secret') {
        const cleanWh = fields[key] && String(fields[key]).trim() ? String(fields[key]).trim() : null;
        params[key] = cleanWh ? encryptSecret(cleanWh) : null;
      } else if (key === 'webhook_url' || key === 'call_reject_message') {
        params[key] = fields[key] && String(fields[key]).trim() ? String(fields[key]).trim() : null;
      } else {
        params[key] = fields[key];
      }
    }
  }
  if (
    parseStrictBoolean(fields.warmup_enabled, false) === true &&
    (fields.warmup_start_date === undefined || fields.warmup_start_date === null || fields.warmup_start_date === '')
  ) {
    const cur = db.prepare('SELECT warmup_start_date FROM sessions WHERE session_id = ?').get(sessionId);
    if (!cur?.warmup_start_date && params.warmup_start_date === undefined) {
      sets.push('warmup_start_date = @auto_warmup_start');
      params.auto_warmup_start = getWibTodayDateStr();
    }
  }

  if (sets.length === 0) {
    return getSessionById(sessionId);
  }
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE session_id = @session_id`).run(params);
  invalidateGatewaySummaryStatsCache();
  return getSessionById(sessionId);
}


function incrementMessagesSent(sessionId) {
  const db = getDb();
  db.prepare(
    `UPDATE sessions
     SET messages_sent = messages_sent + 1,
         last_active = datetime('now'),
         last_activity_at = datetime('now')
     WHERE session_id = ?`
  ).run(sessionId);
  invalidateGatewaySummaryStatsCache();
  return getSessionById(sessionId);
}


function touchSessionActivity(sessionId) {
  if (!sessionId || !isDbOpen()) return;
  const db = getDb();
  db.prepare("UPDATE sessions SET last_active = datetime('now'), last_activity_at = datetime('now') WHERE session_id = ?").run(sessionId);
}


function deleteSessionById(sessionId) {
  const db = getDb();
  const escapedSid = escapeLikePattern(sessionId);
  const tx = db.transaction(() => {
    const result = db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    db.prepare(
      "DELETE FROM auto_reply_cooldowns WHERE cooldown_key LIKE ? ESCAPE '\\' OR cooldown_key LIKE ? ESCAPE '\\'"
    ).run(`${escapedSid}:%`, `call:${escapedSid}:%`);
    return result.changes > 0;
  });
  const deleted = tx();
  invalidateGatewaySummaryStatsCache();
  invalidateMessageTokenCache(sessionId);
  return deleted;
}


function getSessionEffectiveDailyLimit(sessionRow, now = new Date()) {
  const warmupLimit = computeSessionWarmupLimit(sessionRow, now);
  const perSession = Number(sessionRow?.daily_limit || 0);
  const fallbackDefault = Number(getGatewaySetting('default_daily_limit', '0')) || 0;
  const baseLimit = perSession > 0 ? perSession : fallbackDefault;
  if (warmupLimit > 0 && baseLimit > 0) {
    return Math.min(warmupLimit, baseLimit);
  }
  return warmupLimit > 0 ? warmupLimit : baseLimit;
}


function hydrateSessionGroup(row) {
  if (!row) return null;
  return {
    dbId: row.id,
    id: row.group_jid,
    group_jid: row.group_jid,
    session_id: row.session_id,
    name: row.name || 'Grup WhatsApp',
    participantCount: Number(row.participant_count || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}


function markSessionGroupsSynced(sessionId) {
  const db = getDb();
  db.prepare("UPDATE sessions SET groups_synced_at = datetime('now') WHERE session_id = ?").run(sessionId);
}


function upsertSessionGroups(sessionId, items = []) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO session_groups (session_id, group_jid, name, participant_count)
    VALUES (@session_id, @group_jid, @name, @participant_count)
    ON CONFLICT(session_id, group_jid) DO UPDATE SET
      name = excluded.name,
      participant_count = excluded.participant_count,
      updated_at = datetime('now')
  `);

  let upserted = 0;
  const tx = db.transaction(() => {
    for (const raw of items || []) {
      const jid = String(raw?.id || raw?.group_jid || '').trim();
      if (!jid) continue;
      stmt.run({
        session_id: sessionId,
        group_jid: jid,
        name: String(raw?.name || 'Grup WhatsApp').trim() || 'Grup WhatsApp',
        participant_count: Math.max(0, Math.floor(Number(raw?.participantCount ?? raw?.participant_count ?? 0) || 0)),
      });
      upserted += 1;
    }
    db.prepare("UPDATE sessions SET groups_synced_at = datetime('now') WHERE session_id = ?").run(sessionId);
  });
  tx();
  return { upserted };
}


function listSessionGroups(sessionId, { q = '' } = {}) {
  const db = getDb();
  const clauses = ['session_id = @session_id'];
  const params = { session_id: sessionId };
  if (q && String(q).trim()) {
    clauses.push("(name LIKE @q ESCAPE '\\' OR group_jid LIKE @q ESCAPE '\\')");
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }
  const rows = db
    .prepare(`SELECT * FROM session_groups WHERE ${clauses.join(' AND ')} ORDER BY name COLLATE NOCASE ASC, id ASC`)
    .all(params);
  return rows.map(hydrateSessionGroup);
}


function querySessionGroups(sessionId, { q = '', page = 1, limit = 50 } = {}) {
  const db = getDb();
  const clauses = ['session_id = @session_id'];
  const params = { session_id: sessionId };
  if (q && String(q).trim()) {
    clauses.push("(name LIKE @q ESCAPE '\\' OR group_jid LIKE @q ESCAPE '\\')");
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }
  const whereSql = `WHERE ${clauses.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM session_groups ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 500);
  const rows = db
    .prepare(
      `SELECT * FROM session_groups ${whereSql}
       ORDER BY name COLLATE NOCASE ASC, id ASC
       LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(hydrateSessionGroup);
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function getSessionGroupByIdOrJid(sessionId, idOrJid) {
  const db = getDb();
  const raw = String(idOrJid || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const byId = db
      .prepare('SELECT * FROM session_groups WHERE id = ? AND session_id = ?')
      .get(Number(raw), sessionId);
    if (byId) return hydrateSessionGroup(byId);
  }
  const byJid = db
    .prepare('SELECT * FROM session_groups WHERE group_jid = ? AND session_id = ?')
    .get(raw, sessionId);
  return hydrateSessionGroup(byJid);
}


function deleteSessionGroup(sessionId, idOrJid) {
  const db = getDb();
  const target = getSessionGroupByIdOrJid(sessionId, idOrJid);
  if (!target) return { deletedCount: 0 };
  const changes = db
    .prepare('DELETE FROM session_groups WHERE id = ? AND session_id = ?')
    .run(target.dbId, sessionId).changes;
  return { deletedCount: changes };
}


function deleteSessionGroupsBulk(sessionId, { all = false, groupIds = [], groupJids = [], q = '' } = {}) {
  const db = getDb();
  if (all) {
    const clauses = ['session_id = @session_id'];
    const params = { session_id: sessionId };
    if (q && String(q).trim()) {
      clauses.push("(name LIKE @q ESCAPE '\\' OR group_jid LIKE @q ESCAPE '\\')");
      params.q = `%${escapeLikePattern(String(q).trim())}%`;
    }
    const changes = db
      .prepare(`DELETE FROM session_groups WHERE ${clauses.join(' AND ')}`)
      .run(params).changes;
    return { deletedCount: changes };
  }

  let deletedCount = 0;
  const tx = db.transaction(() => {
    const cleanIds = Array.from(
      new Set((groupIds || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))
    );
    const cleanJids = Array.from(
      new Set((groupJids || []).map((s) => String(s || '').trim()).filter(Boolean))
    );
    const delById = db.prepare('DELETE FROM session_groups WHERE id = ? AND session_id = ?');
    const delByJid = db.prepare('DELETE FROM session_groups WHERE group_jid = ? AND session_id = ?');
    for (const id of cleanIds) deletedCount += delById.run(id, sessionId).changes;
    for (const jid of cleanJids) deletedCount += delByJid.run(jid, sessionId).changes;
  });
  tx();
  return { deletedCount };
}


module.exports = {
  hydrateSessionRow,
  setSessionManualPaused,
  createSession,
  getSessionById,
  getSessionByApiKey,
  getAllSessions,
  querySessions,
  getTodayOutboundCountsMap,
  getRestorableSessions,
  updateSessionStatus,
  updateSessionMeta,
  incrementMessagesSent,
  touchSessionActivity,
  deleteSessionById,
  computeSessionWarmupLimit,
  getSessionEffectiveDailyLimit,
  markSessionGroupsSynced,
  upsertSessionGroups,
  listSessionGroups,
  querySessionGroups,
  getSessionGroupByIdOrJid,
  deleteSessionGroup,
  deleteSessionGroupsBulk,
};
