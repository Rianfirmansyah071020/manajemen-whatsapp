'use strict';

const core = require('./core');
const fs = require('fs');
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

function createWebhookLog({
  session_id,
  event,
  target_url,
  http_status = null,
  response_snippet = null,
  success = false,
  attempt = 1,
  error_message = null,
  status_reason = null,
  payload_json = null,
}) {
  if (!core.state.dbInstance) return null;
  let storedPayload = null;
  if (payload_json !== null && payload_json !== undefined) {
    storedPayload = typeof payload_json === 'string' ? payload_json : JSON.stringify(payload_json);
    if (storedPayload.length > 16384) {
      storedPayload = storedPayload.slice(0, 16384);
    }
  }
  const info = core.state.dbInstance
    .prepare(
      `INSERT INTO webhook_logs (
         session_id, event, target_url, http_status, response_snippet, success, attempt, error_message, status_reason, payload_json
       )
       VALUES (
         @session_id, @event, @target_url, @http_status, @response_snippet, @success, @attempt, @error_message, @status_reason, @payload_json
       )`
    )
    .run({
      session_id,
      event,
      target_url,
      http_status,
      response_snippet,
      success: success ? 1 : 0,
      attempt,
      error_message,
      status_reason: status_reason || null,
      payload_json: storedPayload,
    });
  return core.state.dbInstance.prepare('SELECT * FROM webhook_logs WHERE id = ?').get(info.lastInsertRowid);
}


function getWebhookLogById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM webhook_logs WHERE id = ?').get(Number(id));
  return row ? { ...row, success: Boolean(row.success) } : null;
}


function listWebhookLogs({ session_id, limit = 50 } = {}) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  if (session_id) {
    return db
      .prepare('SELECT * FROM webhook_logs WHERE session_id = ? ORDER BY id DESC LIMIT ?')
      .all(session_id, safeLimit)
      .map((r) => ({ ...r, success: Boolean(r.success) }));
  }
  return db
    .prepare('SELECT * FROM webhook_logs ORDER BY id DESC LIMIT ?')
    .all(safeLimit)
    .map((r) => ({ ...r, success: Boolean(r.success) }));
}


function queryWebhookLogs({ session_id, success, event = '', page = 1, limit = 25 } = {}) {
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
  if (event && String(event).trim()) {
    clauses.push("event LIKE @event ESCAPE '\\'");
    params.event = `%${escapeLikePattern(String(event).trim())}%`;
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM webhook_logs ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(`SELECT * FROM webhook_logs ${whereSql} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map((r) => ({ ...r, success: Boolean(r.success) }));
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
  return core.state.dbInstance.prepare('SELECT * FROM audit_logs WHERE id = ?').get(info.lastInsertRowid);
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
    db.prepare('DELETE FROM auto_reply_cooldowns WHERE expires_at <= ?').run(nowMs);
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


module.exports = {
  createWebhookLog,
  getWebhookLogById,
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
};
