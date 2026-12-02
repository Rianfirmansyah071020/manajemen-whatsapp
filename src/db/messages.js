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

function hydrateMessageLog(row) {
  if (!row) return null;
  const media_items = hydrateMediaItems(row, 'media_url', 'media_mime', 'media_filename');
  const reactions = parseJsonSafe(row.reactions_json || '[]', []);
  const media_ids = parseJsonSafe(row.media_ids_json || '[]', []);
  const poll_options = parseJsonSafe(row.poll_options_json || '[]', []);
  return {
    ...row,
    media_items,
    media_count: media_items.length,
    reactions: Array.isArray(reactions) ? reactions : [],
    media_ids: Array.isArray(media_ids) ? media_ids : [],
    poll_options: Array.isArray(poll_options) ? poll_options : [],
    is_revoked: Boolean(row.is_revoked),
  };
}


function createMessageLog({
  session_id,
  direction = 'outbound',
  target_number,
  sender_jid = null,
  message_type = 'text',
  content = '',
  media_url = null,
  media_mime = null,
  media_filename = null,
  media_items = [],
  status = 'queued',
  error_message = null,
  job_id = null,
  wa_message_id = null,
  triggered_by = null,
  idempotency_key = null,
  quoted_message_id = null,
  poll_options = [],
}) {
  const db = getDb();
  const peer_key = canonicalPeerKey(target_number);
  const cleanItems = Array.isArray(media_items) ? media_items : [];
  const cleanPollOptions = Array.isArray(poll_options) ? poll_options : [];
  const stmt = db.prepare(`
    INSERT INTO message_logs (
      session_id, direction, target_number, peer_key, sender_jid,
      message_type, content, media_url, media_mime, media_filename, media_items_json,
      status, error_message, job_id, wa_message_id, triggered_by,
      idempotency_key, quoted_message_id, poll_options_json
    )
    VALUES (
      @session_id, @direction, @target_number, @peer_key, @sender_jid,
      @message_type, @content, @media_url, @media_mime, @media_filename, @media_items_json,
      @status, @error_message, @job_id, @wa_message_id, @triggered_by,
      @idempotency_key, @quoted_message_id, @poll_options_json
    )
  `);
  const info = stmt.run({
    session_id,
    direction,
    target_number,
    peer_key,
    sender_jid,
    message_type,
    content,
    media_url,
    media_mime,
    media_filename,
    media_items_json: JSON.stringify(cleanItems),
    status,
    error_message,
    job_id,
    wa_message_id,
    triggered_by,
    idempotency_key: idempotency_key ? String(idempotency_key).trim() : null,
    quoted_message_id: quoted_message_id ? String(quoted_message_id).trim() : null,
    poll_options_json: JSON.stringify(cleanPollOptions),
  });
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(info.lastInsertRowid));
}


function createMessageLogsBulk(entries = []) {
  const db = getDb();
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const nowUtc = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const stmt = db.prepare(`
    INSERT INTO message_logs (
      session_id, direction, target_number, peer_key, sender_jid,
      message_type, content, media_url, media_mime, media_filename, media_items_json,
      status, error_message, job_id, wa_message_id, triggered_by,
      idempotency_key, quoted_message_id, poll_options_json,
      created_at, updated_at
    )
    VALUES (
      @session_id, @direction, @target_number, @peer_key, @sender_jid,
      @message_type, @content, @media_url, @media_mime, @media_filename, @media_items_json,
      @status, @error_message, @job_id, @wa_message_id, @triggered_by,
      @idempotency_key, @quoted_message_id, @poll_options_json,
      @created_at, @updated_at
    )
  `);
  const inserted = [];
  const tx = db.transaction(() => {
    for (const e of entries) {
      const targetNum = String(e.target_number || '');
      const cleanItems = Array.isArray(e.media_items) ? e.media_items : [];
      const cleanPollOptions = Array.isArray(e.poll_options) ? e.poll_options : [];
      const rowData = {
        session_id: e.session_id,
        direction: e.direction || 'outbound',
        target_number: targetNum,
        peer_key: canonicalPeerKey(targetNum),
        sender_jid: e.sender_jid || null,
        message_type: e.message_type || 'text',
        content: e.content || '',
        media_url: e.media_url || null,
        media_mime: e.media_mime || null,
        media_filename: e.media_filename || null,
        media_items_json: JSON.stringify(cleanItems),
        status: e.status || 'queued',
        error_message: e.error_message || null,
        job_id: e.job_id || null,
        wa_message_id: e.wa_message_id || null,
        triggered_by: e.triggered_by || null,
        idempotency_key: e.idempotency_key ? String(e.idempotency_key).trim() : null,
        quoted_message_id: e.quoted_message_id ? String(e.quoted_message_id).trim() : null,
        poll_options_json: JSON.stringify(cleanPollOptions),
        created_at: e.created_at || nowUtc,
        updated_at: e.updated_at || nowUtc,
      };
      const info = stmt.run(rowData);
      inserted.push(hydrateMessageLog({ id: Number(info.lastInsertRowid), ...rowData }));
    }
  });
  tx();
  invalidateGatewaySummaryStatsCache();
  return inserted;
}


