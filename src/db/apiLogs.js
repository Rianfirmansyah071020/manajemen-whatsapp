'use strict';

const core = require('./core');

const {
  getDb,
  isDbOpen,
  buildPaginationMeta,
  escapeLikePattern,
  parseJsonSafe,
  appendWibDateRangeClauses,
} = core;

const VALID_KEY_TYPES = new Set([
  'session_key',
  'scoped_key',
  'master_key',
  'bearer_jwt',
  'invalid_key',
  'none',
  'unknown',
]);

const VALID_OUTCOMES = new Set(['accepted', 'deduplicated', 'rejected', 'error']);

const VALID_WA_STATUSES = new Set([
  'queued',
  'processing',
  'sent',
  'delivered',
  'read',
  'played',
  'failed',
  'none',
]);

function normalizeTextField(value, maxLen = 300) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeLogIdsList(rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const out = [];
  const seen = new Set();
  for (const val of rawIds) {
    const n = Number(val);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function hydrateApiSendLogRow(row) {
  if (!row) return null;
  const parsedLogIds = row.log_ids_json ? normalizeLogIdsList(parseJsonSafe(row.log_ids_json, [])) : [];
  return {
    id: Number(row.id),
    request_id: row.request_id || null,
    endpoint: row.endpoint,
    method: row.method || 'POST',
    session_id: row.session_id || null,
    key_type: row.key_type || 'unknown',
    api_key_id: row.api_key_id ? Number(row.api_key_id) : null,
    api_key_name: row.api_key_name || null,
    key_prefix: row.key_prefix || null,
    key_fingerprint: row.key_fingerprint || null,
    auth_channel: row.auth_channel || 'none',
    actor: row.actor || null,
    ip_address: row.ip_address || null,
    user_agent: row.user_agent || null,
    target_number: row.target_number || null,
    recipient_count: Number(row.recipient_count || 0),
    message_type: row.message_type || null,
    content_preview: row.content_preview || null,
    http_status: Number(row.http_status || 0),
    outcome: row.outcome || 'accepted',
    error_message: row.error_message || null,
    log_id: row.log_id ? Number(row.log_id) : null,
    job_id: row.job_id || null,
    log_ids: parsedLogIds,
    duration_ms: Number(row.duration_ms || 0),
    created_at: row.created_at,
    wa_status: row.wa_status || null,
    wa_error_message: row.wa_error_message || null,
    wa_message_id: row.wa_message_id || null,
    wa_updated_at: row.wa_updated_at || null,
  };
}

function buildApiSendLogFilterClause({
  session_id,
  session_ids,
  key_type,
  outcome,
  http_status,
  wa_status,
  key_fingerprint,
  q,
  dateFrom,
  dateTo,
} = {}) {
  const clauses = [];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) {
      return { empty: true, whereSql: '', clauses: [], params };
    }
    const ph = session_ids.map((_, idx) => `@sid_${idx}`);
    session_ids.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    clauses.push(`a.session_id IN (${ph.join(', ')})`);
  }

  if (session_id && String(session_id).trim()) {
    clauses.push('a.session_id = @session_id');
    params.session_id = String(session_id).trim();
  }

  const cleanKeyType = String(key_type || '').trim().toLowerCase();
  if (cleanKeyType && VALID_KEY_TYPES.has(cleanKeyType)) {
    clauses.push('a.key_type = @key_type');
    params.key_type = cleanKeyType;
  }

  const cleanOutcome = String(outcome || '').trim().toLowerCase();
  if (cleanOutcome && VALID_OUTCOMES.has(cleanOutcome)) {
    clauses.push('a.outcome = @outcome');
    params.outcome = cleanOutcome;
  }

  const cleanHttpStatus = String(http_status || '').trim().toLowerCase();
  if (cleanHttpStatus === '2xx') {
    clauses.push('(a.http_status >= 200 AND a.http_status < 300)');
  } else if (cleanHttpStatus === '4xx') {
    clauses.push('(a.http_status >= 400 AND a.http_status < 500)');
  } else if (cleanHttpStatus === '5xx') {
    clauses.push('a.http_status >= 500');
  } else if (/^\d{3}$/.test(cleanHttpStatus)) {
    clauses.push('a.http_status = @http_status');
    params.http_status = Number(cleanHttpStatus);
  }

  const cleanWaStatus = String(wa_status || '').trim().toLowerCase();
  if (cleanWaStatus && VALID_WA_STATUSES.has(cleanWaStatus)) {
    if (cleanWaStatus === 'none') {
      clauses.push('ml.status IS NULL');
    } else {
      clauses.push('ml.status = @wa_status');
      params.wa_status = cleanWaStatus;
    }
  }

  if (key_fingerprint && String(key_fingerprint).trim()) {
    clauses.push('a.key_fingerprint = @key_fingerprint');
    params.key_fingerprint = String(key_fingerprint).trim();
  }

  if (q && String(q).trim()) {
    params.qLike = `%${escapeLikePattern(String(q).trim().toLowerCase())}%`;
    clauses.push(
      `(LOWER(COALESCE(a.session_id, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.target_number, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.key_prefix, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.api_key_name, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.actor, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.ip_address, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.request_id, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.endpoint, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.content_preview, '')) LIKE @qLike ESCAPE '\\'
        OR LOWER(COALESCE(a.error_message, '')) LIKE @qLike ESCAPE '\\')`
    );
  }

  appendWibDateRangeClauses(clauses, params, 'a.created_at', dateFrom, dateTo);
  return {
    empty: false,
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    clauses,
    params,
  };
}

