'use strict';

const core = require('./core');

const {
  getDb,
  isDbOpen,
  isFts5Available,
  invalidateGatewaySummaryStatsCache,
  invalidateMessageTokenCache,
  parseStrictBoolean,
  normalizeSqliteDateStr,
  buildPaginationMeta,
  escapeLikePattern,
  buildFts5MatchExpr,
  parseJsonSafe,
  getWibTodayUtcBounds,
  appendWibDateRangeClauses,
  canonicalPeerKey,
  hydrateMediaItems,
  ensureColumn,
  ensureDirectoryForFile,
  getGatewaySetting,
} = core;

function normalizePollOptionsList(rawOptions = []) {
  if (!Array.isArray(rawOptions)) return [];
  return rawOptions
    .map((opt) => {
      if (typeof opt === 'string') return opt.trim();
      if (opt && typeof opt === 'object') {
        return String(opt.name ?? opt.title ?? opt.text ?? '').trim();
      }
      return String(opt ?? '').trim();
    })
    .filter(Boolean);
}


function isAutomatedOutboundTrigger(triggeredBy) {
  const s = String(triggeredBy || '').trim().toLowerCase();
  return (
    s.startsWith('auto_reply') ||
    s.startsWith('autoreply:') ||
    s.startsWith('flow:') ||
    s.startsWith('auto_optout') ||
    s.startsWith('auto_resubscribe') ||
    s === 'history_sync' ||
    s === 'phone_sync' ||
    s.startsWith('call_auto_')
  );
}

const DISALLOWED_PRIVATE_TRIGGERS = new Set(['history_sync', 'phone_sync']);

function isDisallowedPrivateLogPayload({ direction = 'outbound', triggered_by = null, source_channel = null } = {}) {
  const cleanDir = String(direction || 'outbound').trim().toLowerCase();
  if (cleanDir !== 'outbound') return true;
  const cleanTrigger = String(triggered_by || '').trim().toLowerCase();
  const cleanSource = String(source_channel || '').trim().toLowerCase();
  return DISALLOWED_PRIVATE_TRIGGERS.has(cleanTrigger) || DISALLOWED_PRIVATE_TRIGGERS.has(cleanSource);
}

function buildAppOutboundHistoryClause(tableRef = '') {
  const col = (name) => (tableRef ? `${tableRef}.${name}` : name);
  return `(${col('direction')} = 'outbound' AND COALESCE(LOWER(${col('triggered_by')}), '') NOT IN ('history_sync', 'phone_sync') AND COALESCE(LOWER(${col('source_channel')}), '') NOT IN ('history_sync', 'phone_sync'))`;
}

function upsertConversationOnMessage(db, logRow) {
  if (!logRow || !logRow.session_id || !logRow.peer_key || isDisallowedPrivateLogPayload(logRow)) return;
  const sid = String(logRow.session_id);
  const peer = String(logRow.peer_key);
  const id = Number(logRow.id || 0);
  const isGroup = peer.endsWith('@g.us') ? 1 : 0;
  const isInbound = logRow.direction === 'inbound';
  const createdAt = logRow.created_at || new Date().toISOString().slice(0, 19).replace('T', ' ');
  const isHistorySync = String(logRow.triggered_by || '').trim().toLowerCase() === 'history_sync';
  const clearSla = !isInbound && logRow.status !== 'failed' && !isAutomatedOutboundTrigger(logRow.triggered_by);

  db.prepare(
    `INSERT INTO conversations (
       session_id, peer_key, is_group, last_log_id, last_inbound_id, last_inbound_at,
       last_message, last_direction, last_status, last_at, message_count, first_unanswered_in_at, updated_at
     )
     VALUES (
       @session_id, @peer_key, @is_group, @id, @in_id, @in_at,
       @content, @direction, @status, @created_at, 1, @init_sla_at, datetime('now')
     )
     ON CONFLICT(session_id, peer_key) DO UPDATE SET
       is_group = excluded.is_group,
       last_log_id = CASE
         WHEN excluded.last_at > COALESCE(conversations.last_at, '')
           OR (excluded.last_at = conversations.last_at AND excluded.last_log_id >= conversations.last_log_id)
         THEN excluded.last_log_id
         ELSE conversations.last_log_id
       END,
       last_inbound_id = CASE
         WHEN excluded.last_inbound_id > 0
           AND (
             excluded.last_inbound_at > COALESCE(conversations.last_inbound_at, '')
             OR (excluded.last_inbound_at = conversations.last_inbound_at AND excluded.last_inbound_id > conversations.last_inbound_id)
           )
         THEN excluded.last_inbound_id
         ELSE conversations.last_inbound_id
       END,
       last_inbound_at = CASE
         WHEN excluded.last_inbound_id > 0
           AND (
             excluded.last_inbound_at > COALESCE(conversations.last_inbound_at, '')
             OR (excluded.last_inbound_at = conversations.last_inbound_at AND excluded.last_inbound_id > conversations.last_inbound_id)
           )
         THEN excluded.last_inbound_at
         ELSE conversations.last_inbound_at
       END,
       last_message = CASE
         WHEN excluded.last_at > COALESCE(conversations.last_at, '')
           OR (excluded.last_at = conversations.last_at AND excluded.last_log_id >= conversations.last_log_id)
         THEN excluded.last_message
         ELSE conversations.last_message
       END,
       last_direction = CASE
         WHEN excluded.last_at > COALESCE(conversations.last_at, '')
           OR (excluded.last_at = conversations.last_at AND excluded.last_log_id >= conversations.last_log_id)
         THEN excluded.last_direction
         ELSE conversations.last_direction
       END,
       last_status = CASE
         WHEN excluded.last_at > COALESCE(conversations.last_at, '')
           OR (excluded.last_at = conversations.last_at AND excluded.last_log_id >= conversations.last_log_id)
         THEN excluded.last_status
         ELSE conversations.last_status
       END,
       last_at = CASE
         WHEN excluded.last_at > COALESCE(conversations.last_at, '')
           OR (excluded.last_at = conversations.last_at AND excluded.last_log_id >= conversations.last_log_id)
         THEN excluded.last_at
         ELSE conversations.last_at
       END,
       message_count = conversations.message_count + 1,
       first_unanswered_in_at = CASE
         WHEN @is_history_sync = 1 THEN conversations.first_unanswered_in_at
         WHEN @clear_sla = 1 THEN NULL
         WHEN @is_inbound = 1 THEN COALESCE(conversations.first_unanswered_in_at, excluded.last_at)
         ELSE conversations.first_unanswered_in_at
       END,
       updated_at = datetime('now')`
  ).run({
    session_id: sid,
    peer_key: peer,
    is_group: isGroup,
    id,
    in_id: isInbound ? id : 0,
    in_at: isInbound ? createdAt : null,
    content: logRow.content || '',
    direction: logRow.direction || 'outbound',
    status: logRow.status || 'queued',
    created_at: createdAt,
    init_sla_at: isInbound && !isHistorySync ? createdAt : null,
    clear_sla: clearSla ? 1 : 0,
    is_inbound: isInbound ? 1 : 0,
    is_history_sync: isHistorySync ? 1 : 0,
  });
}

function syncTouchedCampaignCounters(db, touchedCampaignIds) {
  if (!touchedCampaignIds || touchedCampaignIds.size === 0) return;
  const aggStmt = db.prepare(
    `WITH target_batch AS (
       SELECT COALESCE(
         NULLIF(c.active_batch_id, ''),
         (
           SELECT r2.batch_id
           FROM scheduled_campaign_runs r2
           WHERE r2.campaign_id = c.id AND r2.batch_id IS NOT NULL AND r2.batch_id != ''
           ORDER BY r2.id DESC LIMIT 1
         )
       ) AS batch_id
       FROM scheduled_campaigns c
       WHERE c.id = ?
     )
     SELECT
       SUM(CASE WHEN COALESCE(ml.status, r.status) IN ('delivered', 'read', 'played') THEN 1 ELSE 0 END) AS delivered_cnt,
       SUM(CASE WHEN COALESCE(ml.status, r.status) IN ('read', 'played') THEN 1 ELSE 0 END) AS read_cnt,
       SUM(CASE WHEN COALESCE(ml.status, r.status) = 'failed' THEN 1 ELSE 0 END) AS failed_cnt,
       SUM(CASE WHEN COALESCE(ml.status, r.status) IN ('queued', 'processing') THEN 1 ELSE 0 END) AS pending_cnt,
       COUNT(*) AS total_cnt
     FROM scheduled_campaign_runs r
     LEFT JOIN message_logs ml ON ml.id = r.log_id
     CROSS JOIN target_batch tb
     WHERE r.campaign_id = ?
       AND (tb.batch_id IS NULL OR r.batch_id = tb.batch_id)`
  );
  const updateCampStmt = db.prepare(
    `UPDATE scheduled_campaigns
     SET delivered_count = ?, read_count = ?, failed_count = ?, delivery_state = ?, updated_at = datetime('now')
     WHERE id = ?`
  );
  for (const campId of touchedCampaignIds) {
    const agg = aggStmt.get(campId, campId);
    const pendingCnt = Number(agg?.pending_cnt || 0);
    const failedCnt = Number(agg?.failed_cnt || 0);
    const deliveredCnt = Number(agg?.delivered_cnt || 0);
    const readCnt = Number(agg?.read_cnt || 0);
    const totalCnt = Number(agg?.total_cnt || 0);
    let deliveryState = 'in_progress';
    if (pendingCnt === 0 && totalCnt > 0) {
      if (failedCnt === totalCnt) deliveryState = 'failed';
      else if (failedCnt > 0) deliveryState = 'partial';
      else deliveryState = 'completed';
    }
    updateCampStmt.run(deliveredCnt, readCnt, failedCnt, deliveryState, campId);
  }
  if (typeof core.notifyCampaignsTouched === 'function') {
    core.notifyCampaignsTouched(touchedCampaignIds);
  }
}

function syncCampaignRunsFromLog(db, logId, nextStatus, errorMessage = null) {
  const cleanLogId = Number(logId || 0);
  if (!cleanLogId || !nextStatus) return;
  try {
    const affected = db
      .prepare('SELECT id, campaign_id, batch_id, status FROM scheduled_campaign_runs WHERE log_id = ?')
      .all(cleanLogId);
    if (!affected || affected.length === 0) return;
    db.prepare(
      `UPDATE scheduled_campaign_runs
       SET status = ?, error_message = COALESCE(?, error_message), updated_at = datetime('now')
       WHERE log_id = ?`
    ).run(String(nextStatus), errorMessage || null, cleanLogId);

    const touchedCampaigns = new Set(affected.map((r) => Number(r.campaign_id)).filter(Boolean));
    syncTouchedCampaignCounters(db, touchedCampaigns);
  } catch {
    // Non-fatal if migration tables not present yet.
  }
}

function syncCampaignRunsFromLogList(db, logIds = [], nextStatus, errorMessage = null) {
  if (!Array.isArray(logIds) || logIds.length === 0 || !nextStatus) return;
  try {
    const touchedCampaigns = new Set();
    for (let i = 0; i < logIds.length; i += 200) {
      const chunk = logIds.slice(i, i + 200).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(`SELECT DISTINCT campaign_id FROM scheduled_campaign_runs WHERE log_id IN (${placeholders})`)
        .all(...chunk);
      if (rows.length === 0) continue;
      rows.forEach((r) => {
        if (r.campaign_id) touchedCampaigns.add(Number(r.campaign_id));
      });
      db.prepare(
        `UPDATE scheduled_campaign_runs
         SET status = ?, error_message = COALESCE(?, error_message), updated_at = datetime('now')
         WHERE log_id IN (${placeholders})`
      ).run(String(nextStatus), errorMessage || null, ...chunk);
    }
    syncTouchedCampaignCounters(db, touchedCampaigns);
  } catch {
    // Non-fatal if migration tables not present yet.
  }
}