function updateMessageLogJobIdsBulk(updates = []) {
  const db = getDb();
  if (!Array.isArray(updates) || updates.length === 0) return;
  const stmt = db.prepare("UPDATE message_logs SET job_id = ?, updated_at = datetime('now') WHERE id = ?");
  const tx = db.transaction(() => {
    for (const u of updates) {
      if (u?.id && u?.job_id) {
        stmt.run(String(u.job_id), Number(u.id));
      }
    }
  });
  tx();
}


function updateMessageLogStatus(id, fields = {}) {
  const db = getDb();
  const allowed = ['status', 'error_message', 'job_id', 'wa_message_id'];
  const sets = ["updated_at = datetime('now')"];
  const params = { id };

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(fields, key) && fields[key] !== undefined) {
      sets.push(`${key} = @${key}`);
      params[key] = fields[key];
    }
  }
  if (Object.prototype.hasOwnProperty.call(fields, 'media_ids') && Array.isArray(fields.media_ids)) {
    sets.push('media_ids_json = @media_ids_json');
    params.media_ids_json = JSON.stringify(fields.media_ids);
  }

  db.prepare(`UPDATE message_logs SET ${sets.join(', ')} WHERE id = @id`).run(params);
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(id) || null);
}


const ACK_STATUS_RANK = {
  queued: 0,
  processing: 1,
  sent: 2,
  delivered: 3,
  read: 4,
  played: 5,
};


function findMessageLogRowByWaId(db, waMessageId, sessionId = null) {
  const cleanWaId = String(waMessageId || '').trim();
  if (!cleanWaId) return null;
  const mediaPat = `%${escapeLikePattern(cleanWaId)}%`;
  if (sessionId) {
    return (
      db
        .prepare(
          `SELECT * FROM message_logs
           WHERE session_id = ? AND (wa_message_id = ? OR media_ids_json LIKE ? ESCAPE '\\')
           ORDER BY id DESC LIMIT 1`
        )
        .get(String(sessionId), cleanWaId, mediaPat) || null
    );
  }
  return (
    db
      .prepare(
        `SELECT * FROM message_logs
         WHERE wa_message_id = ? OR media_ids_json LIKE ? ESCAPE '\\'
         ORDER BY id DESC LIMIT 1`
      )
      .get(cleanWaId, mediaPat) || null
  );
}


function updateMessageLogByWaId(waMessageId, status, sessionId = null) {
  if (!waMessageId) return null;
  const db = getDb();
  const existing = findMessageLogRowByWaId(db, waMessageId, sessionId);
  if (!existing) return null;

  if (status === 'failed') {
    if (existing.status === 'delivered' || existing.status === 'read' || existing.status === 'played') {
      return hydrateMessageLog(existing);
    }
  } else {
    const curRank = ACK_STATUS_RANK[existing.status] ?? 0;
    const nextRank = ACK_STATUS_RANK[status] ?? 0;
    if (existing.status === 'failed' || nextRank <= curRank) {
      return hydrateMessageLog(existing);
    }
  }

  db.prepare(
    `UPDATE message_logs
     SET status = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(status, existing.id);
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(existing.id) || null);
}


function getMessageLogByWaId(waMessageId, sessionId = null) {
  if (!waMessageId || !isDbOpen()) return null;
  const db = getDb();
  return hydrateMessageLog(findMessageLogRowByWaId(db, waMessageId, sessionId));
}


function getExistingWaIdsSet(sessionId, waIds = []) {
  const out = new Set();
  if (!sessionId || !Array.isArray(waIds) || waIds.length === 0 || !isDbOpen()) return out;
  const db = getDb();
  const cleanIds = Array.from(new Set(waIds.map((id) => String(id || '').trim()).filter(Boolean)));
  for (let i = 0; i < cleanIds.length; i += 200) {
    const chunk = cleanIds.slice(i, i + 200);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT wa_message_id FROM message_logs WHERE session_id = ? AND wa_message_id IN (${ph})`)
      .all(String(sessionId), ...chunk);
    for (const r of rows) {
      if (r.wa_message_id) out.add(r.wa_message_id);
    }
  }
  return out;
}