function attachBulkStatusCounts(db, rows) {
  const bulkTargets = rows.filter((r) => r.recipient_count > 1 && r.log_ids.length > 0);
  if (bulkTargets.length === 0) return rows;

  const uniqueLogIds = Array.from(new Set(bulkTargets.flatMap((r) => r.log_ids)));
  const statusMap = new Map();
  for (let i = 0; i < uniqueLogIds.length; i += 400) {
    const chunk = uniqueLogIds.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(', ');
    const found = db.prepare(`SELECT id, status FROM message_logs WHERE id IN (${ph})`).all(...chunk);
    for (const item of found) {
      statusMap.set(Number(item.id), item.status);
    }
  }

  for (const row of bulkTargets) {
    const counts = { total: row.log_ids.length, queued: 0, processing: 0, sent: 0, delivered: 0, read: 0, played: 0, failed: 0 };
    for (const lid of row.log_ids) {
      const st = statusMap.get(lid);
      if (st && Object.prototype.hasOwnProperty.call(counts, st)) {
        counts[st] += 1;
      }
    }
    row.bulk_status_counts = counts;
  }
  return rows;
}

/**
 * Persists an API message dispatch/rejection log record.
 * Never expects raw unmasked API secrets; callers must pass masked key_prefix only.
 */
function createApiSendLog(entry = {}) {
  if (!isDbOpen()) return null;
  const db = getDb();
  const cleanLogIds = normalizeLogIdsList(entry.log_ids);
  const resolvedLogId = entry.log_id ? Number(entry.log_id) : cleanLogIds[0] || null;

  const info = db
    .prepare(
      `INSERT INTO api_send_logs (
         request_id, endpoint, method, session_id, key_type, api_key_id, api_key_name,
         key_prefix, key_fingerprint, auth_channel, actor, ip_address, user_agent,
         target_number, recipient_count, message_type, content_preview,
         http_status, outcome, error_message, log_id, job_id, log_ids_json, duration_ms
       )
       VALUES (
         @request_id, @endpoint, @method, @session_id, @key_type, @api_key_id, @api_key_name,
         @key_prefix, @key_fingerprint, @auth_channel, @actor, @ip_address, @user_agent,
         @target_number, @recipient_count, @message_type, @content_preview,
         @http_status, @outcome, @error_message, @log_id, @job_id, @log_ids_json, @duration_ms
       )`
    )
    .run({
      request_id: normalizeTextField(entry.request_id, 64),
      endpoint: normalizeTextField(entry.endpoint, 160) || '/api/messages/send',
      method: normalizeTextField(entry.method, 16) || 'POST',
      session_id: normalizeTextField(entry.session_id, 128),
      key_type: VALID_KEY_TYPES.has(entry.key_type) ? entry.key_type : 'unknown',
      api_key_id: entry.api_key_id ? Number(entry.api_key_id) : null,
      api_key_name: normalizeTextField(entry.api_key_name, 120),
      key_prefix: normalizeTextField(entry.key_prefix, 64),
      key_fingerprint: normalizeTextField(entry.key_fingerprint, 64),
      auth_channel: normalizeTextField(entry.auth_channel, 32) || 'none',
      actor: normalizeTextField(entry.actor, 160),
      ip_address: normalizeTextField(entry.ip_address, 80),
      user_agent: normalizeTextField(entry.user_agent, 220),
      target_number: normalizeTextField(entry.target_number, 120),
      recipient_count: Math.max(0, Math.floor(Number(entry.recipient_count || 0) || 0)),
      message_type: normalizeTextField(entry.message_type, 40),
      content_preview: normalizeTextField(entry.content_preview, 300),
      http_status: Math.floor(Number(entry.http_status || 500) || 500),
      outcome: VALID_OUTCOMES.has(entry.outcome) ? entry.outcome : 'accepted',
      error_message: normalizeTextField(entry.error_message, 500),
      log_id: resolvedLogId && Number.isInteger(resolvedLogId) && resolvedLogId > 0 ? resolvedLogId : null,
      job_id: normalizeTextField(entry.job_id, 120),
      log_ids_json: cleanLogIds.length > 0 ? JSON.stringify(cleanLogIds.slice(0, 500)) : null,
      duration_ms: Math.max(0, Math.floor(Number(entry.duration_ms || 0) || 0)),
    });

  return getApiSendLogById(info.lastInsertRowid);
}