function hydrateMessageLog(row) {
  if (!row) return null;
  const media_items = hydrateMediaItems(row, 'media_url', 'media_mime', 'media_filename');
  const reactions = parseJsonSafe(row.reactions_json || '[]', []);
  const media_ids = parseJsonSafe(row.media_ids_json || '[]', []);
  const poll_options = normalizePollOptionsList(parseJsonSafe(row.poll_options_json || '[]', []));
  const send_options = row.send_options_json ? parseJsonSafe(row.send_options_json, null) : null;
  return {
    ...row,
    media_items,
    media_count: media_items.length,
    reactions: Array.isArray(reactions) ? reactions : [],
    media_ids: Array.isArray(media_ids) ? media_ids : [],
    poll_options,
    send_options: send_options && typeof send_options === 'object' ? send_options : null,
    is_revoked: Boolean(row.is_revoked),
    is_starred: Boolean(row.is_starred),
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
  source_channel = null,
  api_key_prefix = null,
  idempotency_key = null,
  quoted_message_id = null,
  poll_options = [],
  send_options = null,
}) {
  if (isDisallowedPrivateLogPayload({ direction, triggered_by, source_channel })) {
    return null;
  }
  const db = getDb();
  const peer_key = canonicalPeerKey(target_number);
  const cleanItems = Array.isArray(media_items) ? media_items : [];
  const cleanPollOptions = normalizePollOptionsList(poll_options);
  const serializedSendOptions =
    send_options && typeof send_options === 'object' ? JSON.stringify(send_options) : null;
  const stmt = db.prepare(`
    INSERT INTO message_logs (
      session_id, direction, target_number, peer_key, sender_jid,
      message_type, content, media_url, media_mime, media_filename, media_items_json,
      status, error_message, job_id, wa_message_id, triggered_by, source_channel, api_key_prefix,
      idempotency_key, quoted_message_id, poll_options_json, send_options_json
    )
    VALUES (
      @session_id, @direction, @target_number, @peer_key, @sender_jid,
      @message_type, @content, @media_url, @media_mime, @media_filename, @media_items_json,
      @status, @error_message, @job_id, @wa_message_id, @triggered_by, @source_channel, @api_key_prefix,
      @idempotency_key, @quoted_message_id, @poll_options_json, @send_options_json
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
    source_channel: source_channel ? String(source_channel).trim() : null,
    api_key_prefix: api_key_prefix ? String(api_key_prefix).trim() : null,
    idempotency_key: idempotency_key ? String(idempotency_key).trim() : null,
    quoted_message_id: quoted_message_id ? String(quoted_message_id).trim() : null,
    poll_options_json: JSON.stringify(cleanPollOptions),
    send_options_json: serializedSendOptions,
  });
  const createdRow = db.prepare('SELECT * FROM message_logs WHERE id = ?').get(info.lastInsertRowid);
  upsertConversationOnMessage(db, createdRow);
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(createdRow);
}


function createMessageLogsBulk(entries = []) {
  const db = getDb();
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const allowedEntries = entries.filter((e) => e && !isDisallowedPrivateLogPayload(e));
  if (allowedEntries.length === 0) return [];
  const nowUtc = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const stmt = db.prepare(`
    INSERT INTO message_logs (
      session_id, direction, target_number, peer_key, sender_jid,
      message_type, content, media_url, media_mime, media_filename, media_items_json,
      status, error_message, job_id, wa_message_id, triggered_by, source_channel, api_key_prefix,
      idempotency_key, quoted_message_id, poll_options_json, send_options_json,
      created_at, updated_at
    )
    VALUES (
      @session_id, @direction, @target_number, @peer_key, @sender_jid,
      @message_type, @content, @media_url, @media_mime, @media_filename, @media_items_json,
      @status, @error_message, @job_id, @wa_message_id, @triggered_by, @source_channel, @api_key_prefix,
      @idempotency_key, @quoted_message_id, @poll_options_json, @send_options_json,
      @created_at, @updated_at
    )
  `);
  const inserted = [];
  const tx = db.transaction(() => {
    for (const e of allowedEntries) {
      const targetNum = String(e.target_number || '');
      const cleanItems = Array.isArray(e.media_items) ? e.media_items : [];
      const cleanPollOptions = normalizePollOptionsList(e.poll_options);
      const serializedSendOptions =
        e.send_options && typeof e.send_options === 'object' ? JSON.stringify(e.send_options) : null;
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
        source_channel: e.source_channel ? String(e.source_channel).trim() : null,
        api_key_prefix: e.api_key_prefix ? String(e.api_key_prefix).trim() : null,
        idempotency_key: e.idempotency_key ? String(e.idempotency_key).trim() : null,
        quoted_message_id: e.quoted_message_id ? String(e.quoted_message_id).trim() : null,
        poll_options_json: JSON.stringify(cleanPollOptions),
        send_options_json: serializedSendOptions,
        created_at: e.created_at || nowUtc,
        updated_at: e.updated_at || nowUtc,
      };
      const info = stmt.run(rowData);
      const insertedRow = { id: Number(info.lastInsertRowid), ...rowData };
      upsertConversationOnMessage(db, insertedRow);
      inserted.push(hydrateMessageLog(insertedRow));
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
  const updatedRow = db.prepare('SELECT * FROM message_logs WHERE id = ?').get(id) || null;
  if (updatedRow && fields.status !== undefined) {
    if (updatedRow.peer_key) {
      db.prepare(
        `UPDATE conversations
         SET last_status = ?, updated_at = datetime('now')
         WHERE session_id = ? AND peer_key = ? AND last_log_id = ?`
      ).run(updatedRow.status, updatedRow.session_id, updatedRow.peer_key, updatedRow.id);
    }
    syncCampaignRunsFromLog(db, updatedRow.id, updatedRow.status, updatedRow.error_message);
  }
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(updatedRow);
}


function updateMessageLogMedia(id, { media_url, media_mime, media_filename, media_items, content } = {}) {
  if (!id || !isDbOpen()) return null;
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };

  if (media_url !== undefined) {
    sets.push('media_url = @media_url');
    params.media_url = media_url;
  }
  if (media_mime !== undefined) {
    sets.push('media_mime = @media_mime');
    params.media_mime = media_mime;
  }
  if (media_filename !== undefined) {
    sets.push('media_filename = @media_filename');
    params.media_filename = media_filename;
  }
  if (Array.isArray(media_items)) {
    sets.push('media_items_json = @media_items_json');
    params.media_items_json = JSON.stringify(media_items);
  }
  if (content !== undefined) {
    sets.push('content = @content');
    params.content = String(content);
  }

  if (sets.length <= 1) {
    return getMessageLogById(id);
  }

  db.prepare(`UPDATE message_logs SET ${sets.join(', ')} WHERE id = @id`).run(params);
  const updatedRow = db.prepare('SELECT * FROM message_logs WHERE id = ?').get(Number(id)) || null;
  if (updatedRow && content !== undefined && updatedRow.peer_key) {
    db.prepare(
      `UPDATE conversations
       SET last_message = ?, updated_at = datetime('now')
       WHERE session_id = ? AND peer_key = ? AND last_log_id = ?`
    ).run(String(updatedRow.content || '').slice(0, 4000), updatedRow.session_id, updatedRow.peer_key, updatedRow.id);
  }
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(updatedRow);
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
  if (sessionId) {
    const sid = String(sessionId);
    const exact =
      db
        .prepare('SELECT * FROM message_logs WHERE session_id = ? AND wa_message_id = ? ORDER BY id DESC LIMIT 1')
        .get(sid, cleanWaId) || null;
    if (exact) return exact;
    const mediaPat = `%${escapeLikePattern(cleanWaId)}%`;
    return (
      db
        .prepare(
          `SELECT * FROM message_logs
           WHERE session_id = ? AND media_ids_json LIKE ? ESCAPE '\\'
           ORDER BY id DESC LIMIT 1`
        )
        .get(sid, mediaPat) || null
    );
  }
  const exactGlobal =
    db.prepare('SELECT * FROM message_logs WHERE wa_message_id = ? ORDER BY id DESC LIMIT 1').get(cleanWaId) || null;
  if (exactGlobal) return exactGlobal;
  const mediaPat = `%${escapeLikePattern(cleanWaId)}%`;
  return (
    db
      .prepare(
        `SELECT * FROM message_logs
         WHERE media_ids_json LIKE ? ESCAPE '\\'
         ORDER BY id DESC LIMIT 1`
      )
      .get(mediaPat) || null
  );
}


function updateMessageLogByWaId(waMessageId, status, sessionId = null, errorMessage = null) {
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
     SET status = ?, error_message = COALESCE(?, error_message), updated_at = datetime('now')
     WHERE id = ?`
  ).run(status, errorMessage || null, existing.id);
  const updatedRow = db.prepare('SELECT * FROM message_logs WHERE id = ?').get(existing.id) || null;
  if (updatedRow) {
    if (updatedRow.peer_key) {
      db.prepare(
        `UPDATE conversations
         SET last_status = ?, updated_at = datetime('now')
         WHERE session_id = ? AND peer_key = ? AND last_log_id = ?`
      ).run(updatedRow.status, updatedRow.session_id, updatedRow.peer_key, updatedRow.id);
    }
    syncCampaignRunsFromLog(db, updatedRow.id, updatedRow.status, updatedRow.error_message);
  }
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(updatedRow);
}


function updateMessageLogMedia(id, { media_url, media_mime, media_filename, media_items, content } = {}) {
  if (!id || !isDbOpen()) return null;
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };

  if (media_url !== undefined) {
    sets.push('media_url = @media_url');
    params.media_url = media_url;
  }
  if (media_mime !== undefined) {
    sets.push('media_mime = @media_mime');
    params.media_mime = media_mime;
  }
  if (media_filename !== undefined) {
    sets.push('media_filename = @media_filename');
    params.media_filename = media_filename;
  }
  if (Array.isArray(media_items)) {
    sets.push('media_items_json = @media_items_json');
    params.media_items_json = JSON.stringify(media_items);
  }
  if (content !== undefined) {
    sets.push('content = @content');
    params.content = String(content);
  }

  if (sets.length <= 1) {
    return getMessageLogById(id);
  }

  db.prepare(`UPDATE message_logs SET ${sets.join(', ')} WHERE id = @id`).run(params);
  const updatedRow = db.prepare('SELECT * FROM message_logs WHERE id = ?').get(Number(id)) || null;
  if (updatedRow && content !== undefined && updatedRow.peer_key) {
    db.prepare(
      `UPDATE conversations
       SET last_message = ?, updated_at = datetime('now')
       WHERE session_id = ? AND peer_key = ? AND last_log_id = ?`
    ).run(String(updatedRow.content || '').slice(0, 4000), updatedRow.session_id, updatedRow.peer_key, updatedRow.id);
  }
  invalidateGatewaySummaryStatsCache();
  return hydrateMessageLog(updatedRow);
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
  const cleanText = String(newContent ?? '');
  db.prepare(
    "UPDATE message_logs SET content = ?, edited_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
  ).run(cleanText, row.id);
  if (row.peer_key) {
    db.prepare(
      `UPDATE conversations
       SET last_message = ?, updated_at = datetime('now')
       WHERE session_id = ? AND peer_key = ? AND last_log_id = ?`
    ).run(cleanText.slice(0, 4000), row.session_id, row.peer_key, row.id);
  }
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
  const clauses = [buildAppOutboundHistoryClause()];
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
    const cleanDir = String(direction).trim().toLowerCase();
    if (cleanDir !== 'outbound') return [];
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
  const appOutboundWhere = buildAppOutboundHistoryClause();
  let logWhere = `WHERE ${appOutboundWhere}`;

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
    logWhere = `WHERE session_id IN (${placeholders.join(', ')}) AND ${appOutboundWhere}`;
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
         0 AS inboundLogs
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


function getMessageLogsByIds(ids = []) {
  const db = getDb();
  const cleanIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)));
  if (cleanIds.length === 0) return [];
  const out = [];
  for (let i = 0; i < cleanIds.length; i += 200) {
    const chunk = cleanIds.slice(i, i + 200);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT * FROM message_logs WHERE id IN (${ph})`).all(...chunk);
    for (const r of rows) out.push(hydrateMessageLog(r));
  }
  return out;
}


function buildMessageSearchSql(cleanQ, params, tableRef = 'message_logs', paramPrefix = 'q') {
  const ftsExpr = isFts5Available() ? buildFts5MatchExpr(cleanQ) : null;
  const normPeerExpr = `COALESCE(NULLIF(${tableRef}.peer_key, ''), ${tableRef}.target_number)`;
  const likeParam = `${paramPrefix}Like`;
  params[likeParam] = `%${escapeLikePattern(cleanQ.toLowerCase())}%`;

  const triggerOrPrefixMatch = `(LOWER(COALESCE(${tableRef}.triggered_by, '')) LIKE @${likeParam} ESCAPE '\\' OR LOWER(COALESCE(${tableRef}.api_key_prefix, '')) LIKE @${likeParam} ESCAPE '\\')`;
  const msgClause = ftsExpr
    ? (() => {
        params[`${paramPrefix}Fts`] = ftsExpr;
        return `(${tableRef}.id IN (SELECT rowid FROM message_logs_fts WHERE message_logs_fts MATCH @${paramPrefix}Fts) OR ${triggerOrPrefixMatch})`;
      })()
    : `(LOWER(COALESCE(${tableRef}.target_number, '')) LIKE @${likeParam} ESCAPE '\\' OR LOWER(COALESCE(${tableRef}.peer_key, '')) LIKE @${likeParam} ESCAPE '\\' OR LOWER(COALESCE(${tableRef}.sender_jid, '')) LIKE @${likeParam} ESCAPE '\\' OR LOWER(COALESCE(${tableRef}.content, '')) LIKE @${likeParam} ESCAPE '\\' OR LOWER(${tableRef}.session_id) LIKE @${likeParam} ESCAPE '\\' OR ${triggerOrPrefixMatch})`;

  const contactNameClause = `EXISTS (
    SELECT 1 FROM session_contacts sc
    WHERE sc.session_id = ${tableRef}.session_id
      AND sc.phone_number = ${normPeerExpr}
      AND LOWER(COALESCE(sc.name, '')) LIKE @${likeParam} ESCAPE '\\'
  )`;
  const groupNameClause = `EXISTS (
    SELECT 1 FROM session_groups sg
    WHERE sg.session_id = ${tableRef}.session_id
      AND sg.group_jid = ${normPeerExpr}
      AND LOWER(COALESCE(sg.name, '')) LIKE @${likeParam} ESCAPE '\\'
  )`;

  return `(${msgClause} OR ${contactNameClause} OR ${groupNameClause})`;
}


function buildMessageSourceClause(source, col) {
  const cleanSource = String(source || '').trim().toLowerCase();
  if (!cleanSource) return null;
  if (cleanSource === 'api') {
    return `${col('direction')} = 'outbound' AND (${col('source_channel')} = 'api' OR COALESCE(${col('triggered_by')}, '') LIKE 'apikey:%' OR ${col('triggered_by')} = 'master')`;
  }
  if (cleanSource === 'dashboard') {
    return `${col('direction')} = 'outbound' AND (${col('source_channel')} = 'dashboard' OR COALESCE(${col('triggered_by')}, '') LIKE 'user:%')`;
  }
  if (cleanSource === 'automation') {
    return `${col('direction')} = 'outbound' AND (${col('source_channel')} = 'automation' OR COALESCE(${col('triggered_by')}, '') LIKE 'autoreply:%' OR ${col('triggered_by')} = 'auto_reply' OR COALESCE(${col('triggered_by')}, '') LIKE 'flow:%' OR COALESCE(${col('triggered_by')}, '') LIKE 'schedule:%' OR COALESCE(${col('triggered_by')}, '') LIKE 'campaign:%' OR ${col('triggered_by')} IN ('call_auto_reject', 'call_auto_reply', 'forward'))`;
  }
  if (cleanSource === 'inbound' || cleanSource === 'history_sync' || cleanSource === 'phone_sync') {
    return '1 = 0';
  }
  return null;
}

function buildMessageLogFilterClause({
  session_id,
  session_ids,
  status,
  direction,
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
  includeContactNameSearch = false,
  tableRef = '',
} = {}) {
  const col = (name) => (tableRef ? `${tableRef}.${name}` : name);
  const clauses = [buildAppOutboundHistoryClause(tableRef)];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) {
      return { empty: true, whereSql: '', clauses: [], params };
    }
    const placeholders = session_ids.map((_, idx) => `@sid_${idx}`);
    session_ids.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    clauses.push(`${col('session_id')} IN (${placeholders.join(', ')})`);
  }
  if (session_id) {
    clauses.push(`${col('session_id')} = @session_id`);
    params.session_id = session_id;
  }
  if (status) {
    clauses.push(`${col('status')} = @status`);
    params.status = status;
  }
  if (direction) {
    const cleanDir = String(direction).trim().toLowerCase();
    if (cleanDir !== 'outbound') {
      clauses.push('1 = 0');
    } else {
      clauses.push(`${col('direction')} = @direction`);
      params.direction = cleanDir;
    }
  }
  const sourceClause = buildMessageSourceClause(source, col);
  if (sourceClause) {
    clauses.push(`(${sourceClause})`);
  }
  if (triggered_by && String(triggered_by).trim()) {
    clauses.push(`${col('triggered_by')} = @triggered_by`);
    params.triggered_by = String(triggered_by).trim();
  }
  if (q && String(q).trim()) {
    const cleanQ = String(q).trim();
    if (includeContactNameSearch) {
      clauses.push(buildMessageSearchSql(cleanQ, params, tableRef || 'message_logs', 'q'));
    } else {
      const ftsExpr = isFts5Available() ? buildFts5MatchExpr(cleanQ) : null;
      params.qTriggerLike = `%${escapeLikePattern(cleanQ.toLowerCase())}%`;
      const triggerOrPrefixMatch = `(LOWER(COALESCE(${col('triggered_by')}, '')) LIKE @qTriggerLike ESCAPE '\\' OR LOWER(COALESCE(${col('api_key_prefix')}, '')) LIKE @qTriggerLike ESCAPE '\\')`;
      if (ftsExpr) {
        clauses.push(`(${col('id')} IN (SELECT rowid FROM message_logs_fts WHERE message_logs_fts MATCH @qFts) OR ${triggerOrPrefixMatch})`);
        params.qFts = ftsExpr;
      } else {
        clauses.push(
          `(${col('target_number')} LIKE @q ESCAPE '\\' OR ${col('peer_key')} LIKE @q ESCAPE '\\' OR ${col('content')} LIKE @q ESCAPE '\\' OR ${col('session_id')} LIKE @q ESCAPE '\\' OR ${triggerOrPrefixMatch})`
        );
        params.q = `%${escapeLikePattern(cleanQ)}%`;
      }
    }
  }
  appendWibDateRangeClauses(clauses, params, col('created_at'), dateFrom, dateTo);

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { empty: false, whereSql, clauses, params };
}


function queryMessageLogs({
  session_id,
  session_ids,
  status,
  direction,
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const filter = buildMessageLogFilterClause({ session_id, session_ids, status, direction, source, triggered_by, q, dateFrom, dateTo });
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
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
  maxRows = 50000,
} = {}) {
  const db = getDb();
  const filter = buildMessageLogFilterClause({ session_id, session_ids, status, direction, source, triggered_by, q, dateFrom, dateTo });
  if (filter.empty) {
    return { total: 0, iterator: [].values() };
  }
  const safeMax = Math.min(Math.max(Math.floor(Number(maxRows) || 50000), 1), 200000);
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM message_logs ${filter.whereSql}`).get(filter.params).cnt;
  const iterator = db
    .prepare(
      `SELECT id, session_id, direction, target_number, sender_jid, message_type,
              content, status, triggered_by, source_channel, api_key_prefix, error_message, created_at
       FROM message_logs ${filter.whereSql}
       ORDER BY id DESC LIMIT @maxRows`
    )
    .iterate({ ...filter.params, maxRows: safeMax });
  return { total, maxRows: safeMax, iterator };
}