function findMessageLogByIdempotencyKey(sessionId, idempotencyKey) {
  const cleanKey = String(idempotencyKey || '').trim();
  if (!sessionId || !cleanKey || !isDbOpen()) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM message_logs
       WHERE session_id = ? AND idempotency_key = ? AND created_at >= datetime('now', '-1 day')
       ORDER BY id DESC LIMIT 1`
    )
    .get(sessionId, cleanKey);
  return hydrateMessageLog(row || null);
}


function updateMessageLogReaction({ waMessageId, sessionId = null, reactorJid, emoji = '' } = {}) {
  if (!waMessageId || !isDbOpen()) return null;
  const db = getDb();
  const row = findMessageLogRowByWaId(db, waMessageId, sessionId);
  if (!row) return null;
  const current = parseJsonSafe(row.reactions_json || '[]', []);
  const reactor = String(reactorJid || '').trim();
  const list = Array.isArray(current) ? current.filter((r) => r && r.reactor !== reactor) : [];
  const cleanEmoji = String(emoji || '').trim();
  if (cleanEmoji) {
    list.push({ reactor, emoji: cleanEmoji, at: new Date().toISOString() });
  }
  db.prepare("UPDATE message_logs SET reactions_json = ?, updated_at = datetime('now') WHERE id = ?").run(
    JSON.stringify(list),
    row.id
  );
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(row.id) || null);
}


function markMessageLogRevoked(waMessageId, sessionId = null) {
  if (!waMessageId || !isDbOpen()) return null;
  const db = getDb();
  const row = findMessageLogRowByWaId(db, waMessageId, sessionId);
  if (!row) return null;
  db.prepare("UPDATE message_logs SET is_revoked = 1, updated_at = datetime('now') WHERE id = ?").run(row.id);
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(row.id) || null);
}


function markMessageLogEdited(waMessageId, newContent, sessionId = null) {
  if (!waMessageId || !isDbOpen()) return null;
  const db = getDb();
  const row = findMessageLogRowByWaId(db, waMessageId, sessionId);
  if (!row) return null;
  db.prepare(
    "UPDATE message_logs SET content = ?, edited_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
  ).run(String(newContent ?? ''), row.id);
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(row.id) || null);
}


function querySessionQueuedMessages(sessionId, { page = 1, limit = 30 } = {}) {
  const db = getDb();
  const total = db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM message_logs WHERE session_id = ? AND status IN ('queued', 'processing')"
    )
    .get(sessionId).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(
      `SELECT id, session_id, target_number, peer_key, message_type, content, status, job_id, triggered_by, created_at, updated_at
       FROM message_logs
       WHERE session_id = ? AND status IN ('queued', 'processing')
       ORDER BY id ASC
       LIMIT ? OFFSET ?`
    )
    .all(sessionId, pg.limit, pg.offset);
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function getRecentMessageLogs({ session_id, session_ids, status, direction, limit = 50 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = { limit: Math.min(Math.max(Number(limit) || 50, 1), 200) };

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) return [];
    const placeholders = session_ids.map((_, idx) => `@sid_${idx}`);
    session_ids.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    clauses.push(`session_id IN (${placeholders.join(', ')})`);
  }
  if (session_id) {
    clauses.push('session_id = @session_id');
    params.session_id = session_id;
  }
  if (status) {
    clauses.push('status = @status');
    params.status = status;
  }
  if (direction) {
    clauses.push('direction = @direction');
    params.direction = direction;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM message_logs ${whereSql} ORDER BY id DESC LIMIT @limit`)
    .all(params)
    .map(hydrateMessageLog);
}