function getApiSendLogById(id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0 || !isDbOpen()) return null;
  const db = getDb();
  const row = db
    .prepare(
      `SELECT a.*,
              ml.status AS wa_status,
              ml.error_message AS wa_error_message,
              ml.wa_message_id AS wa_message_id,
              ml.updated_at AS wa_updated_at
       FROM api_send_logs a
       LEFT JOIN message_logs ml ON ml.id = a.log_id
       WHERE a.id = ?`
    )
    .get(numId);
  if (!row) return null;
  const hydrated = hydrateApiSendLogRow(row);
  if (hydrated.log_ids.length > 0) {
    const sampleIds = hydrated.log_ids.slice(0, 100);
    const ph = sampleIds.map(() => '?').join(', ');
    hydrated.linked_messages = db
      .prepare(
        `SELECT id, target_number, status, error_message, wa_message_id, updated_at
         FROM message_logs WHERE id IN (${ph}) ORDER BY id ASC`
      )
      .all(...sampleIds);
    attachBulkStatusCounts(db, [hydrated]);
  }
  return hydrated;
}

function queryApiSendLogs({
  session_id,
  session_ids,
  key_type,
  outcome,
  http_status,
  wa_status,
  key_fingerprint,
  q,
  dateFrom,
  dateTo,
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const filter = buildApiSendLogFilterClause({
    session_id,
    session_ids,
    key_type,
    outcome,
    http_status,
    wa_status,
    key_fingerprint,
    q,
    dateFrom,
    dateTo,
  });
  if (filter.empty) {
    return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1 };
  }

  const total = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM api_send_logs a
         LEFT JOIN message_logs ml ON ml.id = a.log_id
         ${filter.whereSql}`
      )
      .get(filter.params)?.cnt || 0
  );
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rawRows = db
    .prepare(
      `SELECT a.*,
              ml.status AS wa_status,
              ml.error_message AS wa_error_message,
              ml.wa_message_id AS wa_message_id,
              ml.updated_at AS wa_updated_at
       FROM api_send_logs a
       LEFT JOIN message_logs ml ON ml.id = a.log_id
       ${filter.whereSql}
       ORDER BY a.id DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ ...filter.params, limit: pg.limit, offset: pg.offset });

  const rows = attachBulkStatusCounts(db, rawRows.map(hydrateApiSendLogRow));
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}

