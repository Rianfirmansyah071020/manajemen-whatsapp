'use strict';

const core = require('./core');
const fs = require('fs');
const zlib = require('zlib');
const { encryptSecret, decryptSecret } = require('../utils/cryptoStore');
const { pruneOldMediaFiles, enforceMediaDiskLimit } = require('../utils/mediaStore');
const { pruneOldLogFiles } = require('../utils/logger');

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

function decompressWebhookPayload(row) {
  if (!row) return null;
  if (row.payload_gzip_b64) {
    try {
      const buf = Buffer.from(String(row.payload_gzip_b64), 'base64');
      return zlib.gunzipSync(buf).toString('utf8');
    } catch {
      // Fallback to payload_json preview if decompression fails.
    }
  }
  return row.payload_json || null;
}

function createWebhookLog({
  session_id,
  event,
  target_url,
  http_status = null,
  response_snippet = null,
  success = false,
  attempt = 1,
  max_attempts = 3,
  error_message = null,
  status_reason = null,
  status = null,
  endpoint_id = null,
  delivery_id = null,
  next_retry_at = null,
  payload_json = null,
  full_payload_json = null,
}) {
  if (!core.state.dbInstance) return null;
  let storedPayload = null;
  let compressedB64 = null;
  const fullSrc = full_payload_json !== null && full_payload_json !== undefined ? full_payload_json : payload_json;
  if (fullSrc !== null && fullSrc !== undefined) {
    const fullStr = typeof fullSrc === 'string' ? fullSrc : JSON.stringify(fullSrc);
    if (fullStr.length > 16384) {
      try {
        compressedB64 = zlib.gzipSync(Buffer.from(fullStr, 'utf8')).toString('base64');
      } catch {
        compressedB64 = null;
      }
    }
  }
  if (payload_json !== null && payload_json !== undefined) {
    storedPayload = typeof payload_json === 'string' ? payload_json : JSON.stringify(payload_json);
    if (storedPayload.length > 16384) {
      storedPayload = storedPayload.slice(0, 16384);
    }
  }
  const effectiveStatus = status || (success ? 'delivered' : next_retry_at ? 'retrying' : 'failed');
  const info = core.state.dbInstance
    .prepare(
      `INSERT INTO webhook_logs (
         session_id, endpoint_id, delivery_id, event, target_url, http_status, response_snippet,
         success, attempt, max_attempts, status, next_retry_at, error_message, status_reason,
         payload_json, payload_gzip_b64
       )
       VALUES (
         @session_id, @endpoint_id, @delivery_id, @event, @target_url, @http_status, @response_snippet,
         @success, @attempt, @max_attempts, @status, @next_retry_at, @error_message, @status_reason,
         @payload_json, @payload_gzip_b64
       )`
    )
    .run({
      session_id,
      endpoint_id: endpoint_id ? Number(endpoint_id) : null,
      delivery_id: delivery_id || null,
      event,
      target_url,
      http_status,
      response_snippet,
      success: success ? 1 : 0,
      attempt,
      max_attempts: Number(max_attempts) || 3,
      status: effectiveStatus,
      next_retry_at: next_retry_at ? normalizeSqliteDateStr(next_retry_at) : null,
      error_message,
      status_reason: status_reason || null,
      payload_json: storedPayload,
      payload_gzip_b64: compressedB64,
    });
  return core.state.dbInstance.prepare('SELECT * FROM webhook_logs WHERE id = ?').get(info.lastInsertRowid);
}