function getGatewaySummaryStats(sessionIds = null) {
  const db = getDb();
  const cacheKey = Array.isArray(sessionIds) ? sessionIds.slice().sort().join('|') : '__all__';
  const nowMs = Date.now();
  const cached = core.state.summaryStatsCache.get(cacheKey);
  if (cached && nowMs - cached.ts < core.SUMMARY_STATS_TTL_MS) {
    return cached.data;
  }

  const params = {};
  let sessionWhere = '';
  let logWhere = '';

  if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) {
      return {
        totalSessions: 0,
        connectedSessions: 0,
        totalMessagesSent: 0,
        totalLogs: 0,
        failedLogs: 0,
        inboundLogs: 0,
      };
    }
    const placeholders = sessionIds.map((_, idx) => `@sid_${idx}`);
    sessionIds.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    sessionWhere = `WHERE session_id IN (${placeholders.join(', ')})`;
    logWhere = sessionWhere;
  }

  const sessionRow = db
    .prepare(
      `SELECT
         COUNT(*) AS totalSessions,
         COALESCE(SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END), 0) AS connectedSessions,
         COALESCE(SUM(messages_sent), 0) AS totalMessagesSent
       FROM sessions ${sessionWhere}`
    )
    .get(params);

  const logRow = db
    .prepare(
      `SELECT
         COUNT(*) AS totalLogs,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failedLogs,
         COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inboundLogs
       FROM message_logs ${logWhere}`
    )
    .get(params);

  const result = {
    totalSessions: sessionRow.totalSessions,
    connectedSessions: sessionRow.connectedSessions,
    totalMessagesSent: sessionRow.totalMessagesSent,
    totalLogs: logRow.totalLogs,
    failedLogs: logRow.failedLogs,
    inboundLogs: logRow.inboundLogs,
  };
  core.state.summaryStatsCache.set(cacheKey, { ts: nowMs, data: result });
  if (core.state.summaryStatsCache.size > 64) {
    const firstKey = core.state.summaryStatsCache.keys().next().value;
    core.state.summaryStatsCache.delete(firstKey);
  }
  return result;
}


function getMessageLogById(id) {
  const db = getDb();
  return hydrateMessageLog(db.prepare('SELECT * FROM message_logs WHERE id = ?').get(Number(id)) || null);
}


function buildMessageLogFilterClause({
  session_id,
  session_ids,
  status,
  direction,
  q,
  dateFrom,
  dateTo,
} = {}) {
  const clauses = [];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) {
      return { empty: true, whereSql: '', params };
    }
    const placeholders = session_ids.map((_, idx) => `@sid_${idx}`);
    session_ids.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    clauses.push(`session_id IN (${placeholders.join(', ')})`);
  }
  if (session_id) {
    clauses.push('session_id = @session_id');
    params.session_id = session_id;
  }
  if (status) {
    clauses.push('status = @status');
    params.status = status;
  }
  if (direction) {
    clauses.push('direction = @direction');
    params.direction = direction;
  }
  if (q && String(q).trim()) {
    clauses.push(
      "(target_number LIKE @q ESCAPE '\\' OR peer_key LIKE @q ESCAPE '\\' OR content LIKE @q ESCAPE '\\' OR session_id LIKE @q ESCAPE '\\')"
    );
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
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

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { empty: false, whereSql, params };
}