function markSessionQueuedLogsFailed(sessionId, reason = 'Dibatalkan dari antrean') {
  const db = getDb();
  const targetRows = db
    .prepare("SELECT id FROM message_logs WHERE session_id = ? AND status IN ('queued', 'processing')")
    .all(sessionId);
  const res = db
    .prepare(
      `UPDATE message_logs
       SET status = 'failed', error_message = ?, updated_at = datetime('now')
       WHERE session_id = ? AND status IN ('queued', 'processing')`
    )
    .run(reason, sessionId);
  db.prepare(
    "UPDATE conversations SET last_status = 'failed', updated_at = datetime('now') WHERE session_id = ? AND last_status IN ('queued', 'processing')"
  ).run(sessionId);
  syncCampaignRunsFromLogList(
    db,
    targetRows.map((r) => r.id),
    'failed',
    reason
  );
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
      db.prepare(
        `UPDATE conversations
         SET last_status = 'failed', updated_at = datetime('now')
         WHERE last_log_id IN (${placeholders})`
      ).run(...chunk);
    }
    syncCampaignRunsFromLogList(db, cleanIds, 'failed', reason);
  });
  tx();
  invalidateGatewaySummaryStatsCache();
  return changed;
}


function reconcileStrandedMemoryQueueLogs(reason = 'Server restart sebelum pesan di antrean memori sempat dikirim') {
  if (!isDbOpen()) return 0;
  const db = getDb();
  const stranded = db
    .prepare(
      `SELECT id FROM message_logs
       WHERE direction = 'outbound'
         AND status IN ('queued', 'processing')
         AND (job_id IS NULL OR job_id LIKE 'mem_%')`
    )
    .all();
  const res = db
    .prepare(
      `UPDATE message_logs
       SET status = 'failed', error_message = ?, updated_at = datetime('now')
       WHERE direction = 'outbound'
         AND status IN ('queued', 'processing')
         AND (job_id IS NULL OR job_id LIKE 'mem_%')`
    )
    .run(reason);
  for (const r of stranded) {
    syncCampaignRunsFromLog(db, r.id, 'failed', reason);
  }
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


function safeCountDeletedQuotaSince(db, sessionId, startUtc, endUtc = null) {
  try {
    if (endUtc) {
      const row = db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM deleted_outbound_quota_ledger WHERE session_id = ? AND created_at >= ? AND created_at < ?'
        )
        .get(sessionId, startUtc, endUtc);
      return Number(row?.cnt || 0);
    }
    const row = db
      .prepare(
        'SELECT COUNT(*) AS cnt FROM deleted_outbound_quota_ledger WHERE session_id = ? AND created_at >= ?'
      )
      .get(sessionId, startUtc);
    return Number(row?.cnt || 0);
  } catch {
    return 0;
  }
}

function safeAddDeletedQuotaBySessionMap(db, targetMap, startUtc, { endUtc = null, sessionId = null, sessionIds = null } = {}) {
  try {
    const clauses = ['created_at >= ?'];
    const bind = [startUtc];
    if (endUtc) {
      clauses.push('created_at < ?');
      bind.push(endUtc);
    }
    if (sessionId) {
      clauses.push('session_id = ?');
      bind.push(sessionId);
    } else if (Array.isArray(sessionIds)) {
      if (sessionIds.length === 0) return;
      clauses.push(`session_id IN (${sessionIds.map(() => '?').join(', ')})`);
      bind.push(...sessionIds);
    }
    const rows = db
      .prepare(`SELECT session_id, COUNT(*) AS cnt FROM deleted_outbound_quota_ledger WHERE ${clauses.join(' AND ')} GROUP BY session_id`)
      .all(...bind);
    for (const r of rows) {
      targetMap.set(r.session_id, Number(targetMap.get(r.session_id) || 0) + Number(r.cnt || 0));
    }
  } catch {
    // Ignore when ledger table is absent in legacy mocked schemas.
  }
}

function countTodayOutboundMessages(sessionId) {
  const db = getDb();
  const { startUtc, endUtc } = getWibTodayUtcBounds();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM message_logs
       WHERE session_id = ?
         AND ${buildAppOutboundHistoryClause()}
         AND status != 'failed'
         AND created_at >= ?
         AND created_at < ?`
    )
    .get(sessionId, startUtc, endUtc);
  return (row ? Number(row.cnt) : 0) + safeCountDeletedQuotaSince(db, sessionId, startUtc, endUtc);
}

function countThisHourOutboundMessages(sessionId, { excludeLogId = null } = {}) {
  if (!isDbOpen()) return { count: 0, oldestCreatedAt: null };
  const db = getDb();
  const hasExclude = excludeLogId !== null && excludeLogId !== undefined && Number.isFinite(Number(excludeLogId));
  const hourAgoUtc = new Date(Date.now() - 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  const sql = `SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest_created_at
       FROM message_logs
       WHERE session_id = ?
         AND ${buildAppOutboundHistoryClause()}
         AND status IN ('processing', 'sent', 'delivered', 'read', 'played')
         ${hasExclude ? 'AND id != ?' : ''}
         AND created_at >= ?`;
  const stmt = db.prepare(sql);
  const row = hasExclude ? stmt.get(sessionId, Number(excludeLogId), hourAgoUtc) : stmt.get(sessionId, hourAgoUtc);
  const deletedHourly = safeCountDeletedQuotaSince(db, sessionId, hourAgoUtc);
  return {
    count: (row ? Number(row.cnt || 0) : 0) + deletedHourly,
    oldestCreatedAt: row?.oldest_created_at || null,
  };
}


function reserveDailyQuotaAndInsertLogs({ sessionId, dailyLimit = 0, requestedCount = 1, entries = [] }) {
  const db = getDb();
  const effectiveCount =
    Array.isArray(entries) && entries.length > 0
      ? Math.max(Math.floor(Number(requestedCount) || 0), entries.length)
      : Math.max(0, Math.floor(Number(requestedCount) || 0));
  const tx = db.transaction(() => {
    const usedToday = countTodayOutboundMessages(sessionId);
    const limit = Number(dailyLimit || 0);
    if (limit > 0 && usedToday + effectiveCount > limit) {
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
      remaining: limit > 0 ? Math.max(0, limit - usedToday - effectiveCount) : null,
      inserted,
    };
  });
  return tx.immediate();
}


function querySessionConversations(
  sessionId,
  {
    q = '',
    page = 1,
    limit = 50,
    actorKey = null,
    unreadOnly = false,
    assignedFilter = 'all',
    currentUserId = null,
    ticketStatus = '',
    archived = 'exclude',
    slaFilter = '',
  } = {}
) {
  const db = getDb();
  const cleanQ = String(q || '').trim().toLowerCase();
  const cleanActor = actorKey ? String(actorKey).trim() : '';
  const onlyUnread = parseStrictBoolean(unreadOnly, false) === true;
  const cleanAssigned = String(assignedFilter || 'all').trim().toLowerCase();
  const cleanTicketStatus = String(ticketStatus || '').trim().toLowerCase();
  const cleanArchived = String(archived || 'exclude').trim().toLowerCase();
  const cleanSla = String(slaFilter || '').trim().toLowerCase();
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
    WITH conv_enriched AS (
      SELECT
        agg.peer_key AS peer,
        agg.message_count AS messageCount,
        agg.last_log_id AS max_id,
        agg.last_inbound_id AS lastInboundId,
        COALESCE(agg.last_message, '') AS lastMessage,
        agg.last_direction AS lastDirection,
        agg.last_status AS lastStatus,
        agg.last_at AS lastAt,
        agg.is_group AS isGroup,
        agg.first_unanswered_in_at AS firstUnansweredInAt,
        COALESCE(cm.human_handled_until, agg.human_handled_until) AS humanHandledUntil,
        COALESCE(
          CASE WHEN agg.is_group = 1 THEN g.name ELSE c.name END,
          ''
        ) AS name,
        COALESCE(c.is_opted_out, 0) AS isOptedOut,
        cm.assigned_user_id AS assignedUserId,
        COALESCE(au.username, '') AS assignedUsername,
        COALESCE(au.full_name, '') AS assignedFullName,
        COALESCE(cm.ticket_status, 'open') AS ticketStatus,
        COALESCE(cm.is_archived, 0) AS isArchived,
        COALESCE(cm.is_muted, 0) AS isMuted
      FROM conversations agg
      JOIN message_logs lm
        ON lm.id = agg.last_log_id AND ${buildAppOutboundHistoryClause('lm')}
      LEFT JOIN session_contacts c
        ON c.session_id = @session_id AND c.phone_number = agg.peer_key AND agg.is_group = 0
      LEFT JOIN session_groups g
        ON g.session_id = @session_id AND g.group_jid = agg.peer_key AND agg.is_group = 1
      LEFT JOIN inbox_conversations_meta cm
        ON cm.session_id = @session_id AND cm.peer_key = agg.peer_key
      LEFT JOIN users au
        ON au.id = cm.assigned_user_id
      ${unreadFilterJoin}
      WHERE agg.session_id = @session_id
        ${onlyUnread && cleanActor ? 'AND agg.last_inbound_id > COALESCE(r.last_read_log_id, 0)' : ''}
    )
  `;

  const outerClauses = [];
  if (cleanQ) {
    outerClauses.push(
      "(LOWER(peer) LIKE @qLike ESCAPE '\\' OR LOWER(name) LIKE @qLike ESCAPE '\\' OR LOWER(lastMessage) LIKE @qLike ESCAPE '\\')"
    );
  }
  if (cleanArchived === 'only') {
    outerClauses.push('isArchived = 1');
  } else if (cleanArchived !== 'all') {
    outerClauses.push('isArchived = 0');
  }
  if (['open', 'pending', 'resolved'].includes(cleanTicketStatus)) {
    outerClauses.push('ticketStatus = @ticketStatus');
    params.ticketStatus = cleanTicketStatus;
  }
  if (cleanSla === 'unanswered') {
    outerClauses.push('firstUnansweredInAt IS NOT NULL');
  } else if (cleanSla === 'unanswered_5m') {
    outerClauses.push("firstUnansweredInAt IS NOT NULL AND firstUnansweredInAt <= datetime('now', '-5 minutes')");
  } else if (cleanSla === 'overdue' || cleanSla === 'unanswered_15m') {
    outerClauses.push("firstUnansweredInAt IS NOT NULL AND firstUnansweredInAt <= datetime('now', '-15 minutes')");
  } else if (cleanSla === 'handoff') {
    outerClauses.push("humanHandledUntil IS NOT NULL AND humanHandledUntil > datetime('now')");
  }
  if (cleanAssigned === 'me') {
    if (currentUserId && Number.isInteger(Number(currentUserId))) {
      outerClauses.push('assignedUserId = @currentUserId');
      params.currentUserId = Number(currentUserId);
    } else {
      outerClauses.push('1 = 0');
    }
  } else if (cleanAssigned === 'unassigned') {
    outerClauses.push('assignedUserId IS NULL');
  } else if (/^\d+$/.test(cleanAssigned)) {
    outerClauses.push('assignedUserId = @assignedUserIdFilter');
    params.assignedUserIdFilter = Number(cleanAssigned);
  }

  const searchWhere = outerClauses.length > 0 ? `WHERE ${outerClauses.join(' AND ')}` : '';

  const total = db
    .prepare(`${baseCte} SELECT COUNT(*) AS cnt FROM conv_enriched ${searchWhere}`)
    .get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const unreadSelectCols = cleanActor
    ? `CASE
         WHEN p.lastInboundId > COALESCE(rs.last_read_log_id, 0) THEN (
           SELECT COUNT(*)
           FROM message_logs um
           WHERE um.session_id = @session_id
             AND um.direction = 'inbound'
             AND um.peer_key = p.peer
             AND um.id > COALESCE(rs.last_read_log_id, 0)
         )
         ELSE 0
       END AS unreadCount,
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
         SELECT peer, isGroup, name, isOptedOut, lastMessage, lastDirection, lastStatus, lastAt, messageCount, max_id,
                lastInboundId, firstUnansweredInAt, humanHandledUntil,
                assignedUserId, assignedUsername, assignedFullName, ticketStatus, isArchived, isMuted
         FROM conv_enriched
         ${searchWhere}
         ORDER BY max_id DESC
         LIMIT @limit OFFSET @offset
       )
       SELECT p.peer, p.isGroup, p.name, p.isOptedOut, p.lastMessage, p.lastDirection, p.lastStatus, p.lastAt, p.messageCount, p.max_id,
              p.firstUnansweredInAt, p.humanHandledUntil,
              CASE WHEN p.firstUnansweredInAt IS NOT NULL THEN MAX(0, CAST((julianday('now') - julianday(p.firstUnansweredInAt)) * 86400 AS INTEGER)) ELSE 0 END AS waitSeconds,
              p.assignedUserId, p.assignedUsername, p.assignedFullName, p.ticketStatus, p.isArchived, p.isMuted,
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
      firstUnansweredInAt: r.firstUnansweredInAt || null,
      waitSeconds: Number(r.waitSeconds || 0),
      humanHandledUntil: r.humanHandledUntil || null,
      assignedUserId: r.assignedUserId ? Number(r.assignedUserId) : null,
      assignedUsername: r.assignedUsername || null,
      assignedFullName: r.assignedFullName || null,
      ticketStatus: r.ticketStatus || 'open',
      isArchived: Boolean(r.isArchived),
      isMuted: Boolean(r.isMuted),
    }));

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function markAllInboxPeersRead({ actorKey, sessionId } = {}) {
  const db = getDb();
  if (!actorKey || !sessionId) return { updatedPeers: 0 };
  const res = db
    .prepare(
      `INSERT INTO inbox_read_state (actor_key, session_id, peer_key, last_read_log_id, updated_at)
       SELECT ?, session_id, peer_key, last_log_id, datetime('now')
       FROM conversations
       WHERE session_id = ? AND last_log_id > 0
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
  let convWhere = 'c.last_inbound_id > 0';
  if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) return {};
    const ph = sessionIds.map((_, idx) => `@sid_${idx}`);
    sessionIds.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    convWhere += ` AND c.session_id IN (${ph.join(', ')})`;
  }

  const rows = db
    .prepare(
      `SELECT c.session_id,
              COUNT(m.id) AS unread_messages,
              COUNT(DISTINCT c.peer_key) AS unread_peers
       FROM conversations c
       LEFT JOIN inbox_read_state r
         ON r.actor_key = @actor_key AND r.session_id = c.session_id AND r.peer_key = c.peer_key
       JOIN message_logs m
         ON m.session_id = c.session_id
        AND m.peer_key = c.peer_key
        AND ${buildAppOutboundHistoryClause('m')}
        AND m.direction = 'inbound'
        AND m.id > COALESCE(r.last_read_log_id, 0)
       WHERE ${convWhere}
         AND c.last_inbound_id > COALESCE(r.last_read_log_id, 0)
       GROUP BY c.session_id`
    )
    .all(params);

  const out = {};
  for (const row of rows) {
    const unreadMessages = Number(row.unread_messages || 0);
    const unreadPeers = Number(row.unread_peers || 0);
    if (unreadMessages <= 0) continue;
    out[row.session_id] = { unreadMessages, unreadPeers };
  }
  return out;
}