function getApiSendLogSummary({
  session_id,
  session_ids,
  key_type,
  outcome,
  http_status,
  wa_status,
  key_fingerprint,
  q,
  dateFrom,
  dateTo,
} = {}) {
  const db = getDb();
  const filter = buildApiSendLogFilterClause({
    session_id,
    session_ids,
    key_type,
    outcome,
    http_status,
    wa_status,
    key_fingerprint,
    q,
    dateFrom,
    dateTo,
  });
  if (filter.empty) {
    return {
      totalRequests: 0,
      acceptedCount: 0,
      deduplicatedCount: 0,
      rejectedCount: 0,
      errorCount: 0,
      waDeliveredCount: 0,
      waFailedCount: 0,
      avgDurationMs: 0,
      topKeys: [],
    };
  }

  const row = db
    .prepare(
      `SELECT
         COUNT(*) AS totalRequests,
         COALESCE(SUM(CASE WHEN a.outcome = 'accepted' THEN 1 ELSE 0 END), 0) AS acceptedCount,
         COALESCE(SUM(CASE WHEN a.outcome = 'deduplicated' THEN 1 ELSE 0 END), 0) AS deduplicatedCount,
         COALESCE(SUM(CASE WHEN a.outcome = 'rejected' THEN 1 ELSE 0 END), 0) AS rejectedCount,
         COALESCE(SUM(CASE WHEN a.outcome = 'error' THEN 1 ELSE 0 END), 0) AS errorCount,
         COALESCE(SUM(CASE WHEN ml.status IN ('sent', 'delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS waDeliveredCount,
         COALESCE(SUM(CASE WHEN ml.status = 'failed' THEN 1 ELSE 0 END), 0) AS waFailedCount,
         COALESCE(ROUND(AVG(a.duration_ms)), 0) AS avgDurationMs
       FROM api_send_logs a
       LEFT JOIN message_logs ml ON ml.id = a.log_id
       ${filter.whereSql}`
    )
    .get(filter.params);

  const topKeys = db
    .prepare(
      `SELECT
         COALESCE(a.key_prefix, '-') AS key_prefix,
         a.key_type,
         MAX(a.api_key_name) AS api_key_name,
         a.key_fingerprint,
         COUNT(*) AS requestCount,
         COALESCE(SUM(CASE WHEN a.http_status >= 400 THEN 1 ELSE 0 END), 0) AS failedRequests
       FROM api_send_logs a
       LEFT JOIN message_logs ml ON ml.id = a.log_id
       ${filter.whereSql}
       GROUP BY COALESCE(a.key_fingerprint, COALESCE(a.key_prefix, a.key_type)), a.key_type
       ORDER BY requestCount DESC
       LIMIT 6`
    )
    .all(filter.params);

  return {
    totalRequests: Number(row?.totalRequests || 0),
    acceptedCount: Number(row?.acceptedCount || 0),
    deduplicatedCount: Number(row?.deduplicatedCount || 0),
    rejectedCount: Number(row?.rejectedCount || 0),
    errorCount: Number(row?.errorCount || 0),
    waDeliveredCount: Number(row?.waDeliveredCount || 0),
    waFailedCount: Number(row?.waFailedCount || 0),
    avgDurationMs: Number(row?.avgDurationMs || 0),
    topKeys: topKeys.map((k) => ({
      key_prefix: k.key_prefix,
      key_type: k.key_type,
      api_key_name: k.api_key_name || null,
      key_fingerprint: k.key_fingerprint || null,
      requestCount: Number(k.requestCount || 0),
      failedRequests: Number(k.failedRequests || 0),
    })),
  };
}

function iterateApiSendLogsForExport({
  session_id,
  session_ids,
  key_type,
  outcome,
  http_status,
  wa_status,
  key_fingerprint,
  q,
  dateFrom,
  dateTo,
  maxRows = 50000,
} = {}) {
  const db = getDb();
  const filter = buildApiSendLogFilterClause({
    session_id,
    session_ids,
    key_type,
    outcome,
    http_status,
    wa_status,
    key_fingerprint,
    q,
    dateFrom,
    dateTo,
  });
  if (filter.empty) {
    return { total: 0, maxRows, iterator: [].values() };
  }
  const safeMax = Math.min(Math.max(Math.floor(Number(maxRows) || 50000), 1), 200000);
  const total = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM api_send_logs a
         LEFT JOIN message_logs ml ON ml.id = a.log_id
         ${filter.whereSql}`
      )
      .get(filter.params)?.cnt || 0
  );
  const iterator = db
    .prepare(
      `SELECT a.id, a.created_at, a.request_id, a.method, a.endpoint, a.session_id,
              a.key_type, a.api_key_name, a.key_prefix, a.auth_channel, a.actor,
              a.ip_address, a.target_number, a.recipient_count, a.message_type,
              a.content_preview, a.http_status, a.outcome, ml.status AS wa_status,
              a.log_id, a.job_id, a.error_message, a.duration_ms
       FROM api_send_logs a
       LEFT JOIN message_logs ml ON ml.id = a.log_id
       ${filter.whereSql}
       ORDER BY a.id DESC
       LIMIT @maxRows`
    )
    .iterate({ ...filter.params, maxRows: safeMax });
  return { total, maxRows: safeMax, iterator };
}

module.exports = {
  createApiSendLog,
  getApiSendLogById,
  queryApiSendLogs,
  getApiSendLogSummary,
  iterateApiSendLogsForExport,
};