function queryMessageLogs({
  session_id,
  session_ids,
  status,
  direction,
  q,
  dateFrom,
  dateTo,
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const filter = buildMessageLogFilterClause({ session_id, session_ids, status, direction, q, dateFrom, dateTo });
  if (filter.empty) {
    return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1 };
  }

  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM message_logs ${filter.whereSql}`).get(filter.params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 5000);
  const rows = db
    .prepare(`SELECT * FROM message_logs ${filter.whereSql} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...filter.params, limit: pg.limit, offset: pg.offset })
    .map(hydrateMessageLog);

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function iterateMessageLogsForExport({
  session_id,
  session_ids,
  status,
  direction,
  q,
  dateFrom,
  dateTo,
  maxRows = 50000,
} = {}) {
  const db = getDb();
  const filter = buildMessageLogFilterClause({ session_id, session_ids, status, direction, q, dateFrom, dateTo });
  if (filter.empty) {
    return { total: 0, iterator: [].values() };
  }
  const safeMax = Math.min(Math.max(Math.floor(Number(maxRows) || 50000), 1), 200000);
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM message_logs ${filter.whereSql}`).get(filter.params).cnt;
  const iterator = db
    .prepare(
      `SELECT id, session_id, direction, target_number, sender_jid, message_type,
              content, status, triggered_by, error_message, created_at
       FROM message_logs ${filter.whereSql}
       ORDER BY id DESC LIMIT @maxRows`
    )
    .iterate({ ...filter.params, maxRows: safeMax });
  return { total, maxRows: safeMax, iterator };
}


function markSessionQueuedLogsFailed(sessionId, reason = 'Dibatalkan dari antrean') {
  const db = getDb();
  const res = db
    .prepare(
      `UPDATE message_logs
       SET status = 'failed', error_message = ?, updated_at = datetime('now')
       WHERE session_id = ? AND status IN ('queued', 'processing')`
    )
    .run(reason, sessionId);
  invalidateGatewaySummaryStatsCache();
  return res.changes;
}


function markLogListFailed(logIds = [], reason = 'Antrean dihentikan sebelum terkirim') {
  if (!Array.isArray(logIds) || logIds.length === 0 || !isDbOpen()) return 0;
  const db = getDb();
  const cleanIds = logIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0);
  if (cleanIds.length === 0) return 0;

  let changed = 0;
  const tx = db.transaction(() => {
    for (let i = 0; i < cleanIds.length; i += 200) {
      const chunk = cleanIds.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(', ');
      const info = db
        .prepare(
          `UPDATE message_logs
           SET status = 'failed', error_message = ?, updated_at = datetime('now')
           WHERE id IN (${placeholders}) AND status IN ('queued', 'processing')`
        )
        .run(reason, ...chunk);
      changed += info.changes;
    }
  });
  tx();
  invalidateGatewaySummaryStatsCache();
  return changed;
}


function reconcileStrandedMemoryQueueLogs(reason = 'Server restart sebelum pesan di antrean memori sempat dikirim') {
  if (!isDbOpen()) return 0;
  const db = getDb();
  const res = db
    .prepare(
      `UPDATE message_logs
       SET status = 'failed', error_message = ?, updated_at = datetime('now')
       WHERE direction = 'outbound'
         AND status IN ('queued', 'processing')
         AND (job_id IS NULL OR job_id LIKE 'mem_%')`
    )
    .run(reason);
  invalidateGatewaySummaryStatsCache();
  return res.changes;
}


function getAutoReplyCooldown(cooldownKey, nowMs = Date.now()) {
  if (!cooldownKey || !isDbOpen()) return 0;
  const db = getDb();
  const row = db
    .prepare('SELECT last_sent_at, expires_at FROM auto_reply_cooldowns WHERE cooldown_key = ?')
    .get(String(cooldownKey));
  if (!row) return 0;
  if (Number(row.expires_at) <= nowMs) {
    try {
      db.prepare('DELETE FROM auto_reply_cooldowns WHERE cooldown_key = ?').run(String(cooldownKey));
    } catch {
      // Ignore cleanup failures under contention.
    }
    return 0;
  }
  return Number(row.last_sent_at) || 0;
}


function setAutoReplyCooldown(cooldownKey, nowMs = Date.now(), ttlMs = 0) {
  if (!cooldownKey || !isDbOpen() || ttlMs <= 0) return;
  const db = getDb();
  const expiresAt = Math.floor(nowMs + ttlMs);
  db.prepare(
    `INSERT INTO auto_reply_cooldowns (cooldown_key, last_sent_at, expires_at)
     VALUES (?, ?, ?)
     ON CONFLICT(cooldown_key) DO UPDATE SET
       last_sent_at = excluded.last_sent_at,
       expires_at = excluded.expires_at`
  ).run(String(cooldownKey), Math.floor(nowMs), expiresAt);
}


function countTodayOutboundMessages(sessionId) {
  const db = getDb();
  const { startUtc, endUtc } = getWibTodayUtcBounds();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM message_logs
       WHERE session_id = ?
         AND direction = 'outbound'
         AND status != 'failed'
         AND created_at >= ?
         AND created_at < ?`
    )
    .get(sessionId, startUtc, endUtc);
  return row ? Number(row.cnt) : 0;
}

function countThisHourOutboundMessages(sessionId, { excludeLogId = null } = {}) {
  if (!isDbOpen()) return { count: 0, oldestCreatedAt: null };
  const db = getDb();
  const hasExclude = excludeLogId !== null && excludeLogId !== undefined && Number.isFinite(Number(excludeLogId));
  const sql = `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_created_at
       FROM message_logs
       WHERE session_id = ?
         AND direction = 'outbound'
         AND status IN ('processing', 'sent', 'delivered', 'read', 'played')
         ${hasExclude ? 'AND id != ?' : ''}
         AND created_at >= datetime('now', '-1 hour')`;
  const stmt = db.prepare(sql);
  const row = hasExclude ? stmt.get(sessionId, Number(excludeLogId)) : stmt.get(sessionId);
  return {
    count: row ? Number(row.cnt || 0) : 0,
    oldestCreatedAt: row?.oldest_created_at || null,
  };
}