function updateWebhookLogDelivery(id, fields = {}) {
  if (!core.state.dbInstance || !id) return null;
  const sets = [];
  const params = { id: Number(id) };
  for (const key of ['http_status', 'response_snippet', 'attempt', 'error_message', 'status_reason', 'status', 'target_url']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = @${key}`);
      params[key] = fields[key];
    }
  }
  if (fields.success !== undefined) {
    sets.push('success = @success');
    params.success = fields.success ? 1 : 0;
  }
  if (fields.next_retry_at !== undefined) {
    sets.push('next_retry_at = @next_retry_at');
    params.next_retry_at = fields.next_retry_at ? normalizeSqliteDateStr(fields.next_retry_at) : null;
  }
  if (sets.length === 0) return getWebhookLogById(id);
  core.state.dbInstance.prepare(`UPDATE webhook_logs SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getWebhookLogById(id);
}


function listDueWebhookRetries(limit = 20) {
  if (!isDbOpen()) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  return getDb()
    .prepare(
      `SELECT * FROM webhook_logs
       WHERE status IN ('queued', 'retrying')
         AND next_retry_at IS NOT NULL
         AND next_retry_at <= datetime('now')
       ORDER BY id ASC
       LIMIT ?`
    )
    .all(safeLimit)
    .map((r) => ({
      ...r,
      success: Boolean(r.success),
      full_payload_json: decompressWebhookPayload(r),
    }));
}


function listWebhookEndpoints(sessionId, { activeOnly = false } = {}) {
  if (!isDbOpen() || !sessionId) return [];
  const db = getDb();
  const sql = activeOnly
    ? 'SELECT * FROM webhook_endpoints WHERE session_id = ? AND is_active = 1 ORDER BY id ASC'
    : 'SELECT * FROM webhook_endpoints WHERE session_id = ? ORDER BY id ASC';
  return db
    .prepare(sql)
    .all(sessionId)
    .map((r) => ({
      id: r.id,
      session_id: r.session_id,
      name: r.name,
      url: r.url,
      secret: r.secret_enc ? decryptSecret(r.secret_enc) : null,
      webhook_secret_configured: Boolean(r.secret_enc),
      events: parseJsonSafe(r.events_json || '[]', []),
      is_active: Boolean(r.is_active),
      max_retries: Number(r.max_retries || 3),
      timeout_ms: Number(r.timeout_ms || 5000),
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
}


function getWebhookEndpointById(endpointId, sessionId = null) {
  if (!isDbOpen() || !endpointId) return null;
  const db = getDb();
  const row = sessionId
    ? db.prepare('SELECT * FROM webhook_endpoints WHERE id = ? AND session_id = ?').get(Number(endpointId), sessionId)
    : db.prepare('SELECT * FROM webhook_endpoints WHERE id = ?').get(Number(endpointId));
  if (!row) return null;
  return {
    id: row.id,
    session_id: row.session_id,
    name: row.name,
    url: row.url,
    secret: row.secret_enc ? decryptSecret(row.secret_enc) : null,
    webhook_secret_configured: Boolean(row.secret_enc),
    events: parseJsonSafe(row.events_json || '[]', []),
    is_active: Boolean(row.is_active),
    max_retries: Number(row.max_retries || 3),
    timeout_ms: Number(row.timeout_ms || 5000),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}


function createWebhookEndpoint({
  session_id,
  name = 'Endpoint Tambahan',
  url,
  secret = null,
  events = null,
  is_active = true,
  max_retries = 3,
  timeout_ms = 5000,
}) {
  const db = getDb();
  const eventsJson = Array.isArray(events) && events.length > 0 ? JSON.stringify(events) : null;
  const info = db
    .prepare(
      `INSERT INTO webhook_endpoints (
         session_id, name, url, secret_enc, events_json, is_active, max_retries, timeout_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      session_id,
      String(name || 'Endpoint Tambahan').trim().slice(0, 80),
      String(url).trim(),
      secret ? encryptSecret(String(secret).trim()) : null,
      eventsJson,
      is_active ? 1 : 0,
      Math.min(Math.max(Number(max_retries) || 3, 0), 10),
      Math.min(Math.max(Number(timeout_ms) || 5000, 500), 30000)
    );
  return getWebhookEndpointById(info.lastInsertRowid, session_id);
}


function updateWebhookEndpoint(endpointId, sessionId, fields = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(endpointId), session_id: sessionId };
  if (fields.name !== undefined) {
    sets.push('name = @name');
    params.name = String(fields.name || 'Endpoint').trim().slice(0, 80);
  }
  if (fields.url !== undefined) {
    sets.push('url = @url');
    params.url = String(fields.url).trim();
  }
  if (fields.secret !== undefined) {
    sets.push('secret_enc = @secret_enc');
    params.secret_enc = fields.secret ? encryptSecret(String(fields.secret).trim()) : null;
  }
  if (fields.events !== undefined) {
    sets.push('events_json = @events_json');
    params.events_json = Array.isArray(fields.events) && fields.events.length > 0 ? JSON.stringify(fields.events) : null;
  }
  if (fields.is_active !== undefined) {
    sets.push('is_active = @is_active');
    params.is_active = fields.is_active ? 1 : 0;
  }
  if (fields.max_retries !== undefined) {
    sets.push('max_retries = @max_retries');
    params.max_retries = Math.min(Math.max(Number(fields.max_retries) || 3, 0), 10);
  }
  if (fields.timeout_ms !== undefined) {
    sets.push('timeout_ms = @timeout_ms');
    params.timeout_ms = Math.min(Math.max(Number(fields.timeout_ms) || 5000, 500), 30000);
  }
  const res = db.prepare(`UPDATE webhook_endpoints SET ${sets.join(', ')} WHERE id = @id AND session_id = @session_id`).run(params);
  if (res.changes === 0) return null;
  return getWebhookEndpointById(endpointId, sessionId);
}


function deleteWebhookEndpoint(endpointId, sessionId) {
  return (
    getDb()
      .prepare('DELETE FROM webhook_endpoints WHERE id = ? AND session_id = ?')
      .run(Number(endpointId), sessionId).changes > 0
  );
}


function getWebhookLogById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM webhook_logs WHERE id = ?').get(Number(id));
  if (!row) return null;
  return {
    ...row,
    success: Boolean(row.success),
    full_payload_json: decompressWebhookPayload(row),
  };
}


function getWebhookLogsByIds(ids = []) {
  const db = getDb();
  const cleanIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)));
  if (cleanIds.length === 0) return [];
  const out = [];
  for (let i = 0; i < cleanIds.length; i += 200) {
    const chunk = cleanIds.slice(i, i + 200);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT * FROM webhook_logs WHERE id IN (${ph})`).all(...chunk);
    for (const row of rows) {
      out.push({
        ...row,
        success: Boolean(row.success),
        full_payload_json: decompressWebhookPayload(row),
      });
    }
  }
  return out;
}


const WEBHOOK_LOG_SUMMARY_COLUMNS = `
  id, session_id, endpoint_id, delivery_id, event, target_url,
  http_status, response_snippet, success, attempt, max_attempts,
  status, next_retry_at, error_message, status_reason, created_at,
  payload_json,
  CASE WHEN payload_json IS NOT NULL OR payload_gzip_b64 IS NOT NULL THEN 1 ELSE 0 END AS has_payload
`;

function mapWebhookLogSummaryRow(r) {
  return {
    ...r,
    success: Boolean(r.success),
    has_payload: Boolean(r.has_payload),
  };
}

function listWebhookLogs({ session_id, limit = 50 } = {}) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  if (session_id) {
    return db
      .prepare(`SELECT ${WEBHOOK_LOG_SUMMARY_COLUMNS} FROM webhook_logs WHERE session_id = ? ORDER BY id DESC LIMIT ?`)
      .all(session_id, safeLimit)
      .map(mapWebhookLogSummaryRow);
  }
  return db
    .prepare(`SELECT ${WEBHOOK_LOG_SUMMARY_COLUMNS} FROM webhook_logs ORDER BY id DESC LIMIT ?`)
    .all(safeLimit)
    .map(mapWebhookLogSummaryRow);
}


function queryWebhookLogs({
  session_id,
  success,
  status = '',
  endpoint_id = null,
  event = '',
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};
  if (session_id) {
    clauses.push('session_id = @session_id');
    params.session_id = session_id;
  }
  if (success !== undefined && success !== '' && success !== null) {
    const parsedBool = parseStrictBoolean(success, null);
    if (parsedBool !== null) {
      clauses.push('success = @success');
      params.success = parsedBool ? 1 : 0;
    }
  }
  if (status && ['delivered', 'retrying', 'queued', 'dead_letter', 'failed', 'skipped'].includes(String(status).trim())) {
    clauses.push('status = @status');
    params.status = String(status).trim();
  }
  if (endpoint_id !== undefined && endpoint_id !== '' && endpoint_id !== null && Number.isFinite(Number(endpoint_id))) {
    clauses.push('endpoint_id = @endpoint_id');
    params.endpoint_id = Number(endpoint_id);
  }
  if (event && String(event).trim()) {
    clauses.push("event LIKE @event ESCAPE '\\'");
    params.event = `%${escapeLikePattern(String(event).trim())}%`;
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM webhook_logs ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(
      `SELECT ${WEBHOOK_LOG_SUMMARY_COLUMNS}
       FROM webhook_logs ${whereSql}
       ORDER BY id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(mapWebhookLogSummaryRow);
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function createAuditLog({ actor, action, target = null, detail = null, ip_address = null }) {
  if (!core.state.dbInstance) return null;
  const info = core.state.dbInstance
    .prepare(
      `INSERT INTO audit_logs (actor, action, target, detail, ip_address)
       VALUES (@actor, @action, @target, @detail, @ip_address)`
    )
    .run({ actor, action, target, detail, ip_address });
  const createdRow = core.state.dbInstance.prepare('SELECT * FROM audit_logs WHERE id = ?').get(info.lastInsertRowid);
  if (createdRow && typeof core.notifyAuditLogCreated === 'function') {
    core.notifyAuditLogCreated(createdRow);
  }
  return createdRow;
}


function listAuditLogs({ limit = 80, action } = {}) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 80, 1), 200);
  if (action) {
    return db
      .prepare('SELECT * FROM audit_logs WHERE action = ? ORDER BY id DESC LIMIT ?')
      .all(action, safeLimit);
  }
  return db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').all(safeLimit);
}


function buildAuditLogFilterClause({ q = '', action = '', actor = '', dateFrom = '', dateTo = '' } = {}) {
  const clauses = [];
  const params = {};
  if (action && String(action).trim()) {
    clauses.push('action = @action');
    params.action = String(action).trim();
  }
  if (actor && String(actor).trim()) {
    clauses.push("actor LIKE @actor ESCAPE '\\'");
    params.actor = `%${escapeLikePattern(String(actor).trim())}%`;
  }
  if (dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom).trim())) {
    const startMs = Date.parse(`${String(dateFrom).trim()}T00:00:00.000+07:00`);
    if (Number.isFinite(startMs)) {
      clauses.push('created_at >= @dateFromStart');
      params.dateFromStart = new Date(startMs).toISOString().slice(0, 19).replace('T', ' ');
    }
  }
  if (dateTo && /^\d{4}-\d{2}-\d{2}$/.test(String(dateTo).trim())) {
    const endMs = Date.parse(`${String(dateTo).trim()}T23:59:59.999+07:00`);
    if (Number.isFinite(endMs)) {
      clauses.push('created_at <= @dateToEnd');
      params.dateToEnd = new Date(endMs).toISOString().slice(0, 19).replace('T', ' ');
    }
  }
  if (q && String(q).trim()) {
    clauses.push(
      "(actor LIKE @q ESCAPE '\\' OR action LIKE @q ESCAPE '\\' OR target LIKE @q ESCAPE '\\' OR detail LIKE @q ESCAPE '\\')"
    );
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }
  return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}


function queryAuditLogs({ q = '', action = '', actor = '', dateFrom = '', dateTo = '', page = 1, limit = 40 } = {}) {
  const db = getDb();
  const filter = buildAuditLogFilterClause({ q, action, actor, dateFrom, dateTo });
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs ${filter.whereSql}`).get(filter.params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(`SELECT * FROM audit_logs ${filter.whereSql} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...filter.params, limit: pg.limit, offset: pg.offset });
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function iterateAuditLogsForExport({ q = '', action = '', actor = '', dateFrom = '', dateTo = '', maxRows = 50000 } = {}) {
  const db = getDb();
  const filter = buildAuditLogFilterClause({ q, action, actor, dateFrom, dateTo });
  const safeMax = Math.min(Math.max(Math.floor(Number(maxRows) || 50000), 1), 200000);
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs ${filter.whereSql}`).get(filter.params).cnt;
  const iterator = db
    .prepare(`SELECT * FROM audit_logs ${filter.whereSql} ORDER BY id DESC LIMIT @maxRows`)
    .iterate({ ...filter.params, maxRows: safeMax });
  return { total, maxRows: safeMax, iterator };
}


function getProtectedLocalMediaRefs() {
  const db = getDb();
  const refs = new Set();
  const addFromRow = (row) => {
    if (!row) return;
    if (row.media_url && String(row.media_url).startsWith('local://')) {
      refs.add(String(row.media_url).trim());
    }
    const items = parseJsonSafe(row.media_items_json || '[]', []);
    if (Array.isArray(items)) {
      for (const it of items) {
        const u = it?.url || it?.mediaUrl || it?.mediaRef;
        if (u && String(u).startsWith('local://')) refs.add(String(u).trim());
      }
    }
  };
  for (const row of db
    .prepare(
      "SELECT media_url, media_items_json FROM scheduled_campaigns WHERE status IN ('pending', 'paused', 'running') OR (recurrence != 'once' AND status != 'cancelled')"
    )
    .all()) {
    addFromRow(row);
  }
  for (const row of db
    .prepare("SELECT media_url, media_items_json FROM scheduled_messages WHERE status = 'pending'")
    .all()) {
    addFromRow(row);
  }
  for (const row of db.prepare('SELECT media_url FROM auto_replies WHERE media_url IS NOT NULL').all()) {
    addFromRow(row);
  }
  for (const row of db
    .prepare(
      "SELECT media_url, media_items_json FROM message_logs WHERE (media_url LIKE 'local://%' OR media_items_json LIKE '%local://%')"
    )
    .all()) {
    addFromRow(row);
  }
  return refs;
}


function getSessionLocalMediaRefs(sessionId) {
  if (!sessionId || !isDbOpen()) return [];
  const db = getDb();
  const refs = new Set();
  const addFromRow = (row) => {
    if (!row) return;
    if (row.media_url && String(row.media_url).startsWith('local://')) {
      refs.add(String(row.media_url).trim());
    }
    const items = parseJsonSafe(row.media_items_json || '[]', []);
    if (Array.isArray(items)) {
      for (const it of items) {
        const u = it?.url || it?.mediaUrl || it?.mediaRef;
        if (u && String(u).startsWith('local://')) refs.add(String(u).trim());
      }
    }
  };
  for (const row of db.prepare('SELECT media_url, media_items_json FROM scheduled_campaigns WHERE session_id = ?').all(sessionId)) {
    addFromRow(row);
  }
  for (const row of db.prepare('SELECT media_url, media_items_json FROM scheduled_messages WHERE session_id = ?').all(sessionId)) {
    addFromRow(row);
  }
  for (const row of db.prepare('SELECT media_url FROM auto_replies WHERE session_id = ? AND media_url IS NOT NULL').all(sessionId)) {
    addFromRow(row);
  }
  for (const row of db
    .prepare("SELECT media_url, media_items_json FROM message_logs WHERE session_id = ? AND (media_url LIKE 'local://%' OR media_items_json LIKE '%local://%')")
    .all(sessionId)) {
    addFromRow(row);
  }
  return Array.from(refs);
}


function isLocalMediaRefReferencedAnywhere(mediaRef) {
  const cleanRef = String(mediaRef || '').trim();
  if (!cleanRef.startsWith('local://') || !isDbOpen()) return false;
  const db = getDb();
  const refLike = `%${escapeLikePattern(cleanRef)}%`;
  const hitCampaign = db
    .prepare(
      `SELECT 1 FROM scheduled_campaigns
       WHERE (status IN ('pending', 'paused', 'running') OR (recurrence != 'once' AND status != 'cancelled'))
         AND (media_url = @ref OR media_items_json LIKE @refLike ESCAPE '\\')
       LIMIT 1`
    )
    .get({ ref: cleanRef, refLike });
  if (hitCampaign) return true;

  const hitScheduled = db
    .prepare(
      `SELECT 1 FROM scheduled_messages
       WHERE status = 'pending' AND (media_url = @ref OR media_items_json LIKE @refLike ESCAPE '\\')
       LIMIT 1`
    )
    .get({ ref: cleanRef, refLike });
  if (hitScheduled) return true;

  const hitAutoReply = db
    .prepare('SELECT 1 FROM auto_replies WHERE media_url = @ref LIMIT 1')
    .get({ ref: cleanRef });
  if (hitAutoReply) return true;

  const hitLogs = db
    .prepare(
      `SELECT 1 FROM message_logs
       WHERE media_url = @ref OR media_items_json LIKE @refLike ESCAPE '\\'
       LIMIT 1`
    )
    .get({ ref: cleanRef, refLike });
  return Boolean(hitLogs);
}


function isMediaRefUsedByOtherSession(mediaRef, allowedSessionId) {
  if (!mediaRef || !String(mediaRef).startsWith('local://')) return false;
  const db = getDb();
  const cleanRef = String(mediaRef).trim();
  const pat = `%${escapeLikePattern(cleanRef)}%`;

  const ownedInSession =
    db
      .prepare(
        "SELECT 1 FROM message_logs WHERE session_id = ? AND (media_url = ? OR media_items_json LIKE ? ESCAPE '\\') LIMIT 1"
      )
      .get(allowedSessionId, cleanRef, pat) ||
    db
      .prepare(
        "SELECT 1 FROM scheduled_campaigns WHERE session_id = ? AND (media_url = ? OR media_items_json LIKE ? ESCAPE '\\') LIMIT 1"
      )
      .get(allowedSessionId, cleanRef, pat) ||
    db
      .prepare(
        "SELECT 1 FROM scheduled_messages WHERE session_id = ? AND (media_url = ? OR media_items_json LIKE ? ESCAPE '\\') LIMIT 1"
      )
      .get(allowedSessionId, cleanRef, pat) ||
    db.prepare('SELECT 1 FROM auto_replies WHERE session_id = ? AND media_url = ? LIMIT 1').get(allowedSessionId, cleanRef);
  if (ownedInSession) return false;

  const ownedElsewhere =
    db
      .prepare(
        "SELECT 1 FROM message_logs WHERE session_id != ? AND (media_url = ? OR media_items_json LIKE ? ESCAPE '\\') LIMIT 1"
      )
      .get(allowedSessionId, cleanRef, pat) ||
    db
      .prepare(
        "SELECT 1 FROM scheduled_campaigns WHERE session_id != ? AND (media_url = ? OR media_items_json LIKE ? ESCAPE '\\') LIMIT 1"
      )
      .get(allowedSessionId, cleanRef, pat) ||
    db
      .prepare(
        "SELECT 1 FROM scheduled_messages WHERE session_id != ? AND (media_url = ? OR media_items_json LIKE ? ESCAPE '\\') LIMIT 1"
      )
      .get(allowedSessionId, cleanRef, pat) ||
    db.prepare('SELECT 1 FROM auto_replies WHERE session_id != ? AND media_url = ? LIMIT 1').get(allowedSessionId, cleanRef);
  return Boolean(ownedElsewhere);
}


function pruneOldLogs(days = 90) {
  const db = getDb();
  const safeDays = Math.max(1, Math.floor(Number(days) || 90));
  const modifier = `-${safeDays} days`;
  const nowMs = Date.now();

  const tx = db.transaction(() => {
    const msgDeleted = db
      .prepare("DELETE FROM message_logs WHERE created_at < datetime('now', ?)")
      .run(modifier).changes;
    const hookDeleted = db
      .prepare("DELETE FROM webhook_logs WHERE created_at < datetime('now', ?)")
      .run(modifier).changes;
    const auditDeleted = db
      .prepare("DELETE FROM audit_logs WHERE created_at < datetime('now', ?)")
      .run(modifier).changes;
    let apiSendLogsDeleted = 0;
    try {
      apiSendLogsDeleted = db
        .prepare("DELETE FROM api_send_logs WHERE created_at < datetime('now', ?)")
        .run(modifier).changes;
    } catch {
      // Ignore if table does not exist in older mocked test schemas
    }
    const campaignRunsDeleted = db
      .prepare("DELETE FROM scheduled_campaign_runs WHERE created_at < datetime('now', ?)")
      .run(modifier).changes;
    const scheduledMessagesDeleted = db
      .prepare(
        "DELETE FROM scheduled_messages WHERE status IN ('dispatched', 'cancelled', 'failed') AND COALESCE(scheduled_at, created_at) < datetime('now', ?) AND created_at < datetime('now', ?)"
      )
      .run(modifier, modifier).changes;
    db.prepare(
      'DELETE FROM poll_votes WHERE NOT EXISTS (SELECT 1 FROM message_logs m WHERE m.session_id = poll_votes.session_id AND m.wa_message_id = poll_votes.parent_wa_message_id)'
    ).run();
    db.prepare(
      'DELETE FROM conversations WHERE NOT EXISTS (SELECT 1 FROM message_logs m WHERE m.session_id = conversations.session_id AND m.peer_key = conversations.peer_key)'
    ).run();
    db.prepare("DELETE FROM chatbot_states WHERE expires_at <= datetime('now')").run();
    db.prepare('DELETE FROM auto_reply_cooldowns WHERE expires_at <= ?').run(nowMs);
    try {
      db.prepare("DELETE FROM deleted_outbound_quota_ledger WHERE created_at < datetime('now', '-7 days')").run();
    } catch {
      // ignore if ledger table absent in legacy test mocks
    }
    try {
      db.prepare("DELETE FROM auth_sessions WHERE expires_at < datetime('now', '-7 days')").run();
    } catch {
      // ignore
    }
    return {
      retentionDays: safeDays,
      messageLogsDeleted: msgDeleted,
      webhookLogsDeleted: hookDeleted,
      auditLogsDeleted: auditDeleted,
      apiSendLogsDeleted,
      campaignRunsDeleted,
      scheduledMessagesDeleted,
    };
  });
  const result = tx();
  invalidateGatewaySummaryStatsCache();
  try {
    db.pragma('wal_checkpoint(PASSIVE)');
  } catch {
    // Ignore checkpoint errors on read-only or in-memory DBs.
  }
  const protectedRefs = getProtectedLocalMediaRefs();
  const mediaFilesDeleted = pruneOldMediaFiles(safeDays, protectedRefs, {
    orphanGraceMs: 24 * 60 * 60 * 1000,
  });
  const maxMediaDiskMb = Number(getGatewaySetting('max_media_disk_mb', '0')) || 0;
  const quotaRes =
    maxMediaDiskMb > 0
      ? enforceMediaDiskLimit(maxMediaDiskMb, protectedRefs)
      : { removed: 0, freedBytes: 0, remainingBytes: 0 };
  const logFilesDeleted = pruneOldLogFiles(safeDays);
  return {
    ...result,
    mediaFilesDeleted: mediaFilesDeleted + quotaRes.removed,
    mediaQuotaFilesDeleted: quotaRes.removed,
    logFilesDeleted,
  };
}


let activeBackupPromise = null;


async function backupDatabase(destPath) {
  if (activeBackupPromise) {
    return activeBackupPromise.then(
      () => backupDatabase(destPath),
      () => backupDatabase(destPath)
    );
  }
  activeBackupPromise = (async () => {
    const db = getDb();
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch {
      // Ignore checkpoint failure on :memory: or read-only DB handles
    }
    await db.backup(destPath);
    const stat = fs.statSync(destPath);
    return { destPath, sizeBytes: stat.size };
  })();
  try {
    return await activeBackupPromise;
  } finally {
    activeBackupPromise = null;
  }
}


function formatBackupHistoryRow(row) {
  if (!row) return null;
  const encrypted = Boolean(row.encrypted);
  const format = row.format || (encrypted ? 'db.gz.enc' : 'db.gz');
  const manifest = row.manifest_json ? parseJsonSafe(row.manifest_json, null) : null;
  return {
    ...row,
    encrypted,
    format,
    sha256: row.sha256 || manifest?.archiveSha256 || null,
    schema_version: row.schema_version || manifest?.schemaVersion || null,
    app_version: row.app_version || manifest?.appVersion || null,
    manifest,
    size_bytes: Number(row.size_bytes || 0),
  };
}


function createBackupHistory({
  filename,
  file_path,
  size_bytes = 0,
  encrypted = false,
  format = null,
  sha256 = null,
  schema_version = null,
  app_version = null,
  manifest_json = null,
  trigger_type = 'manual',
  status = 'completed',
  error_message = null,
  created_by = 'system',
} = {}) {
  const db = getDb();
  const resolvedFormat = format ? String(format) : encrypted ? 'db.gz.enc' : 'db.gz';
  const serializedManifest =
    manifest_json === null || manifest_json === undefined
      ? null
      : typeof manifest_json === 'string'
        ? manifest_json
        : JSON.stringify(manifest_json);
  const info = db
    .prepare(
      `INSERT INTO backup_history (
         filename, file_path, size_bytes, encrypted, format, sha256,
         schema_version, app_version, manifest_json, trigger_type, status, error_message, created_by
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      String(filename || ''),
      String(file_path || ''),
      Math.max(0, Number(size_bytes || 0)),
      encrypted ? 1 : 0,
      resolvedFormat,
      sha256 ? String(sha256) : null,
      schema_version ? String(schema_version) : null,
      app_version ? String(app_version) : null,
      serializedManifest,
      String(trigger_type || 'manual'),
      String(status || 'completed'),
      error_message ? String(error_message) : null,
      created_by ? String(created_by) : 'system'
    );
  return getBackupHistoryById(info.lastInsertRowid);
}


function getBackupHistoryById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM backup_history WHERE id = ?').get(Number(id));
  return formatBackupHistoryRow(row);
}


function listBackupHistory(limit = 50) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 200);
  return db
    .prepare('SELECT * FROM backup_history ORDER BY id DESC LIMIT ?')
    .all(safeLimit)
    .map(formatBackupHistoryRow);
}


function deleteBackupHistoryById(id) {
  const db = getDb();
  return db.prepare('DELETE FROM backup_history WHERE id = ?').run(Number(id)).changes > 0;
}


function pruneBackupHistoryRecords(keepCount = 14) {
  const db = getDb();
  const safeKeep = Math.max(1, Math.floor(Number(keepCount) || 14));
  const staleRegular = db
    .prepare(
      `SELECT id, filename, file_path FROM backup_history
       WHERE status = 'completed' AND trigger_type NOT IN ('pre_restore', 'pre_import')
       ORDER BY id DESC LIMIT -1 OFFSET ?`
    )
    .all(safeKeep);
  const stalePreRestore = db
    .prepare(
      `SELECT id, filename, file_path FROM backup_history
       WHERE status = 'completed' AND trigger_type IN ('pre_restore', 'pre_import')
       ORDER BY id DESC LIMIT -1 OFFSET 5`
    )
    .all();
  const staleFailed = db
    .prepare(
      `SELECT id, filename, file_path FROM backup_history
       WHERE status = 'failed' AND created_at < datetime('now', '-7 days')`
    )
    .all();
  const stale = [...staleRegular, ...stalePreRestore, ...staleFailed];
  if (stale.length > 0) {
    const delStmt = db.prepare('DELETE FROM backup_history WHERE id = ?');
    const tx = db.transaction((rows) => {
      for (const r of rows) {
        delStmt.run(r.id);
      }
    });
    tx(stale);
  }
  return stale;
}


function vacuumDatabase() {
  const db = getDb();
  const before = core.getDbStatsMeta();
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Ignore wal checkpoint issues on in-memory DBs
  }
  db.exec('VACUUM');
  const after = core.getDbStatsMeta();
  const freedBytes = Math.max(0, Number(before?.sizeBytes || 0) - Number(after?.sizeBytes || 0));
  return { before, after, freedBytes };
}


module.exports = {
  createWebhookLog,
  updateWebhookLogDelivery,
  listDueWebhookRetries,
  listWebhookEndpoints,
  getWebhookEndpointById,
  createWebhookEndpoint,
  updateWebhookEndpoint,
  deleteWebhookEndpoint,
  getWebhookLogById,
  getWebhookLogsByIds,
  listWebhookLogs,
  queryWebhookLogs,
  createAuditLog,
  listAuditLogs,
  queryAuditLogs,
  iterateAuditLogsForExport,
  getProtectedLocalMediaRefs,
  getSessionLocalMediaRefs,
  isLocalMediaRefReferencedAnywhere,
  isMediaRefUsedByOtherSession,
  pruneOldLogs,
  backupDatabase,
  createBackupHistory,
  getBackupHistoryById,
  listBackupHistory,
  deleteBackupHistoryById,
  pruneBackupHistoryRecords,
  vacuumDatabase,
};