/**
 * Counts all message_logs rows accessible under the given session scope.
 */
function getTotalMessageCount(sessionIds = null) {
  if (!isDbOpen()) return 0;
  const db = getDb();
  const outboundClause = buildAppOutboundHistoryClause();
  if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) return 0;
    const ph = sessionIds.map(() => '?').join(', ');
    const row = db
      .prepare(`SELECT COUNT(*) AS cnt FROM message_logs WHERE session_id IN (${ph}) AND ${outboundClause}`)
      .get(...sessionIds);
    return Number(row?.cnt || 0);
  }
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM message_logs WHERE ${outboundClause}`).get();
  return Number(row?.cnt || 0);
}


function listSessionConversations(sessionId, { q = '', limit = 50 } = {}) {
  return querySessionConversations(sessionId, { q, page: 1, limit }).rows;
}


function upsertPollVote({
  session_id,
  parent_wa_message_id,
  voter_jid,
  selected_options = [],
  interacted_at_ts = null,
} = {}) {
  if (!session_id || !parent_wa_message_id || !voter_jid || !isDbOpen()) return null;
  const db = getDb();
  const cleanOptions = Array.isArray(selected_options)
    ? selected_options
        .map((opt) => {
          if (opt && typeof opt === 'object') {
            const name = opt.name !== undefined && opt.name !== null ? String(opt.name).trim() : '';
            const localId = opt.localId !== undefined ? Number(opt.localId) : undefined;
            return Number.isFinite(localId) ? { name, localId } : { name };
          }
          return { name: String(opt ?? '').trim() };
        })
        .filter((opt) => opt.name !== '' || opt.localId !== undefined)
    : [];
  const tsNum =
    interacted_at_ts !== null && interacted_at_ts !== undefined && Number.isFinite(Number(interacted_at_ts))
      ? Math.floor(Number(interacted_at_ts))
      : null;

  const existing = db
    .prepare(
      'SELECT id, interacted_at_ts FROM poll_votes WHERE session_id = ? AND parent_wa_message_id = ? AND voter_jid = ?'
    )
    .get(String(session_id), String(parent_wa_message_id), String(voter_jid));
  if (
    existing &&
    tsNum !== null &&
    existing.interacted_at_ts !== null &&
    Number(existing.interacted_at_ts) > tsNum
  ) {
    return existing;
  }

  db.prepare(
    `INSERT INTO poll_votes (
       session_id, parent_wa_message_id, voter_jid, selected_options_json, interacted_at_ts, updated_at
     )
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(session_id, parent_wa_message_id, voter_jid) DO UPDATE SET
       selected_options_json = excluded.selected_options_json,
       interacted_at_ts = COALESCE(excluded.interacted_at_ts, poll_votes.interacted_at_ts),
       updated_at = datetime('now')`
  ).run(
    String(session_id),
    String(parent_wa_message_id),
    String(voter_jid),
    JSON.stringify(cleanOptions),
    tsNum
  );
  return db
    .prepare(
      'SELECT * FROM poll_votes WHERE session_id = ? AND parent_wa_message_id = ? AND voter_jid = ?'
    )
    .get(String(session_id), String(parent_wa_message_id), String(voter_jid));
}


function getPollVotesMapForMessages(sessionId, pollRows = []) {
  const out = new Map();
  if (!sessionId || !Array.isArray(pollRows) || pollRows.length === 0 || !isDbOpen()) return out;
  const waIds = Array.from(
    new Set(pollRows.map((r) => String(r?.wa_message_id || '').trim()).filter(Boolean))
  );
  if (waIds.length === 0) return out;

  const db = getDb();
  const optionsByWaId = new Map();
  for (const r of pollRows) {
    if (r?.wa_message_id) {
      optionsByWaId.set(String(r.wa_message_id), Array.isArray(r.poll_options) ? r.poll_options : []);
    }
  }

  const votesByWaId = new Map();
  for (let i = 0; i < waIds.length; i += 200) {
    const chunk = waIds.slice(i, i + 200);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT parent_wa_message_id, voter_jid, selected_options_json, interacted_at_ts, updated_at
         FROM poll_votes
         WHERE session_id = ? AND parent_wa_message_id IN (${ph})
         ORDER BY id ASC`
      )
      .all(String(sessionId), ...chunk);
    for (const row of rows) {
      const pid = String(row.parent_wa_message_id);
      if (!votesByWaId.has(pid)) votesByWaId.set(pid, []);
      votesByWaId.get(pid).push(row);
    }
  }

  for (const waId of waIds) {
    const pollOptions = optionsByWaId.get(waId) || [];
    const voteRows = votesByWaId.get(waId) || [];
    const countsByOption = {};
    for (const optName of pollOptions) {
      countsByOption[optName] = 0;
    }

    let totalVoters = 0;
    let totalVotes = 0;
    const voters = [];

    for (const vr of voteRows) {
      const selected = parseJsonSafe(vr.selected_options_json || '[]', []);
      const cleanSelectedNames = [];
      if (Array.isArray(selected)) {
        for (const item of selected) {
          let label = '';
          if (typeof item === 'string') {
            label = item.trim();
          } else if (item && typeof item === 'object') {
            label = String(item.name || '').trim();
            if (!label && item.localId !== undefined && pollOptions[Number(item.localId)]) {
              label = pollOptions[Number(item.localId)];
            }
          }
          if (label) {
            cleanSelectedNames.push(label);
            countsByOption[label] = (countsByOption[label] || 0) + 1;
            totalVotes += 1;
          }
        }
      }
      if (cleanSelectedNames.length > 0) {
        totalVoters += 1;
      }
      voters.push({
        voter_jid: vr.voter_jid,
        selected_options: cleanSelectedNames,
        interacted_at_ts: vr.interacted_at_ts ?? null,
        updated_at: vr.updated_at,
      });
    }

    const optionTotals = Array.from(
      new Set([...pollOptions, ...Object.keys(countsByOption)])
    ).map((name) => ({
      name,
      count: countsByOption[name] || 0,
    }));

    out.set(waId, {
      totalVoters,
      totalVotes,
      countsByOption,
      options: optionTotals,
      voters,
    });
  }
  return out;
}


function queryConversationMessages(
  sessionId,
  rawPeer,
  { limit = 60, beforeId = null, q = '', starredOnly = false } = {}
) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!targetPeer) return { rows: [], hasMore: false, limit: 60, oldestId: null };

  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 60), 1), 200);
  const parsedBefore = beforeId ? Number(beforeId) : null;
  const hasBefore = Number.isInteger(parsedBefore) && parsedBefore > 0;
  const cleanQ = String(q || '').trim();
  const onlyStarred = parseStrictBoolean(starredOnly, false) === true;

  const whereParts = ['m.session_id = ?', 'm.peer_key = ?', buildAppOutboundHistoryClause('m')];
  const queryParams = [sessionId, targetPeer];
  if (hasBefore) {
    whereParts.push('m.id < ?');
    queryParams.push(parsedBefore);
  }
  if (onlyStarred) {
    whereParts.push('COALESCE(m.is_starred, 0) = 1');
  }
  if (cleanQ) {
    const qLike = `%${escapeLikePattern(cleanQ.toLowerCase())}%`;
    whereParts.push(
      "(LOWER(COALESCE(m.content, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(m.media_filename, '')) LIKE ? ESCAPE '\\')"
    );
    queryParams.push(qLike, qLike);
  }
  queryParams.push(safeLimit + 1);

  const rawRows = db
    .prepare(
      `SELECT m.*, qm.content AS quoted_preview
       FROM message_logs m
       LEFT JOIN message_logs qm
         ON m.quoted_message_id IS NOT NULL
         AND qm.session_id = m.session_id
         AND qm.wa_message_id = m.quoted_message_id
       WHERE ${whereParts.join(' AND ')}
       ORDER BY m.id DESC LIMIT ?`
    )
    .all(...queryParams);

  const hasMore = rawRows.length > safeLimit;
  const sliced = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
  const rows = sliced.reverse().map(hydrateMessageLog);
  const pollCandidates = rows.filter(
    (m) =>
      m.wa_message_id &&
      (m.message_type === 'poll' ||
        m.message_type === 'poll_creation' ||
        (Array.isArray(m.poll_options) && m.poll_options.length > 0))
  );
  if (pollCandidates.length > 0) {
    const votesMap = getPollVotesMapForMessages(sessionId, pollCandidates);
    for (const m of rows) {
      if (m.wa_message_id && votesMap.has(m.wa_message_id)) {
        m.poll_summary = votesMap.get(m.wa_message_id);
      }
    }
  }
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


function normalizeHistoryGroupScope(rawScope) {
  return String(rawScope || '').trim().toLowerCase() === 'peer' ? 'peer' : 'session_peer';
}