function reserveDailyQuotaAndInsertLogs({ sessionId, dailyLimit = 0, requestedCount = 1, entries = [] }) {
  const db = getDb();
  const tx = db.transaction(() => {
    const usedToday = countTodayOutboundMessages(sessionId);
    const limit = Number(dailyLimit || 0);
    if (limit > 0 && usedToday + requestedCount > limit) {
      return {
        ok: false,
        usedToday,
        limit,
        remaining: Math.max(0, limit - usedToday),
        inserted: [],
      };
    }
    const inserted = createMessageLogsBulk(entries);
    return {
      ok: true,
      usedToday,
      limit,
      remaining: limit > 0 ? Math.max(0, limit - usedToday - requestedCount) : null,
      inserted,
    };
  });
  return tx();
}


function querySessionConversations(
  sessionId,
  { q = '', page = 1, limit = 50, actorKey = null, unreadOnly = false } = {}
) {
  const db = getDb();
  const cleanQ = String(q || '').trim().toLowerCase();
  const cleanActor = actorKey ? String(actorKey).trim() : '';
  const onlyUnread = parseStrictBoolean(unreadOnly, false) === true;
  const params = {
    session_id: sessionId,
    q: cleanQ,
    qLike: `%${escapeLikePattern(cleanQ)}%`,
    actor_key: cleanActor,
  };

  const unreadFilterJoin =
    onlyUnread && cleanActor
      ? `LEFT JOIN inbox_read_state r
           ON r.actor_key = @actor_key AND r.session_id = @session_id AND r.peer_key = agg.peer_key`
      : '';

  const baseCte = `
    WITH conv_agg AS (
      SELECT peer_key, COUNT(*) AS cnt, MAX(id) AS max_id
      FROM message_logs
      WHERE session_id = @session_id AND peer_key IS NOT NULL AND peer_key != ''
      GROUP BY peer_key
    ),
    conv_enriched AS (
      SELECT
        agg.peer_key AS peer,
        agg.cnt AS messageCount,
        agg.max_id,
        COALESCE(m.content, '') AS lastMessage,
        m.direction AS lastDirection,
        m.status AS lastStatus,
        m.created_at AS lastAt,
        CASE WHEN agg.peer_key LIKE '%@g.us' THEN 1 ELSE 0 END AS isGroup,
        COALESCE(
          CASE WHEN agg.peer_key LIKE '%@g.us' THEN g.name ELSE c.name END,
          ''
        ) AS name,
        COALESCE(c.is_opted_out, 0) AS isOptedOut
      FROM conv_agg agg
      JOIN message_logs m ON m.id = agg.max_id
      LEFT JOIN session_contacts c
        ON c.session_id = @session_id AND c.phone_number = agg.peer_key AND agg.peer_key NOT LIKE '%@g.us'
      LEFT JOIN session_groups g
        ON g.session_id = @session_id AND g.group_jid = agg.peer_key AND agg.peer_key LIKE '%@g.us'
      ${unreadFilterJoin}
      ${onlyUnread && cleanActor ? `WHERE EXISTS (
        SELECT 1 FROM message_logs um
        WHERE um.session_id = @session_id
          AND um.direction = 'inbound'
          AND um.peer_key = agg.peer_key
          AND um.id > COALESCE(r.last_read_log_id, 0)
      )` : ''}
    )
  `;
  const searchWhere = cleanQ
    ? "WHERE (LOWER(peer) LIKE @qLike ESCAPE '\\' OR LOWER(name) LIKE @qLike ESCAPE '\\' OR LOWER(lastMessage) LIKE @qLike ESCAPE '\\')"
    : '';

  const total = db
    .prepare(`${baseCte} SELECT COUNT(*) AS cnt FROM conv_enriched ${searchWhere}`)
    .get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const unreadSelectCols = cleanActor
    ? `(SELECT COUNT(*)
        FROM message_logs um
        WHERE um.session_id = @session_id
          AND um.direction = 'inbound'
          AND um.peer_key = p.peer
          AND um.id > COALESCE(rs.last_read_log_id, 0)) AS unreadCount,
       COALESCE(rs.last_read_log_id, 0) AS lastReadLogId`
    : '0 AS unreadCount, 0 AS lastReadLogId';
  const unreadJoinPostLimit = cleanActor
    ? `LEFT JOIN inbox_read_state rs
         ON rs.actor_key = @actor_key AND rs.session_id = @session_id AND rs.peer_key = p.peer`
    : '';

  const rows = db
    .prepare(
      `${baseCte},
       paged_conv AS (
         SELECT peer, isGroup, name, isOptedOut, lastMessage, lastDirection, lastStatus, lastAt, messageCount, max_id
         FROM conv_enriched
         ${searchWhere}
         ORDER BY max_id DESC
         LIMIT @limit OFFSET @offset
       )
       SELECT p.peer, p.isGroup, p.name, p.isOptedOut, p.lastMessage, p.lastDirection, p.lastStatus, p.lastAt, p.messageCount, p.max_id,
              ${unreadSelectCols}
       FROM paged_conv p
       ${unreadJoinPostLimit}
       ORDER BY p.max_id DESC`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map((r) => ({
      peer: r.peer,
      isGroup: Boolean(r.isGroup),
      name: r.name || '',
      isOptedOut: Boolean(r.isOptedOut),
      lastMessage: r.lastMessage || '',
      lastDirection: r.lastDirection,
      lastStatus: r.lastStatus,
      lastAt: r.lastAt,
      messageCount: Number(r.messageCount || 1),
      maxId: Number(r.max_id || 0),
      unreadCount: Number(r.unreadCount || 0),
      lastReadLogId: Number(r.lastReadLogId || 0),
    }));

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function markAllInboxPeersRead({ actorKey, sessionId } = {}) {
  const db = getDb();
  if (!actorKey || !sessionId) return { updatedPeers: 0 };
  const res = db
    .prepare(
      `INSERT INTO inbox_read_state (actor_key, session_id, peer_key, last_read_log_id, updated_at)
       SELECT ?, session_id, peer_key, MAX(id), datetime('now')
       FROM message_logs
       WHERE session_id = ? AND peer_key IS NOT NULL AND peer_key != ''
       GROUP BY session_id, peer_key
       ON CONFLICT(actor_key, session_id, peer_key) DO UPDATE SET
         last_read_log_id = MAX(inbox_read_state.last_read_log_id, excluded.last_read_log_id),
         updated_at = datetime('now')`
    )
    .run(String(actorKey), sessionId);
  return { updatedPeers: res.changes || 0 };
}


function markInboxPeerRead({ actorKey, sessionId, rawPeer, lastReadLogId = null } = {}) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!actorKey || !sessionId || !targetPeer) return { lastReadLogId: 0 };

  let resolvedId = Number(lastReadLogId || 0);
  if (!Number.isInteger(resolvedId) || resolvedId <= 0) {
    const maxRow = db
      .prepare(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM message_logs WHERE session_id = ? AND peer_key = ?"
      )
      .get(sessionId, targetPeer);
    resolvedId = Number(maxRow?.max_id || 0);
  }
  db.prepare(
    `INSERT INTO inbox_read_state (actor_key, session_id, peer_key, last_read_log_id, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(actor_key, session_id, peer_key) DO UPDATE SET
       last_read_log_id = MAX(inbox_read_state.last_read_log_id, excluded.last_read_log_id),
       updated_at = datetime('now')`
  ).run(String(actorKey), sessionId, targetPeer, resolvedId);

  return { peer: targetPeer, lastReadLogId: resolvedId };
}


function getUnreadSummaryBySession(actorKey, sessionIds = null) {
  const db = getDb();
  const cleanActor = String(actorKey || '').trim();
  if (!cleanActor) return {};

  const params = { actor_key: cleanActor };
  let sessWhere = "m.direction = 'inbound' AND m.peer_key IS NOT NULL AND m.peer_key != ''";
  if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) return {};
    const ph = sessionIds.map((_, idx) => `@sid_${idx}`);
    sessionIds.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    sessWhere += ` AND m.session_id IN (${ph.join(', ')})`;
  }

  const rows = db
    .prepare(
      `SELECT m.session_id, COUNT(*) AS unread_messages, COUNT(DISTINCT m.peer_key) AS unread_peers
       FROM message_logs m
       LEFT JOIN inbox_read_state r
         ON r.actor_key = @actor_key AND r.session_id = m.session_id AND r.peer_key = m.peer_key
       WHERE ${sessWhere}
         AND m.id > COALESCE(r.last_read_log_id, 0)
       GROUP BY m.session_id`
    )
    .all(params);

  const out = {};
  for (const r of rows) {
    out[r.session_id] = {
      unreadMessages: Number(r.unread_messages || 0),
      unreadPeers: Number(r.unread_peers || 0),
    };
  }
  return out;
}