function attachPollSummariesAcrossSessions(rows) {
  const candidatesBySession = new Map();
  for (const m of rows) {
    const isPoll =
      m.wa_message_id &&
      (m.message_type === 'poll' ||
        m.message_type === 'poll_creation' ||
        (Array.isArray(m.poll_options) && m.poll_options.length > 0));
    if (!isPoll) continue;
    const sid = String(m.session_id || '');
    if (!sid) continue;
    if (!candidatesBySession.has(sid)) candidatesBySession.set(sid, []);
    candidatesBySession.get(sid).push(m);
  }
  for (const [sid, candidates] of candidatesBySession.entries()) {
    const votesMap = getPollVotesMapForMessages(sid, candidates);
    for (const m of candidates) {
      if (m.wa_message_id && votesMap.has(m.wa_message_id)) {
        m.poll_summary = votesMap.get(m.wa_message_id);
      }
    }
  }
}


function queryGroupedMessageLogs({
  session_id,
  session_ids,
  status,
  direction,
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
  groupScope = 'session_peer',
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const safeScope = normalizeHistoryGroupScope(groupScope);
  const filter = buildMessageLogFilterClause({
    session_id,
    session_ids,
    status,
    direction,
    source,
    triggered_by,
    q,
    dateFrom,
    dateTo,
    includeContactNameSearch: true,
    tableRef: 'message_logs',
  });
  if (filter.empty) {
    return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1, groupScope: safeScope };
  }

  const canUseConversationsFastPath =
    safeScope === 'session_peer' && !status && !direction && !source && !triggered_by && !q && !dateFrom && !dateTo;
  if (canUseConversationsFastPath) {
    const convClauses = ["c.peer_key IS NOT NULL AND c.peer_key != ''", buildAppOutboundHistoryClause('m')];
    const convParams = {};
    if (session_id) {
      convClauses.push('c.session_id = @session_id');
      convParams.session_id = session_id;
    } else if (Array.isArray(session_ids)) {
      if (session_ids.length === 0) {
        return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1, groupScope: safeScope };
      }
      const cleanSids = Array.from(new Set(session_ids.map((s) => String(s || '').trim()).filter(Boolean)));
      const ph = cleanSids.map((_, i) => `@sid_${i}`).join(', ');
      cleanSids.forEach((sid, i) => {
        convParams[`sid_${i}`] = sid;
      });
      convClauses.push(`c.session_id IN (${ph})`);
    }
    const convWhere = `WHERE ${convClauses.join(' AND ')}`;
    const convTotal = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM conversations c
           JOIN message_logs m ON m.id = c.last_log_id
           ${convWhere}`
        )
        .get(convParams)?.cnt || 0
    );
    if (convTotal > 0) {
      const pg = buildPaginationMeta(convTotal, page, limit, 200);
      const pagedConvs = db
        .prepare(
          `SELECT c.session_id, c.peer_key, c.is_group, c.last_log_id, c.message_count AS total_count,
                  m.direction AS last_direction, m.target_number AS last_target_number,
                  m.sender_jid AS last_sender_jid, m.message_type AS last_message_type,
                  m.content AS last_content, m.media_url AS last_media_url,
                  m.media_filename AS last_media_filename, m.media_items_json AS last_media_items_json,
                  m.status AS last_status, m.error_message AS last_error_message,
                  m.is_revoked AS last_is_revoked, m.created_at AS last_at,
                  COALESCE(
                    CASE WHEN c.is_group = 1 THEN COALESCE(NULLIF(sg.name, ''), '') ELSE COALESCE(NULLIF(sc.name, ''), '') END,
                    ''
                  ) AS display_name,
                  COALESCE(sc.is_opted_out, 0) AS is_opted_out
           FROM conversations c
           JOIN message_logs m ON m.id = c.last_log_id
           LEFT JOIN session_contacts sc
             ON sc.session_id = c.session_id AND sc.phone_number = c.peer_key AND c.is_group = 0
           LEFT JOIN session_groups sg
             ON sg.session_id = c.session_id AND sg.group_jid = c.peer_key AND c.is_group = 1
           ${convWhere}
           ORDER BY c.last_log_id DESC
           LIMIT @limit OFFSET @offset`
        )
        .all({ ...convParams, limit: pg.limit, offset: pg.offset });

      if (pagedConvs.length > 0) {
        const pairSql = pagedConvs.map(() => '(?, ?)').join(', ');
        const pairParams = [];
        for (const item of pagedConvs) pairParams.push(item.session_id, item.peer_key);
        const statsRows = db
          .prepare(
            `SELECT ml.session_id, COALESCE(NULLIF(ml.peer_key, ''), ml.target_number) AS norm_peer,
                    MIN(ml.id) AS first_log_id,
                    COUNT(*) AS total_count,
                    COALESCE(SUM(CASE WHEN ml.direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inbound_count,
                    COALESCE(SUM(CASE WHEN ml.direction = 'outbound' THEN 1 ELSE 0 END), 0) AS outbound_count,
                    COALESCE(SUM(CASE WHEN ml.status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count,
                    COALESCE(SUM(CASE WHEN ml.status IN ('queued', 'processing') THEN 1 ELSE 0 END), 0) AS queued_count,
                    COALESCE(SUM(CASE WHEN ml.direction = 'outbound' AND ml.status IN ('sent', 'delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS delivered_count
             FROM message_logs ml
             WHERE (ml.session_id, COALESCE(NULLIF(ml.peer_key, ''), ml.target_number)) IN (VALUES ${pairSql})
               AND ${buildAppOutboundHistoryClause('ml')}
             GROUP BY ml.session_id, norm_peer`
          )
          .all(...pairParams);
        const statsMap = new Map(statsRows.map((s) => [`${s.session_id}:${s.norm_peer}`, s]));

        const fastRows = pagedConvs.map((r) => {
          const st = statsMap.get(`${r.session_id}:${r.peer_key}`) || {};
          const lastItems = hydrateMediaItems({
            id: r.last_log_id,
            media_url: r.last_media_url,
            media_filename: r.last_media_filename,
            media_items_json: r.last_media_items_json,
          });
          return {
            peer_key: r.peer_key,
            is_group: Boolean(r.is_group),
            session_id: r.session_id,
            session_count: 1,
            sessions: [r.session_id],
            last_log_id: r.last_log_id,
            first_log_id: Number(st.first_log_id || r.last_log_id),
            total_count: Number(st.total_count ?? r.total_count ?? 1),
            inbound_count: Number(st.inbound_count || 0),
            outbound_count: Number(st.outbound_count || 0),
            failed_count: Number(st.failed_count || 0),
            queued_count: Number(st.queued_count || 0),
            delivered_count: Number(st.delivered_count || 0),
            last_direction: r.last_direction,
            last_target_number: r.last_target_number,
            last_sender_jid: r.last_sender_jid || null,
            last_message_type: r.last_message_type,
            last_content: r.last_content || '',
            last_media_url: r.last_media_url || null,
            last_media_filename: r.last_media_filename || null,
            last_media_items: lastItems,
            last_status: r.last_status,
            last_error_message: r.last_error_message || null,
            last_is_revoked: Boolean(r.last_is_revoked),
            last_at: r.last_at,
            display_name: r.display_name || '',
            is_opted_out: Boolean(r.is_opted_out),
          };
        });
        return {
          rows: fastRows,
          total: convTotal,
          page: pg.page,
          limit: pg.limit,
          totalPages: pg.totalPages,
          groupScope: safeScope,
        };
      }
    }
  }

  const normPeerExpr = "COALESCE(NULLIF(message_logs.peer_key, ''), message_logs.target_number)";
  const groupSelectSql =
    safeScope === 'peer'
      ? `
        '' AS group_session_id,
        norm_peer AS peer_key,
        COUNT(DISTINCT session_id) AS session_count,
        GROUP_CONCAT(DISTINCT session_id) AS sessions_csv
      `
      : `
        session_id AS group_session_id,
        norm_peer AS peer_key,
        1 AS session_count,
        session_id AS sessions_csv
      `;
  const groupBySql = safeScope === 'peer' ? 'GROUP BY norm_peer' : 'GROUP BY session_id, norm_peer';

  const baseCtes = `
    WITH filtered AS (
      SELECT
        message_logs.id,
        message_logs.session_id,
        message_logs.direction,
        message_logs.target_number,
        ${normPeerExpr} AS norm_peer,
        message_logs.status
      FROM message_logs
      ${filter.whereSql}
    ),
    grouped AS (
      SELECT
        ${groupSelectSql},
        MAX(id) AS last_log_id,
        MIN(id) AS first_log_id,
        COUNT(*) AS total_count,
        COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inbound_count,
        COALESCE(SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END), 0) AS outbound_count,
        COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_count,
        COALESCE(SUM(CASE WHEN status IN ('queued', 'processing') THEN 1 ELSE 0 END), 0) AS queued_count,
        COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('sent', 'delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS delivered_count
      FROM filtered
      ${groupBySql}
    )
  `;

  const totalRow = db.prepare(`${baseCtes} SELECT COUNT(*) AS cnt FROM grouped`).get(filter.params);
  const total = Number(totalRow?.cnt || 0);
  const pg = buildPaginationMeta(total, page, limit, 200);

  if (total === 0) {
    return {
      rows: [],
      total: 0,
      page: pg.page,
      limit: pg.limit,
      totalPages: pg.totalPages,
      groupScope: safeScope,
    };
  }

  const rawRows = db
    .prepare(
      `${baseCtes}
      SELECT
        g.peer_key,
        CASE WHEN g.peer_key LIKE '%@g.us' THEN 1 ELSE 0 END AS is_group,
        COALESCE(NULLIF(g.group_session_id, ''), m.session_id) AS session_id,
        g.session_count,
        g.sessions_csv,
        g.last_log_id,
        g.first_log_id,
        g.total_count,
        g.inbound_count,
        g.outbound_count,
        g.failed_count,
        g.queued_count,
        g.delivered_count,
        m.direction AS last_direction,
        m.target_number AS last_target_number,
        m.sender_jid AS last_sender_jid,
        m.message_type AS last_message_type,
        m.content AS last_content,
        m.media_url AS last_media_url,
        m.media_filename AS last_media_filename,
        m.media_items_json AS last_media_items_json,
        m.status AS last_status,
        m.error_message AS last_error_message,
        m.is_revoked AS last_is_revoked,
        m.created_at AS last_at,
        COALESCE(
          CASE
            WHEN g.peer_key LIKE '%@g.us' THEN COALESCE(NULLIF(sg.name, ''), '')
            ELSE COALESCE(
              NULLIF(sc.name, ''),
              CASE
                WHEN '${safeScope}' = 'peer' THEN (
                  SELECT sc2.name FROM session_contacts sc2
                  WHERE sc2.phone_number = g.peer_key AND COALESCE(sc2.name, '') != ''
                  ORDER BY sc2.updated_at DESC LIMIT 1
                )
                ELSE ''
              END,
              ''
            )
          END,
          ''
        ) AS display_name,
        COALESCE(sc.is_opted_out, 0) AS is_opted_out
      FROM grouped g
      JOIN message_logs m ON m.id = g.last_log_id
      LEFT JOIN session_contacts sc
        ON sc.session_id = m.session_id AND sc.phone_number = g.peer_key AND g.peer_key NOT LIKE '%@g.us'
      LEFT JOIN session_groups sg
        ON sg.session_id = m.session_id AND sg.group_jid = g.peer_key AND g.peer_key LIKE '%@g.us'
      ORDER BY g.last_log_id DESC
      LIMIT @limit OFFSET @offset`
    )
    .all({ ...filter.params, limit: pg.limit, offset: pg.offset });

  const rows = rawRows.map((r) => {
    const sessions = String(r.sessions_csv || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const lastItems = hydrateMediaItems({
      id: r.last_log_id,
      media_url: r.last_media_url,
      media_filename: r.last_media_filename,
      media_items_json: r.last_media_items_json,
    });
    return {
      peer_key: r.peer_key,
      is_group: Boolean(r.is_group),
      session_id: r.session_id,
      session_count: Number(r.session_count || sessions.length || 1),
      sessions,
      display_name: r.display_name || '',
      is_opted_out: Boolean(r.is_opted_out),
      last_log_id: Number(r.last_log_id),
      first_log_id: Number(r.first_log_id),
      total_count: Number(r.total_count || 0),
      inbound_count: Number(r.inbound_count || 0),
      outbound_count: Number(r.outbound_count || 0),
      failed_count: Number(r.failed_count || 0),
      queued_count: Number(r.queued_count || 0),
      delivered_count: Number(r.delivered_count || 0),
      last_direction: r.last_direction,
      last_target_number: r.last_target_number,
      last_sender_jid: r.last_sender_jid || null,
      last_message_type: r.last_message_type || 'text',
      last_content: r.last_content || '',
      last_media_count: lastItems.length,
      last_status: r.last_status,
      last_error_message: r.last_error_message || null,
      last_is_revoked: Boolean(r.last_is_revoked),
      last_at: r.last_at,
    };
  });

  return {
    rows,
    total: pg.total,
    page: pg.page,
    limit: pg.limit,
    totalPages: pg.totalPages,
    groupScope: safeScope,
  };
}


function queryGroupedPeerThread({
  session_id,
  session_ids,
  peerKey,
  groupScope = 'session_peer',
  status,
  direction,
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
  applyFilters = true,
  limit = 60,
  beforeId = null,
} = {}) {
  const db = getDb();
  const safeScope = normalizeHistoryGroupScope(groupScope);
  const rawPeer = String(peerKey || '').trim();
  const targetPeer = canonicalPeerKey(rawPeer);
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 60), 1), 200);

  if (!rawPeer && !targetPeer) {
    return {
      rows: [],
      hasMore: false,
      limit: safeLimit,
      oldestId: null,
      summary: null,
      peerInfo: null,
    };
  }

  // Always enforce RBAC boundaries even when applyFilters is false
  const scopeFilter = buildMessageLogFilterClause({
    session_id: safeScope === 'session_peer' ? session_id : session_id || undefined,
    session_ids,
    tableRef: 'm',
  });
  if (scopeFilter.empty) {
    return {
      rows: [],
      hasMore: false,
      limit: safeLimit,
      oldestId: null,
      summary: null,
      peerInfo: null,
    };
  }

  const baseClauses = [...scopeFilter.clauses];
  const baseParams = { ...scopeFilter.params };

  const effectivePeer = targetPeer || rawPeer;
  baseParams.targetPeer = effectivePeer;
  if (rawPeer && rawPeer !== effectivePeer) {
    baseParams.rawPeer = rawPeer;
    baseClauses.push(
      '(m.peer_key = @targetPeer OR (m.peer_key IS NULL AND m.target_number IN (@targetPeer, @rawPeer)))'
    );
  } else {
    baseClauses.push('(m.peer_key = @targetPeer OR (m.peer_key IS NULL AND m.target_number = @targetPeer))');
  }

  const unfilteredWhereSql = `WHERE ${baseClauses.join(' AND ')}`;
  const unfilteredStats = db
    .prepare(
      `SELECT
         COUNT(*) AS totalCount,
         COALESCE(SUM(CASE WHEN m.direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inboundCount,
         COALESCE(SUM(CASE WHEN m.direction = 'outbound' THEN 1 ELSE 0 END), 0) AS outboundCount,
         COALESCE(SUM(CASE WHEN m.status = 'failed' THEN 1 ELSE 0 END), 0) AS failedCount,
         COALESCE(SUM(CASE WHEN m.status IN ('queued', 'processing') THEN 1 ELSE 0 END), 0) AS queuedCount,
         MAX(m.session_id) AS latestSessionId,
         COUNT(DISTINCT m.session_id) AS sessionCount
       FROM message_logs m
       ${unfilteredWhereSql}`
    )
    .get(baseParams);

  const threadFilter = applyFilters
    ? buildMessageLogFilterClause({
        status,
        direction,
        source,
        triggered_by,
        q,
        dateFrom,
        dateTo,
        includeContactNameSearch: true,
        tableRef: 'm',
      })
    : { empty: false, clauses: [], params: {} };

  const activeClauses = [...baseClauses, ...threadFilter.clauses];
  const activeParams = { ...baseParams, ...threadFilter.params };
  const activeWhereSql = `WHERE ${activeClauses.join(' AND ')}`;

  const filteredStats = applyFilters && threadFilter.clauses.length > 0
    ? db
        .prepare(
          `SELECT
             COUNT(*) AS matchedCount,
             COALESCE(SUM(CASE WHEN m.direction = 'inbound' THEN 1 ELSE 0 END), 0) AS matchedInbound,
             COALESCE(SUM(CASE WHEN m.direction = 'outbound' THEN 1 ELSE 0 END), 0) AS matchedOutbound,
             COALESCE(SUM(CASE WHEN m.status = 'failed' THEN 1 ELSE 0 END), 0) AS matchedFailed
           FROM message_logs m
           ${activeWhereSql}`
        )
        .get(activeParams)
    : null;

  const parsedBefore = beforeId ? Number(beforeId) : null;
  const hasBefore = Number.isInteger(parsedBefore) && parsedBefore > 0;
  const fetchClauses = hasBefore ? [...activeClauses, 'm.id < @beforeId'] : activeClauses;
  const fetchParams = hasBefore
    ? { ...activeParams, beforeId: parsedBefore, fetchLimit: safeLimit + 1 }
    : { ...activeParams, fetchLimit: safeLimit + 1 };

  const rawRows = db
    .prepare(
      `SELECT m.*, qm.content AS quoted_preview
       FROM message_logs m
       LEFT JOIN message_logs qm
         ON m.quoted_message_id IS NOT NULL
         AND qm.session_id = m.session_id
         AND qm.wa_message_id = m.quoted_message_id
       WHERE ${fetchClauses.join(' AND ')}
       ORDER BY m.id DESC
       LIMIT @fetchLimit`
    )
    .all(fetchParams);

  const hasMore = rawRows.length > safeLimit;
  const sliced = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
  const rows = sliced.reverse().map(hydrateMessageLog);
  attachPollSummariesAcrossSessions(rows);

  const refSessionId = session_id || rows[rows.length - 1]?.session_id || unfilteredStats?.latestSessionId || '';
  const isGroup = effectivePeer.endsWith('@g.us');
  let displayName = '';
  let isOptedOut = false;

  if (refSessionId) {
    if (isGroup) {
      const grp = db
        .prepare('SELECT name FROM session_groups WHERE session_id = ? AND group_jid = ?')
        .get(refSessionId, effectivePeer);
      displayName = grp?.name || '';
    } else {
      const ct = db
        .prepare('SELECT name, is_opted_out FROM session_contacts WHERE session_id = ? AND phone_number = ?')
        .get(refSessionId, effectivePeer);
      displayName = ct?.name || '';
      isOptedOut = Boolean(ct?.is_opted_out);
    }
  }
  if (!displayName && safeScope === 'peer' && !isGroup) {
    const anyContact = db
      .prepare(
        "SELECT name FROM session_contacts WHERE phone_number = ? AND COALESCE(name, '') != '' ORDER BY updated_at DESC LIMIT 1"
      )
      .get(effectivePeer);
    displayName = anyContact?.name || '';
  }

  return {
    rows,
    hasMore,
    limit: safeLimit,
    oldestId: rows.length > 0 ? rows[0].id : null,
    peerInfo: {
      peer_key: effectivePeer,
      session_id: refSessionId || null,
      groupScope: safeScope,
      is_group: isGroup,
      display_name: displayName,
      is_opted_out: isOptedOut,
    },
    summary: {
      totalCount: Number(unfilteredStats?.totalCount || 0),
      inboundCount: Number(unfilteredStats?.inboundCount || 0),
      outboundCount: Number(unfilteredStats?.outboundCount || 0),
      failedCount: Number(unfilteredStats?.failedCount || 0),
      queuedCount: Number(unfilteredStats?.queuedCount || 0),
      sessionCount: Number(unfilteredStats?.sessionCount || (refSessionId ? 1 : 0)),
      matchedCount: filteredStats ? Number(filteredStats.matchedCount || 0) : Number(unfilteredStats?.totalCount || 0),
      hasActiveFilter: Boolean(applyFilters && threadFilter.clauses.length > 0),
      applyFilters: Boolean(applyFilters),
    },
  };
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
         0 AS inbound
       FROM message_logs
       WHERE created_at >= @startUtc AND ${buildAppOutboundHistoryClause()} ${sessionClause}
       GROUP BY date(created_at, '+7 hours')
       ORDER BY day ASC`
    )
    .all(params);
}


const ANALYTICS_CACHE_TTL_MS = 15000;

function getMessageAnalytics({ sessionId = null, sessionIds = null, days = 7 } = {}) {
  const db = getDb();
  const safeDays = Math.min(Math.max(Math.floor(Number(days) || 7), 1), 90);
  const cacheKey = `${sessionId || ''}|${Array.isArray(sessionIds) ? [...sessionIds].sort().join(',') : 'all'}|${safeDays}`;
  const cached = core.state.analyticsCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < ANALYTICS_CACHE_TTL_MS) {
    return cached.data;
  }
  const { startMs, startUtc: todayStartUtc } = getWibTodayUtcBounds();
  const rangeStartUtc = new Date(startMs - (safeDays - 1) * 86400_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
  const hourAgoUtc = new Date(Date.now() - 3600_000).toISOString().slice(0, 19).replace('T', ' ');

  const params = { startUtc: rangeStartUtc, todayStartUtc, hourAgoUtc };
  let msgScopeSql = '';
  let arScopeSql = '';
  let sessScopeSql = '';

  const buildEmptyDailyChart = () => {
    const out = [];
    for (let i = 0; i < safeDays; i += 1) {
      const dayMs = startMs - (safeDays - 1 - i) * 86400_000;
      const dayStr = new Date(dayMs + 7 * 3600_000).toISOString().slice(0, 10);
      out.push({ day: dayStr, sent: 0, inbound: 0, failed: 0, total: 0 });
    }
    return out;
  };

  let convScopeSql = '';
  let metaScopeSql = '';
  if (sessionId) {
    params.session_id = sessionId;
    msgScopeSql = 'AND session_id = @session_id';
    arScopeSql = 'AND ar.session_id = @session_id';
    sessScopeSql = 'WHERE s.session_id = @session_id';
    convScopeSql = 'AND c.session_id = @session_id';
    metaScopeSql = 'AND cm.session_id = @session_id';
  } else if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) {
      return {
        days: safeDays,
        funnel: { totalOutbound: 0, queued: 0, sent: 0, delivered: 0, read: 0, played: 0, failed: 0, totalInbound: 0, autoRepliesTriggered: 0 },
        dailyChart: buildEmptyDailyChart(),
        hourlyWib: Array.from({ length: 24 }, (_, h) => ({ hour: String(h).padStart(2, '0'), outbound: 0, inbound: 0, total: 0 })),
        topAutoReplies: [],
        sessionQuotas: [],
        operatorSla: {
          avgFirstResponseSec: null,
          answeredCount: 0,
          unansweredCount: 0,
          overdueOpenCount: 0,
          operators: [],
        },
      };
    }
    const ph = sessionIds.map((_, idx) => `@sid_${idx}`);
    sessionIds.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    const inSql = ph.join(', ');
    msgScopeSql = `AND session_id IN (${inSql})`;
    arScopeSql = `AND ar.session_id IN (${inSql})`;
    sessScopeSql = `WHERE s.session_id IN (${inSql})`;
    convScopeSql = `AND c.session_id IN (${inSql})`;
    metaScopeSql = `AND cm.session_id IN (${inSql})`;
  }

  const appOutboundWhere = buildAppOutboundHistoryClause();
  const funnelRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END), 0) AS totalOutbound,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('queued', 'processing') THEN 1 ELSE 0 END), 0) AS queued,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('sent', 'delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS sent,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS delivered,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'read' THEN 1 ELSE 0 END), 0) AS read_count,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'played' THEN 1 ELSE 0 END), 0) AS played,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
         0 AS totalInbound,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND (triggered_by = 'auto_reply' OR triggered_by LIKE 'autoreply:%') THEN 1 ELSE 0 END), 0) AS autoRepliesTriggered
       FROM message_logs
       WHERE created_at >= @startUtc AND ${appOutboundWhere} ${msgScopeSql}`
    )
    .get(params);

  const dailyRows = db
    .prepare(
      `SELECT
         date(created_at, '+7 hours') AS day,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status IN ('sent', 'delivered', 'read', 'played') THEN 1 ELSE 0 END), 0) AS sent,
         COALESCE(SUM(CASE WHEN direction = 'outbound' AND status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
         0 AS inbound
       FROM message_logs
       WHERE created_at >= @startUtc AND ${appOutboundWhere} ${msgScopeSql}
       GROUP BY date(created_at, '+7 hours')
       ORDER BY day ASC`
    )
    .all(params);
  const dailyMap = new Map(dailyRows.map((r) => [String(r.day), r]));
  const dailyChart = buildEmptyDailyChart().map((slot) => {
    const hit = dailyMap.get(slot.day);
    if (!hit) return slot;
    const sent = Number(hit.sent || 0);
    const inbound = Number(hit.inbound || 0);
    const failed = Number(hit.failed || 0);
    return {
      day: slot.day,
      sent,
      inbound,
      failed,
      total: sent + inbound + failed,
    };
  });

  const hourlyRows = db
    .prepare(
      `SELECT
         CAST(strftime('%H', datetime(created_at, '+7 hours')) AS INTEGER) AS hour_wib,
         COALESCE(SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END), 0) AS outbound,
         COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inbound
       FROM message_logs
       WHERE created_at >= @startUtc AND ${appOutboundWhere} ${msgScopeSql}
       GROUP BY hour_wib
       ORDER BY hour_wib ASC`
    )
    .all(params);
  const hourMap = new Map(hourlyRows.map((r) => [Number(r.hour_wib), r]));
  const hourlyWib = Array.from({ length: 24 }, (_, h) => {
    const item = hourMap.get(h);
    const out = Number(item?.outbound || 0);
    const inb = Number(item?.inbound || 0);
    return {
      hour: String(h).padStart(2, '0'),
      outbound: out,
      inbound: inb,
      total: out + inb,
    };
  });

  const topAutoReplies = db
    .prepare(
      `SELECT ar.id, ar.session_id, ar.keyword, ar.match_type, ar.hit_count, ar.is_fallback, ar.is_active
       FROM auto_replies ar
       WHERE 1 = 1 ${arScopeSql}
       ORDER BY ar.hit_count DESC, ar.id DESC
       LIMIT 10`
    )
    .all(params)
    .map((r) => ({
      ...r,
      hit_count: Number(r.hit_count || 0),
      is_fallback: Boolean(r.is_fallback),
      is_active: Boolean(r.is_active),
    }));

  const { computeSessionWarmupLimit, getSessionEffectiveDailyLimit } = require('./sessions');
  const sessionRows = db
    .prepare(`SELECT * FROM sessions s ${sessScopeSql} ORDER BY s.session_id ASC`)
    .all(params);
  const sentTodayMap = new Map(
    db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM message_logs
         WHERE ${appOutboundWhere} AND status IN ('queued', 'processing', 'sent', 'delivered', 'read', 'played')
           AND created_at >= @todayStartUtc ${msgScopeSql}
         GROUP BY session_id`
      )
      .all(params)
      .map((r) => [r.session_id, Number(r.cnt || 0)])
  );
  const sentHourMap = new Map(
    db
      .prepare(
        `SELECT session_id, COUNT(*) AS cnt
         FROM message_logs
         WHERE ${appOutboundWhere} AND status IN ('processing', 'sent', 'delivered', 'read', 'played')
           AND created_at >= @hourAgoUtc ${msgScopeSql}
         GROUP BY session_id`
      )
      .all(params)
      .map((r) => [r.session_id, Number(r.cnt || 0)])
  );

  safeAddDeletedQuotaBySessionMap(db, sentTodayMap, todayStartUtc, {
    sessionId,
    sessionIds,
  });
  safeAddDeletedQuotaBySessionMap(db, sentHourMap, hourAgoUtc, {
    sessionId,
    sessionIds,
  });

  const sessionQuotas = sessionRows.map((s) => {
    const effectiveDailyLimit = getSessionEffectiveDailyLimit(s);
    const warmupCurrentLimit = s.warmup_enabled ? computeSessionWarmupLimit(s) : 0;
    return {
      session_id: s.session_id,
      account_name: s.account_name,
      status: s.status,
      sentToday: sentTodayMap.get(s.session_id) || 0,
      effectiveDailyLimit,
      warmupEnabled: Boolean(s.warmup_enabled),
      warmupCurrentLimit,
      sentThisHour: sentHourMap.get(s.session_id) || 0,
      hourlyLimit: Number(s.hourly_limit || 0),
    };
  });

  const responseLatencyRow = db
    .prepare(
      `WITH first_inbound AS (
         SELECT session_id, peer_key, MIN(created_at) AS first_in_at
         FROM message_logs
         WHERE created_at >= @startUtc
           AND direction = 'inbound'
           AND COALESCE(peer_key, '') != '' ${msgScopeSql}
         GROUP BY session_id, peer_key
       ),
       first_reply AS (
         SELECT fi.session_id,
                fi.peer_key,
                fi.first_in_at,
                MIN(o.created_at) AS first_out_at
         FROM first_inbound fi
         JOIN message_logs o
           ON o.session_id = fi.session_id
          AND o.peer_key = fi.peer_key
          AND o.direction = 'outbound'
          AND o.created_at >= fi.first_in_at
          AND COALESCE(o.triggered_by, '') NOT LIKE 'auto_%'
          AND COALESCE(o.triggered_by, '') NOT LIKE 'autoreply:%'
          AND COALESCE(o.triggered_by, '') NOT LIKE 'flow:%'
          AND COALESCE(o.triggered_by, '') NOT IN ('phone_sync', 'history_sync', 'call_auto_reject', 'call_auto_reply')
         GROUP BY fi.session_id, fi.peer_key, fi.first_in_at
       )
       SELECT
         COUNT(*) AS answeredCount,
         AVG(MAX(0, (julianday(first_out_at) - julianday(first_in_at)) * 86400.0)) AS avgFirstResponseSec
       FROM first_reply`
    )
    .get(params);

  const backlogRow = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN c.first_unanswered_in_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS unansweredCount,
         COALESCE(SUM(CASE WHEN c.first_unanswered_in_at IS NOT NULL AND c.first_unanswered_in_at <= datetime('now', '-15 minutes') THEN 1 ELSE 0 END), 0) AS overdueOpenCount
       FROM conversations c
       WHERE 1 = 1 ${convScopeSql}`
    )
    .get(params);

  const manualSentByActor = new Map(
    db
      .prepare(
        `SELECT triggered_by, COUNT(*) AS cnt
         FROM message_logs
         WHERE created_at >= @startUtc
           AND direction = 'outbound'
           AND status IN ('sent', 'delivered', 'read', 'played')
           AND COALESCE(triggered_by, '') LIKE 'user:%' ${msgScopeSql}
         GROUP BY triggered_by`
      )
      .all(params)
      .map((r) => [String(r.triggered_by || ''), Number(r.cnt || 0)])
  );

  const operatorRows = db
    .prepare(
      `SELECT cm.assigned_user_id AS userId,
              au.username AS username,
              au.full_name AS fullName,
              COUNT(*) AS assignedTotal,
              COALESCE(SUM(CASE WHEN COALESCE(cm.ticket_status, 'open') = 'open' THEN 1 ELSE 0 END), 0) AS openCount,
              COALESCE(SUM(CASE WHEN cm.ticket_status = 'pending' THEN 1 ELSE 0 END), 0) AS pendingCount,
              COALESCE(SUM(CASE WHEN cm.ticket_status = 'resolved' THEN 1 ELSE 0 END), 0) AS resolvedCount,
              COALESCE(SUM(CASE WHEN c.first_unanswered_in_at IS NOT NULL AND c.first_unanswered_in_at <= datetime('now', '-15 minutes') THEN 1 ELSE 0 END), 0) AS overdueCount
       FROM inbox_conversations_meta cm
       LEFT JOIN users au ON au.id = cm.assigned_user_id
       LEFT JOIN conversations c ON c.session_id = cm.session_id AND c.peer_key = cm.peer_key
       WHERE cm.assigned_user_id IS NOT NULL ${metaScopeSql}
       GROUP BY cm.assigned_user_id, au.username, au.full_name
       ORDER BY assignedTotal DESC
       LIMIT 20`
    )
    .all(params)
    .map((r) => {
      const uname = r.username || `user_${r.userId}`;
      const actorExact = manualSentByActor.get(`user:${uname}`) || 0;
      const actorRetry = manualSentByActor.get(`user:${uname}:retry`) || 0;
      return {
        userId: Number(r.userId),
        username: uname,
        fullName: r.fullName || uname,
        assignedTotal: Number(r.assignedTotal || 0),
        openCount: Number(r.openCount || 0),
        pendingCount: Number(r.pendingCount || 0),
        resolvedCount: Number(r.resolvedCount || 0),
        overdueCount: Number(r.overdueCount || 0),
        manualSentCount: actorExact + actorRetry,
      };
    });

  const operatorSla = {
    avgFirstResponseSec:
      responseLatencyRow && responseLatencyRow.avgFirstResponseSec !== null
        ? Math.round(Number(responseLatencyRow.avgFirstResponseSec))
        : null,
    answeredCount: Number(responseLatencyRow?.answeredCount || 0),
    unansweredCount: Number(backlogRow?.unansweredCount || 0),
    overdueOpenCount: Number(backlogRow?.overdueOpenCount || 0),
    operators: operatorRows,
  };

  const resultPayload = {
    days: safeDays,
    funnel: {
      totalOutbound: Number(funnelRow?.totalOutbound || 0),
      queued: Number(funnelRow?.queued || 0),
      sent: Number(funnelRow?.sent || 0),
      delivered: Number(funnelRow?.delivered || 0),
      read: Number(funnelRow?.read_count || 0),
      played: Number(funnelRow?.played || 0),
      readOrPlayed: Number(funnelRow?.read_count || 0) + Number(funnelRow?.played || 0),
      failed: Number(funnelRow?.failed || 0),
      totalInbound: Number(funnelRow?.totalInbound || 0),
      autoRepliesTriggered: Number(funnelRow?.autoRepliesTriggered || 0),
    },
    dailyChart,
    hourlyWib,
    topAutoReplies,
    sessionQuotas,
    operatorSla,
  };
  core.state.analyticsCache.set(cacheKey, { ts: Date.now(), data: resultPayload });
  if (core.state.analyticsCache.size > 50) {
    core.state.analyticsCache.delete(core.state.analyticsCache.keys().next().value);
  }
  return resultPayload;
}


function setMessageStarred({ sessionId = null, id = null, waMessageId = null, isStarred = true } = {}) {
  const db = getDb();
  const starVal = isStarred ? 1 : 0;
  let row = null;
  if (id && Number.isInteger(Number(id))) {
    row = sessionId
      ? db.prepare('SELECT * FROM message_logs WHERE id = ? AND session_id = ?').get(Number(id), sessionId)
      : db.prepare('SELECT * FROM message_logs WHERE id = ?').get(Number(id));
  } else if (waMessageId) {
    const cleanWaId = String(waMessageId).trim();
    row = sessionId
      ? db
          .prepare('SELECT * FROM message_logs WHERE session_id = ? AND wa_message_id = ? ORDER BY id DESC LIMIT 1')
          .get(sessionId, cleanWaId)
      : db
          .prepare('SELECT * FROM message_logs WHERE wa_message_id = ? ORDER BY id DESC LIMIT 1')
          .get(cleanWaId);
  }
  if (!row) return null;
  db.prepare('UPDATE message_logs SET is_starred = ? WHERE id = ?').run(starVal, row.id);
  const updated = db.prepare('SELECT * FROM message_logs WHERE id = ?').get(row.id);
  return hydrateMessageLog(updated);
}


function getConversationMeta(sessionId, rawPeer) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!sessionId || !targetPeer) return null;
  const row = db
    .prepare(
      `SELECT cm.*, au.username AS assigned_username, au.full_name AS assigned_full_name
       FROM inbox_conversations_meta cm
       LEFT JOIN users au ON au.id = cm.assigned_user_id
       WHERE cm.session_id = ? AND cm.peer_key = ?`
    )
    .get(sessionId, targetPeer);
  if (!row) {
    return {
      session_id: sessionId,
      peer_key: targetPeer,
      assigned_user_id: null,
      assigned_username: null,
      assigned_full_name: null,
      ticket_status: 'open',
      is_archived: false,
      is_muted: false,
      human_handled_until: null,
      updated_at: null,
    };
  }
  return {
    id: row.id,
    session_id: row.session_id,
    peer_key: row.peer_key,
    assigned_user_id: row.assigned_user_id ? Number(row.assigned_user_id) : null,
    assigned_username: row.assigned_username || null,
    assigned_full_name: row.assigned_full_name || null,
    ticket_status: row.ticket_status || 'open',
    is_archived: Boolean(row.is_archived),
    is_muted: Boolean(row.is_muted),
    human_handled_until: row.human_handled_until || null,
    updated_at: row.updated_at || null,
  };
}


function setConversationHumanHandoff(sessionId, rawPeer, { active = true, minutes = 60 } = {}) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!sessionId || !targetPeer) return null;
  const parsedMinutes = Number(minutes);
  const isActive = Boolean(active) && !(minutes !== undefined && minutes !== null && Number.isFinite(parsedMinutes) && parsedMinutes <= 0);
  const safeMinutes = Math.min(Math.max(Math.floor(parsedMinutes || 60), 1), 10080);
  const untilSql = isActive
    ? new Date(Date.now() + safeMinutes * 60_000).toISOString().slice(0, 19).replace('T', ' ')
    : null;

  db.prepare(
    `INSERT INTO inbox_conversations_meta (session_id, peer_key, human_handled_until, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(session_id, peer_key) DO UPDATE SET
       human_handled_until = excluded.human_handled_until,
       updated_at = datetime('now')`
  ).run(sessionId, targetPeer, untilSql);

  db.prepare(
    `UPDATE conversations
     SET human_handled_until = ?, updated_at = datetime('now')
     WHERE session_id = ? AND peer_key = ?`
  ).run(untilSql, sessionId, targetPeer);

  return getConversationMeta(sessionId, targetPeer);
}


function getLatestInboundMessageForPeer(sessionId, rawPeer) {
  if (!sessionId || !rawPeer || !isDbOpen()) return null;
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!targetPeer) return null;
  const row = db
    .prepare(
      `SELECT * FROM message_logs
       WHERE session_id = ? AND peer_key = ? AND direction = 'inbound' AND wa_message_id IS NOT NULL AND wa_message_id != ''
       ORDER BY id DESC LIMIT 1`
    )
    .get(sessionId, targetPeer);
  return row ? hydrateMessageLog(row) : null;
}

function isConversationHumanHandled(sessionId, rawPeer) {
  if (!sessionId || !rawPeer || !isDbOpen()) return false;
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!targetPeer) return false;
  const row = db
    .prepare(
      `SELECT COALESCE(cm.human_handled_until, c.human_handled_until) AS until_at
       FROM (SELECT 1) dummy
       LEFT JOIN inbox_conversations_meta cm ON cm.session_id = ? AND cm.peer_key = ?
       LEFT JOIN conversations c ON c.session_id = ? AND c.peer_key = ?`
    )
    .get(sessionId, targetPeer, sessionId, targetPeer);
  if (!row?.until_at) return false;
  const untilMs = Date.parse(String(row.until_at).replace(' ', 'T') + 'Z');
  return Number.isFinite(untilMs) && untilMs > Date.now();
}


function upsertConversationMeta(sessionId, rawPeer, fields = {}) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!sessionId || !targetPeer) return null;
  const current = getConversationMeta(sessionId, targetPeer);

  const nextAssigned =
    fields.assigned_user_id !== undefined
      ? fields.assigned_user_id
        ? Number(fields.assigned_user_id)
        : null
      : current.assigned_user_id;
  const rawStatus =
    fields.ticket_status !== undefined ? String(fields.ticket_status).trim().toLowerCase() : current.ticket_status;
  const nextStatus = ['open', 'pending', 'resolved'].includes(rawStatus) ? rawStatus : current.ticket_status;
  const nextArchived =
    fields.is_archived !== undefined ? (fields.is_archived ? 1 : 0) : current.is_archived ? 1 : 0;
  const nextMuted = fields.is_muted !== undefined ? (fields.is_muted ? 1 : 0) : current.is_muted ? 1 : 0;

  db.prepare(
    `INSERT INTO inbox_conversations_meta (
       session_id, peer_key, assigned_user_id, ticket_status, is_archived, is_muted, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(session_id, peer_key) DO UPDATE SET
       assigned_user_id = excluded.assigned_user_id,
       ticket_status = excluded.ticket_status,
       is_archived = excluded.is_archived,
       is_muted = excluded.is_muted,
       updated_at = datetime('now')`
  ).run(sessionId, targetPeer, nextAssigned, nextStatus, nextArchived, nextMuted);

  return getConversationMeta(sessionId, targetPeer);
}


function listInternalNotes(sessionId, rawPeer, { limit = 200 } = {}) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!sessionId || !targetPeer) return [];
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 200), 1), 500);
  const rows = db
    .prepare(
      `SELECT n.*, u.username AS author_username, u.full_name AS author_full_name
       FROM inbox_internal_notes n
       LEFT JOIN users u ON u.id = n.author_user_id
       WHERE n.session_id = ? AND n.peer_key = ?
       ORDER BY n.id DESC LIMIT ?`
    )
    .all(sessionId, targetPeer, safeLimit);
  return rows.reverse();
}


function addInternalNote({
  session_id,
  peer,
  author_user_id = null,
  author_name = 'System',
  content = '',
} = {}) {
  const db = getDb();
  const targetPeer = canonicalPeerKey(peer);
  const cleanContent = String(content || '').trim();
  if (!session_id || !targetPeer || !cleanContent) return null;
  const info = db
    .prepare(
      `INSERT INTO inbox_internal_notes (session_id, peer_key, author_user_id, author_name, content)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(
      session_id,
      targetPeer,
      author_user_id ? Number(author_user_id) : null,
      String(author_name || 'System').trim().slice(0, 120),
      cleanContent
    );
  return (
    db
      .prepare(
        `SELECT n.*, u.username AS author_username, u.full_name AS author_full_name
         FROM inbox_internal_notes n
         LEFT JOIN users u ON u.id = n.author_user_id
         WHERE n.id = ?`
      )
      .get(info.lastInsertRowid) || null
  );
}


function getInternalNoteById(noteId) {
  const db = getDb();
  const idNum = Number(noteId);
  if (!Number.isInteger(idNum) || idNum <= 0) return null;
  return db.prepare('SELECT * FROM inbox_internal_notes WHERE id = ?').get(idNum) || null;
}


function deleteInternalNote(noteId, sessionId = null) {
  const db = getDb();
  const idNum = Number(noteId);
  if (!Number.isInteger(idNum) || idNum <= 0) return false;
  const res = sessionId
    ? db.prepare('DELETE FROM inbox_internal_notes WHERE id = ? AND session_id = ?').run(idNum, sessionId)
    : db.prepare('DELETE FROM inbox_internal_notes WHERE id = ?').run(idNum);
  return res.changes > 0;
}

function extractCandidateLocalMediaRefs(rows = []) {
  const refs = new Set();
  for (const row of rows) {
    if (!row) continue;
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
  }
  return Array.from(refs);
}

function cleanupOrphanedMediaAfterDelete(candidateMediaRefs = []) {
  if (!Array.isArray(candidateMediaRefs) || candidateMediaRefs.length === 0) return 0;
  try {
    const { getProtectedLocalMediaRefs } = require('./maintenance');
    const mediaStore = require('../utils/mediaStore');
    const protectedRefs = getProtectedLocalMediaRefs();
    return mediaStore.deleteLocalMediaFiles(candidateMediaRefs, protectedRefs, {
      allowSubdirs: ['outbound', 'inbound'],
    });
  } catch {
    return 0;
  }
}

function executeDeleteMessageLogRows(db, candidateRows = [], { allowedSessionIds = null } = {}) {
  const allowedSet = Array.isArray(allowedSessionIds) ? new Set(allowedSessionIds) : null;
  const deletableRows = [];
  const skippedQueuedIds = [];
  const skippedUnauthorizedIds = [];

  for (const row of candidateRows) {
    if (!row || !row.id) continue;
    const st = String(row.status || '').toLowerCase();
    if (st === 'queued' || st === 'processing') {
      skippedQueuedIds.push(Number(row.id));
      continue;
    }
    if (allowedSet && !allowedSet.has(row.session_id)) {
      skippedUnauthorizedIds.push(Number(row.id));
      continue;
    }
    deletableRows.push(row);
  }

  if (deletableRows.length === 0) {
    return {
      deletedCount: 0,
      deletedIds: [],
      skippedQueuedCount: skippedQueuedIds.length,
      skippedQueuedIds,
      skippedUnauthorizedCount: skippedUnauthorizedIds.length,
      touchedPeers: [],
      candidateMediaRefs: [],
    };
  }

  const deletedIds = deletableRows.map((r) => Number(r.id));
  const candidateMediaRefs = extractCandidateLocalMediaRefs(deletableRows);
  const touchedPairMap = new Map();
  const waPairs = [];
  const deletedRowsMeta = [];
  const quotaCutoffUtc = new Date(Date.now() - 48 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  const quotaEntries = [];

  for (const r of deletableRows) {
    const pKey = canonicalPeerKey(r.peer_key || r.target_number);
    deletedRowsMeta.push({
      id: Number(r.id),
      session_id: r.session_id || null,
      peer_key: pKey || r.peer_key || r.target_number || null,
    });
    if (r.session_id && pKey) {
      touchedPairMap.set(`${r.session_id}::${pKey}`, { session_id: r.session_id, peer_key: pKey });
    }
    if (r.session_id && r.wa_message_id) {
      waPairs.push({ session_id: r.session_id, wa_message_id: r.wa_message_id });
    }
    if (
      r.direction === 'outbound' &&
      String(r.status || '').toLowerCase() !== 'failed' &&
      r.created_at &&
      String(r.created_at) >= quotaCutoffUtc
    ) {
      quotaEntries.push({ session_id: r.session_id, created_at: r.created_at });
    }
  }

  const tx = db.transaction(() => {
    if (quotaEntries.length > 0) {
      const insertLedger = db.prepare(
        'INSERT INTO deleted_outbound_quota_ledger (session_id, created_at) VALUES (?, ?)'
      );
      for (const item of quotaEntries) {
        insertLedger.run(item.session_id, item.created_at);
      }
    }

    const chunkSize = 400;
    for (let i = 0; i < deletedIds.length; i += chunkSize) {
      const chunk = deletedIds.slice(i, i + chunkSize);
      const ph = chunk.map(() => '?').join(', ');
      db.prepare(`DELETE FROM message_logs WHERE id IN (${ph})`).run(...chunk);
    }

    if (waPairs.length > 0) {
      const delPollStmt = db.prepare(
        'DELETE FROM poll_votes WHERE session_id = ? AND parent_wa_message_id = ?'
      );
      for (const wp of waPairs) {
        delPollStmt.run(wp.session_id, wp.wa_message_id);
      }
    }

    const outboundWhere = buildAppOutboundHistoryClause();
    const remainAggStmt = db.prepare(
      `SELECT COUNT(*) AS cnt, MAX(id) AS last_id
       FROM message_logs
       WHERE session_id = ?
         AND ${outboundWhere}
         AND (peer_key = ? OR (peer_key IS NULL AND target_number = ?))`
    );
    const getLastRowStmt = db.prepare('SELECT id, content, status, created_at FROM message_logs WHERE id = ?');
    const updateConvStmt = db.prepare(
      `UPDATE conversations
       SET last_log_id = ?,
           last_message = ?,
           last_direction = 'outbound',
           last_status = ?,
           last_at = ?,
           message_count = ?,
           updated_at = datetime('now')
       WHERE session_id = ? AND peer_key = ?`
    );
    const delConvStmt = db.prepare('DELETE FROM conversations WHERE session_id = ? AND peer_key = ?');
    const delReadStmt = db.prepare('DELETE FROM inbox_read_state WHERE session_id = ? AND peer_key = ?');
    const delMetaStmt = db.prepare('DELETE FROM inbox_conversations_meta WHERE session_id = ? AND peer_key = ?');
    const delNoteStmt = db.prepare('DELETE FROM inbox_internal_notes WHERE session_id = ? AND peer_key = ?');

    for (const pair of touchedPairMap.values()) {
      const agg = remainAggStmt.get(pair.session_id, pair.peer_key, pair.peer_key);
      const remainCnt = Number(agg?.cnt || 0);
      if (remainCnt > 0 && agg?.last_id) {
        const latest = getLastRowStmt.get(agg.last_id);
        updateConvStmt.run(
          agg.last_id,
          latest?.content || '',
          latest?.status || 'sent',
          latest?.created_at || new Date().toISOString().slice(0, 19).replace('T', ' '),
          remainCnt,
          pair.session_id,
          pair.peer_key
        );
      } else {
        delConvStmt.run(pair.session_id, pair.peer_key);
        delReadStmt.run(pair.session_id, pair.peer_key);
        delMetaStmt.run(pair.session_id, pair.peer_key);
        delNoteStmt.run(pair.session_id, pair.peer_key);
      }
    }
  });

  tx();
  invalidateGatewaySummaryStatsCache();

  return {
    deletedCount: deletableRows.length,
    deletedIds,
    deletedRowsMeta,
    skippedQueuedCount: skippedQueuedIds.length,
    skippedQueuedIds,
    skippedUnauthorizedCount: skippedUnauthorizedIds.length,
    touchedPeers: Array.from(touchedPairMap.values()),
    candidateMediaRefs,
  };
}

function deleteHistoryLogsByIds(logIds = [], { allowedSessionIds = null } = {}) {
  if (!isDbOpen() || !Array.isArray(logIds) || logIds.length === 0) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      skippedUnauthorizedCount: 0,
      deletedMediaCount: 0,
    };
  }
  const db = getDb();
  const cleanIds = Array.from(
    new Set(
      logIds
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    )
  ).slice(0, 2000);
  if (cleanIds.length === 0) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      skippedUnauthorizedCount: 0,
      deletedMediaCount: 0,
    };
  }

  const fetched = [];
  const chunkSize = 400;
  for (let i = 0; i < cleanIds.length; i += chunkSize) {
    const chunk = cleanIds.slice(i, i + chunkSize);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT id, session_id, peer_key, target_number, direction, status, wa_message_id, media_url, media_items_json, created_at
         FROM message_logs
         WHERE id IN (${ph}) AND ${buildAppOutboundHistoryClause()}`
      )
      .all(...chunk);
    fetched.push(...rows);
  }

  const res = executeDeleteMessageLogRows(db, fetched, { allowedSessionIds });
  const deletedMediaCount = cleanupOrphanedMediaAfterDelete(res.candidateMediaRefs);
  return {
    deletedCount: res.deletedCount,
    deletedIds: res.deletedIds,
    deletedRowsMeta: res.deletedRowsMeta || [],
    skippedQueuedCount: res.skippedQueuedCount,
    skippedQueuedIds: res.skippedQueuedIds,
    skippedUnauthorizedCount: res.skippedUnauthorizedCount,
    deletedMediaCount,
  };
}

function deleteHistoryByPeer({
  peerKey,
  groupScope = 'session_peer',
  session_id,
  session_ids,
  status,
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
  applyFilters = false,
} = {}) {
  if (!isDbOpen()) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      deletedMediaCount: 0,
    };
  }
  const safeScope = normalizeHistoryGroupScope(groupScope);
  const rawPeer = String(peerKey || '').trim();
  const targetPeer = canonicalPeerKey(rawPeer);
  if (!rawPeer && !targetPeer) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      deletedMediaCount: 0,
    };
  }

  const filter = buildMessageLogFilterClause({
    session_id: safeScope === 'session_peer' ? session_id : session_id || undefined,
    session_ids,
    ...(applyFilters ? { status, source, triggered_by, q, dateFrom, dateTo } : {}),
    includeContactNameSearch: true,
    tableRef: 'm',
  });
  if (filter.empty) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      deletedMediaCount: 0,
    };
  }

  const clauses = [...filter.clauses];
  const params = { ...filter.params };
  const effectivePeer = targetPeer || rawPeer;
  params.targetPeer = effectivePeer;
  if (rawPeer && rawPeer !== effectivePeer) {
    params.rawPeer = rawPeer;
    clauses.push('(m.peer_key = @targetPeer OR (m.peer_key IS NULL AND m.target_number IN (@targetPeer, @rawPeer)))');
  } else {
    clauses.push('(m.peer_key = @targetPeer OR (m.peer_key IS NULL AND m.target_number = @targetPeer))');
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT m.id, m.session_id, m.peer_key, m.target_number, m.direction, m.status, m.wa_message_id, m.media_url, m.media_items_json, m.created_at
       FROM message_logs m
       WHERE ${clauses.join(' AND ')}`
    )
    .all(params);

  const res = executeDeleteMessageLogRows(db, rows);
  const deletedMediaCount = cleanupOrphanedMediaAfterDelete(res.candidateMediaRefs);
  return {
    deletedCount: res.deletedCount,
    deletedIds: res.deletedIds,
    deletedRowsMeta: res.deletedRowsMeta || [],
    skippedQueuedCount: res.skippedQueuedCount,
    skippedQueuedIds: res.skippedQueuedIds,
    deletedMediaCount,
  };
}

function deleteHistoryByFilter({
  session_id,
  session_ids,
  status,
  source,
  triggered_by,
  q,
  dateFrom,
  dateTo,
} = {}) {
  if (!isDbOpen()) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      deletedMediaCount: 0,
    };
  }
  const filter = buildMessageLogFilterClause({
    session_id,
    session_ids,
    status,
    source,
    triggered_by,
    q,
    dateFrom,
    dateTo,
    includeContactNameSearch: true,
    tableRef: 'message_logs',
  });
  if (filter.empty) {
    return {
      deletedCount: 0,
      deletedIds: [],
      deletedRowsMeta: [],
      skippedQueuedCount: 0,
      skippedQueuedIds: [],
      deletedMediaCount: 0,
    };
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, session_id, peer_key, target_number, direction, status, wa_message_id, media_url, media_items_json, created_at
       FROM message_logs
       ${filter.whereSql}`
    )
    .all(filter.params);

  const res = executeDeleteMessageLogRows(db, rows);
  const deletedMediaCount = cleanupOrphanedMediaAfterDelete(res.candidateMediaRefs);
  return {
    deletedCount: res.deletedCount,
    deletedIds: res.deletedIds,
    deletedRowsMeta: res.deletedRowsMeta || [],
    skippedQueuedCount: res.skippedQueuedCount,
    skippedQueuedIds: res.skippedQueuedIds,
    deletedMediaCount,
  };
}


module.exports = {
  createMessageLog,
  createMessageLogsBulk,
  updateMessageLogJobIdsBulk,
  updateMessageLogStatus,
  updateMessageLogMedia,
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
  getMessageLogsByIds,
  queryMessageLogs,
  queryGroupedMessageLogs,
  queryGroupedPeerThread,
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
  getTotalMessageCount,
  listSessionConversations,
  queryConversationMessages,
  getConversationMessages,
  getLatestInboundMessageForPeer,
  getDailyMessageMetrics,
  getMessageAnalytics,
  upsertPollVote,
  getPollVotesMapForMessages,
  setMessageStarred,
  getConversationMeta,
  upsertConversationMeta,
  setConversationHumanHandoff,
  isConversationHumanHandled,
  listInternalNotes,
  getInternalNoteById,
  addInternalNote,
  deleteInternalNote,
  deleteHistoryLogsByIds,
  deleteHistoryByPeer,
  deleteHistoryByFilter,
  safeCountDeletedQuotaSince,
  safeAddDeletedQuotaBySessionMap,
};