function listSessionConversations(sessionId, { q = '', limit = 50 } = {}) {
  return querySessionConversations(sessionId, { q, page: 1, limit }).rows;
}


function queryConversationMessages(sessionId, rawPeer, { limit = 60, beforeId = null } = {}) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!targetPeer) return { rows: [], hasMore: false, limit: 60, oldestId: null };

  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 60), 1), 200);
  const parsedBefore = beforeId ? Number(beforeId) : null;
  const hasBefore = Number.isInteger(parsedBefore) && parsedBefore > 0;

  const rawRows = hasBefore
    ? db
        .prepare(
          `SELECT m.*, qm.content AS quoted_preview
           FROM message_logs m
           LEFT JOIN message_logs qm
             ON m.quoted_message_id IS NOT NULL
             AND qm.session_id = m.session_id
             AND qm.wa_message_id = m.quoted_message_id
           WHERE m.session_id = ? AND m.peer_key = ? AND m.id < ?
           ORDER BY m.id DESC LIMIT ?`
        )
        .all(sessionId, targetPeer, parsedBefore, safeLimit + 1)
    : db
        .prepare(
          `SELECT m.*, qm.content AS quoted_preview
           FROM message_logs m
           LEFT JOIN message_logs qm
             ON m.quoted_message_id IS NOT NULL
             AND qm.session_id = m.session_id
             AND qm.wa_message_id = m.quoted_message_id
           WHERE m.session_id = ? AND m.peer_key = ?
           ORDER BY m.id DESC LIMIT ?`
        )
        .all(sessionId, targetPeer, safeLimit + 1);

  const hasMore = rawRows.length > safeLimit;
  const sliced = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
  const rows = sliced.reverse().map(hydrateMessageLog);
  return {
    rows,
    hasMore,
    limit: safeLimit,
    oldestId: rows.length > 0 ? rows[0].id : null,
  };
}


function getConversationMessages(sessionId, rawPeer, { limit = 60, beforeId = null } = {}) {
  return queryConversationMessages(sessionId, rawPeer, { limit, beforeId }).rows;
}


function getDailyMessageMetrics(days = 7, sessionIds = null) {
  const db = getDb();
  const safeDays = Math.min(Math.max(Number(days) || 7, 1), 30);
  const { startMs } = getWibTodayUtcBounds();
  const startUtc = new Date(startMs - (safeDays - 1) * 86400_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  const params = { startUtc };
  let sessionClause = '';

  if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) return [];
    const placeholders = sessionIds.map((_, idx) => `@sid_${idx}`);
    sessionIds.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    sessionClause = `AND session_id IN (${placeholders.join(', ')})`;
  }

  return db
    .prepare(
      `SELECT
         date(created_at, '+7 hours') AS day,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('sent', 'delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS sent,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
         COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inbound
       FROM message_logs
       WHERE created_at >= @startUtc ${sessionClause}
       GROUP BY date(created_at, '+7 hours')
       ORDER BY day ASC`
    )
    .all(params);
}


module.exports = {
  createMessageLog,
  createMessageLogsBulk,
  updateMessageLogJobIdsBulk,
  updateMessageLogStatus,
  updateMessageLogByWaId,
  getMessageLogByWaId,
  getExistingWaIdsSet,
  findMessageLogByIdempotencyKey,
  updateMessageLogReaction,
  markMessageLogRevoked,
  markMessageLogEdited,
  querySessionQueuedMessages,
  getRecentMessageLogs,
  getGatewaySummaryStats,
  getMessageLogById,
  queryMessageLogs,
  iterateMessageLogsForExport,
  markSessionQueuedLogsFailed,
  markLogListFailed,
  reconcileStrandedMemoryQueueLogs,
  getAutoReplyCooldown,
  setAutoReplyCooldown,
  countTodayOutboundMessages,
  countThisHourOutboundMessages,
  reserveDailyQuotaAndInsertLogs,
  querySessionConversations,
  markAllInboxPeersRead,
  markInboxPeerRead,
  getUnreadSummaryBySession,
  listSessionConversations,
  queryConversationMessages,
  getConversationMessages,
  getDailyMessageMetrics,
};
