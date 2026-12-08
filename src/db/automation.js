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

function hydrateTemplate(row) {
  if (!row) return null;
  const parsed = parseJsonSafe(row.variants_json || '[]', []);
  return {
    ...row,
    is_shared: Boolean(row.is_shared),
    variants: Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x.trim()) : [],
  };
}


function createTemplate({
  owner_user_id = null,
  session_id = null,
  title,
  category = 'umum',
  body,
  variants = [],
  is_shared = false,
}) {
  const db = getDb();
  const cleanVariants = Array.isArray(variants)
    ? variants.map((v) => String(v || '').trim()).filter(Boolean)
    : [];
  const info = db
    .prepare(
      `INSERT INTO message_templates (owner_user_id, session_id, title, category, body, variants_json, is_shared)
       VALUES (@owner_user_id, @session_id, @title, @category, @body, @variants_json, @is_shared)`
    )
    .run({
      owner_user_id,
      session_id: session_id || null,
      title,
      category: category || 'umum',
      body,
      variants_json: JSON.stringify(cleanVariants),
      is_shared: is_shared ? 1 : 0,
    });
  return getTemplateById(info.lastInsertRowid);
}


function getTemplateById(id) {
  const db = getDb();
  return hydrateTemplate(db.prepare('SELECT * FROM message_templates WHERE id = ?').get(Number(id)) || null);
}


function buildTemplateVisibilityClause(
  { userId = null, isAdmin = false, accessibleSessionIds = null } = {},
  params = {}
) {
  if (isAdmin) return null;
  const visibility = ['(session_id IS NULL AND is_shared = 1)'];
  if (userId) {
    visibility.push('owner_user_id = @uid');
    params.uid = Number(userId);
  }
  if (Array.isArray(accessibleSessionIds) && accessibleSessionIds.length > 0) {
    const ph = accessibleSessionIds.map((_, idx) => `@tsid_${idx}`);
    accessibleSessionIds.forEach((sid, idx) => {
      params[`tsid_${idx}`] = sid;
    });
    visibility.push(`(session_id IS NOT NULL AND session_id IN (${ph.join(', ')}))`);
  }
  return `(${visibility.join(' OR ')})`;
}


function listTemplates({ userId = null, isAdmin = false, accessibleSessionIds = null } = {}) {
  const db = getDb();
  const params = {};
  const vis = buildTemplateVisibilityClause({ userId, isAdmin, accessibleSessionIds }, params);
  const whereSql = vis ? `WHERE ${vis}` : '';
  return db
    .prepare(`SELECT * FROM message_templates ${whereSql} ORDER BY id DESC`)
    .all(params)
    .map(hydrateTemplate);
}


function queryTemplates({
  userId = null,
  isAdmin = false,
  accessibleSessionIds = null,
  session_id = '',
  q = '',
  category = '',
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  const vis = buildTemplateVisibilityClause({ userId, isAdmin, accessibleSessionIds }, params);
  if (vis) {
    clauses.push(vis);
  }
  if (session_id && String(session_id).trim()) {
    clauses.push('(session_id = @filter_session_id OR session_id IS NULL)');
    params.filter_session_id = String(session_id).trim();
  }
  if (category && String(category).trim()) {
    clauses.push('LOWER(category) = LOWER(@category)');
    params.category = String(category).trim();
  }
  if (q && String(q).trim()) {
    clauses.push("(title LIKE @q ESCAPE '\\' OR category LIKE @q ESCAPE '\\' OR body LIKE @q ESCAPE '\\')");
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM message_templates ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(`SELECT * FROM message_templates ${whereSql} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(hydrateTemplate);

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function updateTemplate(id, fields = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };
  for (const key of ['title', 'category', 'body', 'session_id']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = @${key}`);
      params[key] = fields[key] === '' && key === 'session_id' ? null : fields[key];
    }
  }
  if (fields.is_shared !== undefined) {
    sets.push('is_shared = @is_shared');
    params.is_shared = fields.is_shared ? 1 : 0;
  }
  if (fields.variants !== undefined) {
    const cleanVariants = Array.isArray(fields.variants)
      ? fields.variants.map((v) => String(v || '').trim()).filter(Boolean)
      : [];
    sets.push('variants_json = @variants_json');
    params.variants_json = JSON.stringify(cleanVariants);
  }
  db.prepare(`UPDATE message_templates SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getTemplateById(id);
}


function deleteTemplate(id) {
  const db = getDb();
  return db.prepare('DELETE FROM message_templates WHERE id = ?').run(Number(id)).changes > 0;
}


function normalizeActiveDays(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const list = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
  const nums = Array.from(
    new Set(list.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))
  ).sort((a, b) => a - b);
  return nums.length > 0 ? nums.join(',') : null;
}


function normalizeAutoReplyMatchType(raw) {
  if (raw === 'exact' || raw === 'regex' || raw === 'smart') return raw;
  return 'contains';
}


function hydrateAutoReply(row) {
  if (!row) return null;
  const activeDaysStr = row.active_days ? String(row.active_days).trim() : null;
  return {
    ...row,
    match_type: normalizeAutoReplyMatchType(row.match_type),
    is_active: Boolean(row.is_active),
    priority: Number(row.priority ?? 100),
    active_days: activeDaysStr || null,
    active_days_list: activeDaysStr
      ? activeDaysStr.split(',').map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
      : [],
    reply_as_quote: row.reply_as_quote === undefined || row.reply_as_quote === null ? true : Boolean(row.reply_as_quote),
    allow_groups: Boolean(row.allow_groups),
    is_fallback: Boolean(row.is_fallback),
    hit_count: Number(row.hit_count || 0),
  };
}


function createAutoReply({
  session_id,
  keyword,
  match_type = 'contains',
  reply_text,
  is_active = true,
  media_url = null,
  active_start = null,
  active_end = null,
  cooldown_seconds = 0,
  priority = 100,
  active_days = null,
  reply_as_quote = true,
  allow_groups = false,
  is_fallback = false,
}) {
  const db = getDb();
  const isFallbackInt = parseStrictBoolean(is_fallback, false) === true ? 1 : 0;
  const info = db
    .prepare(
      `INSERT INTO auto_replies (
         session_id, keyword, match_type, reply_text, is_active,
         media_url, active_start, active_end, cooldown_seconds,
         priority, active_days, reply_as_quote, allow_groups, is_fallback
       )
       VALUES (
         @session_id, @keyword, @match_type, @reply_text, @is_active,
         @media_url, @active_start, @active_end, @cooldown_seconds,
         @priority, @active_days, @reply_as_quote, @allow_groups, @is_fallback
       )`
    )
    .run({
      session_id,
      keyword: isFallbackInt && !keyword ? '*' : keyword,
      match_type: normalizeAutoReplyMatchType(match_type),
      reply_text,
      is_active: is_active ? 1 : 0,
      media_url: media_url || null,
      active_start: active_start || null,
      active_end: active_end || null,
      cooldown_seconds: Math.max(0, Math.floor(Number(cooldown_seconds) || 0)),
      priority: Number.isFinite(Number(priority)) ? Math.floor(Number(priority)) : 100,
      active_days: normalizeActiveDays(active_days),
      reply_as_quote: parseStrictBoolean(reply_as_quote, true) === false ? 0 : 1,
      allow_groups: parseStrictBoolean(allow_groups, false) === true ? 1 : 0,
      is_fallback: isFallbackInt,
    });
  return getAutoReplyById(info.lastInsertRowid);
}


function getAutoReplyById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM auto_replies WHERE id = ?').get(Number(id));
  return hydrateAutoReply(row);
}


function listAutoReplies({ session_id, session_ids } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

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

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM auto_replies ${whereSql} ORDER BY is_fallback ASC, priority ASC, id DESC`)
    .all(params)
    .map(hydrateAutoReply);
}


function queryAutoReplies({ session_id, session_ids, q = '', isActive, page = 1, limit = 25 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) {
      return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1 };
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
  if (isActive !== undefined && isActive !== '' && isActive !== null) {
    const parsedBool = parseStrictBoolean(isActive, null);
    if (parsedBool !== null) {
      clauses.push('is_active = @is_active');
      params.is_active = parsedBool ? 1 : 0;
    }
  }
  if (q && String(q).trim()) {
    clauses.push("(keyword LIKE @q ESCAPE '\\' OR reply_text LIKE @q ESCAPE '\\' OR session_id LIKE @q ESCAPE '\\')");
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM auto_replies ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(`SELECT * FROM auto_replies ${whereSql} ORDER BY is_fallback ASC, priority ASC, id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(hydrateAutoReply);

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function getActiveAutoReplies(sessionId) {
  if (!core.state.dbInstance) return [];
  return core.state.dbInstance
    .prepare(
      'SELECT * FROM auto_replies WHERE session_id = ? AND is_active = 1 ORDER BY is_fallback ASC, priority ASC, id ASC'
    )
    .all(sessionId)
    .map(hydrateAutoReply);
}


function incrementAutoReplyHitCount(id) {
  if (!core.state.dbInstance || !id) return;
  try {
    core.state.dbInstance
      .prepare('UPDATE auto_replies SET hit_count = hit_count + 1 WHERE id = ?')
      .run(Number(id));
  } catch {}
}


function updateAutoReply(id, fields = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };
  if (fields.keyword !== undefined) {
    sets.push('keyword = @keyword');
    params.keyword = fields.keyword;
  }
  if (fields.match_type !== undefined) {
    sets.push('match_type = @match_type');
    params.match_type = normalizeAutoReplyMatchType(fields.match_type);
  }
  if (fields.reply_text !== undefined) {
    sets.push('reply_text = @reply_text');
    params.reply_text = fields.reply_text;
  }
  if (fields.is_active !== undefined) {
    sets.push('is_active = @is_active');
    params.is_active = fields.is_active ? 1 : 0;
  }
  if (fields.media_url !== undefined) {
    sets.push('media_url = @media_url');
    params.media_url = fields.media_url || null;
  }
  if (fields.active_start !== undefined) {
    sets.push('active_start = @active_start');
    params.active_start = fields.active_start || null;
  }
  if (fields.active_end !== undefined) {
    sets.push('active_end = @active_end');
    params.active_end = fields.active_end || null;
  }
  if (fields.cooldown_seconds !== undefined) {
    sets.push('cooldown_seconds = @cooldown_seconds');
    params.cooldown_seconds = Math.max(0, Math.floor(Number(fields.cooldown_seconds) || 0));
  }
  if (fields.priority !== undefined) {
    sets.push('priority = @priority');
    params.priority = Number.isFinite(Number(fields.priority)) ? Math.floor(Number(fields.priority)) : 100;
  }
  if (fields.active_days !== undefined) {
    sets.push('active_days = @active_days');
    params.active_days = normalizeActiveDays(fields.active_days);
  }
  if (fields.reply_as_quote !== undefined) {
    sets.push('reply_as_quote = @reply_as_quote');
    params.reply_as_quote = parseStrictBoolean(fields.reply_as_quote, true) === false ? 0 : 1;
  }
  if (fields.allow_groups !== undefined) {
    sets.push('allow_groups = @allow_groups');
    params.allow_groups = parseStrictBoolean(fields.allow_groups, false) === true ? 1 : 0;
  }
  if (fields.is_fallback !== undefined) {
    sets.push('is_fallback = @is_fallback');
    params.is_fallback = parseStrictBoolean(fields.is_fallback, false) === true ? 1 : 0;
  }
  db.prepare(`UPDATE auto_replies SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getAutoReplyById(id);
}


function deleteAutoReply(id) {
  const db = getDb();
  return db.prepare('DELETE FROM auto_replies WHERE id = ?').run(Number(id)).changes > 0;
}


function clearAutoReplyCooldownsByRule(sessionId, ruleId) {
  if (!isDbOpen() || !sessionId || !ruleId) return 0;
  const db = getDb();
  const safeRuleId = Math.floor(Number(ruleId));
  if (!Number.isFinite(safeRuleId) || safeRuleId <= 0) return 0;
  const pattern = `${escapeLikePattern(String(sessionId))}:%:${safeRuleId}`;
  return db
    .prepare("DELETE FROM auto_reply_cooldowns WHERE cooldown_key LIKE @pattern ESCAPE '\\'")
    .run({ pattern }).changes;
}


function getRecentPeerContextMessages(sessionId, peerKey, { excludeLogId = null, withinMinutes = 5, limit = 4 } = {}) {
  if (!isDbOpen() || !sessionId || !peerKey) return [];
  const db = getDb();
  const cKey = canonicalPeerKey(peerKey);
  if (!cKey) return [];
  const safeMinutes = Math.min(Math.max(Number(withinMinutes) || 5, 1), 60);
  const safeLimit = Math.min(Math.max(Number(limit) || 4, 1), 10);
  const rows = db
    .prepare(
      `SELECT id, direction, content, created_at
       FROM message_logs
       WHERE session_id = @session_id
         AND peer_key = @peer_key
         AND direction = 'inbound'
         AND message_type IN ('text', 'chat')
         AND content IS NOT NULL
         AND TRIM(content) != ''
         AND created_at >= datetime('now', @window_offset)
         ${excludeLogId ? 'AND id != @exclude_id' : ''}
       ORDER BY id DESC
       LIMIT @limit`
    )
    .all({
      session_id: String(sessionId),
      peer_key: cKey,
      window_offset: `-${safeMinutes} minutes`,
      ...(excludeLogId ? { exclude_id: Number(excludeLogId) } : {}),
      limit: safeLimit,
    });
  return rows;
}


function hydrateSendOptions(rawJson) {
  const parsed = parseJsonSafe(rawJson || '{}', {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}


function hydrateScheduledMessage(row) {
  if (!row) return null;
  const parsed = parseJsonSafe(row.media_items_json || '[]', []);
  const media_items =
    Array.isArray(parsed) && parsed.length > 0
      ? parsed.filter((it) => it && typeof it === 'object' && (it.url || it.mediaUrl || it.mediaRef))
      : row.media_url
        ? [{ url: row.media_url, mimetype: null, filename: null }]
        : [];
  return {
    ...row,
    media_items,
    send_options: hydrateSendOptions(row.send_options_json),
  };
}


function createScheduledMessage({
  session_id,
  target_number,
  message_type = 'text',
  content,
  media_url = null,
  media_items = [],
  send_options = {},
  scheduled_at,
  created_by = null,
}) {
  const db = getDb();
  const normalizedScheduledAt = normalizeSqliteDateStr(scheduled_at);
  const cleanItems = Array.isArray(media_items) ? media_items : [];
  const cleanSendOpts = send_options && typeof send_options === 'object' && !Array.isArray(send_options) ? send_options : {};
  const info = db
    .prepare(
      `INSERT INTO scheduled_messages (
         session_id, target_number, message_type, content, media_url, media_items_json, send_options_json, scheduled_at, created_by
       )
       VALUES (
         @session_id, @target_number, @message_type, @content, @media_url, @media_items_json, @send_options_json, @scheduled_at, @created_by
       )`
    )
    .run({
      session_id,
      target_number,
      message_type,
      content,
      media_url: media_url || cleanItems[0]?.url || null,
      media_items_json: JSON.stringify(cleanItems),
      send_options_json: JSON.stringify(cleanSendOpts),
      scheduled_at: normalizedScheduledAt,
      created_by,
    });
  return getScheduledMessageById(info.lastInsertRowid);
}


function getScheduledMessageById(id) {
  const db = getDb();
  return hydrateScheduledMessage(db.prepare('SELECT * FROM scheduled_messages WHERE id = ?').get(Number(id)) || null);
}


function listScheduledMessages({ session_id, session_ids, status } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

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

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM scheduled_messages ${whereSql} ORDER BY scheduled_at DESC, id DESC`)
    .all(params)
    .map(hydrateScheduledMessage);
}


function queryScheduledMessages({ session_id, session_ids, status, page = 1, limit = 25 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) {
      return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1 };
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

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM scheduled_messages ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(`SELECT * FROM scheduled_messages ${whereSql} ORDER BY scheduled_at DESC, id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(hydrateScheduledMessage);
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function getDueScheduledMessages(limit = 200) {
  if (!core.state.dbInstance) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  return core.state.dbInstance
    .prepare(
      `SELECT * FROM scheduled_messages
       WHERE status = 'pending' AND scheduled_at <= datetime('now')
       ORDER BY scheduled_at ASC, id ASC
       LIMIT ?`
    )
    .all(safeLimit)
    .map(hydrateScheduledMessage);
}


function updateScheduledMessage(id, fields = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };
  for (const key of ['target_number', 'message_type', 'content', 'media_url', 'status', 'error_message', 'first_due_at']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = @${key}`);
      params[key] = fields[key];
    }
  }
  if (fields.scheduled_at !== undefined) {
    sets.push('scheduled_at = @scheduled_at');
    params.scheduled_at = normalizeSqliteDateStr(fields.scheduled_at);
  }
  if (fields.media_items !== undefined) {
    sets.push('media_items_json = @media_items_json');
    params.media_items_json = JSON.stringify(Array.isArray(fields.media_items) ? fields.media_items : []);
  }
  if (fields.send_options !== undefined) {
    sets.push('send_options_json = @send_options_json');
    params.send_options_json = JSON.stringify(
      fields.send_options && typeof fields.send_options === 'object' ? fields.send_options : {}
    );
  }
  if (fields.clear_first_due) {
    sets.push('first_due_at = NULL');
  }
  db.prepare(`UPDATE scheduled_messages SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getScheduledMessageById(id);
}


function touchScheduledMessageFirstDue(id, firstDueAt) {
  const db = getDb();
  db.prepare("UPDATE scheduled_messages SET first_due_at = ?, updated_at = datetime('now') WHERE id = ?").run(
    firstDueAt,
    Number(id)
  );
  return getScheduledMessageById(id);
}


function updateScheduledMessageStatus(id, status, errorMessage = null, extra = {}) {
  const db = getDb();
  const clearFirstDue = extra.clearFirstDue === true;
  if (clearFirstDue) {
    db.prepare(
      `UPDATE scheduled_messages
       SET status = ?, error_message = ?, first_due_at = NULL, updated_at = datetime('now')
       WHERE id = ?`
    ).run(status, errorMessage, Number(id));
  } else {
    db.prepare(
      `UPDATE scheduled_messages
       SET status = ?, error_message = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(status, errorMessage, Number(id));
  }
  return getScheduledMessageById(id);
}


function deleteScheduledMessage(id) {
  const db = getDb();
  return db.prepare('DELETE FROM scheduled_messages WHERE id = ?').run(Number(id)).changes > 0;
}


function hydrateCampaign(row) {
  if (!row) return null;
  const variants = parseJsonSafe(row.variants_json || '[]', []);
  const staticTargets = parseJsonSafe(row.static_targets_json || '[]', []);
  const media_items = hydrateMediaItems(row, 'media_url', 'mimetype', 'filename');
  return {
    ...row,
    variants: Array.isArray(variants) ? variants : [],
    static_targets: Array.isArray(staticTargets) ? staticTargets : [],
    media_items,
    send_options: hydrateSendOptions(row.send_options_json),
    quiet_hours_respect: Boolean(row.quiet_hours_respect),
    has_media: Boolean(row.media_url || (row.media_base64 && row.mimetype) || media_items.length > 0),
  };
}


function hydrateCampaignSummary(row) {
  if (!row) return null;
  const variants = parseJsonSafe(row.variants_json || '[]', []);
  const staticTargets = parseJsonSafe(row.static_targets_json || '[]', []);
  const media_items = hydrateMediaItems(row, 'media_url', 'mimetype', 'filename');
  return {
    ...row,
    variants: Array.isArray(variants) ? variants : [],
    static_targets: Array.isArray(staticTargets) ? staticTargets : [],
    media_items,
    send_options: hydrateSendOptions(row.send_options_json),
    quiet_hours_respect: Boolean(row.quiet_hours_respect),
    has_media: Boolean(row.media_url || row.has_media_blob || media_items.length > 0),
  };
}


function createScheduledCampaign({
  session_id,
  title,
  template_id = null,
  message_body,
  variants = [],
  media_url = null,
  media_base64 = null,
  mimetype = null,
  filename = null,
  media_items = [],
  send_options = {},
  target_mode = 'csv',
  tag_id = null,
  static_targets = [],
  recurrence = 'once',
  cron_expression = null,
  scheduled_at,
  quiet_hours_respect = true,
  total_targets = 0,
  created_by = null,
}) {
  const db = getDb();
  const normalizedScheduledAt = normalizeSqliteDateStr(scheduled_at);
  const cleanMediaItems = Array.isArray(media_items) ? media_items : [];
  const cleanSendOpts = send_options && typeof send_options === 'object' && !Array.isArray(send_options) ? send_options : {};
  const info = db
    .prepare(
      `INSERT INTO scheduled_campaigns (
         session_id, title, template_id, message_body, variants_json,
         media_url, media_base64, mimetype, filename, media_items_json, send_options_json,
         target_mode, tag_id, static_targets_json, recurrence, cron_expression,
         scheduled_at, next_run_at, recurrence_anchor_at, quiet_hours_respect, total_targets, created_by
       ) VALUES (
         @session_id, @title, @template_id, @message_body, @variants_json,
         @media_url, @media_base64, @mimetype, @filename, @media_items_json, @send_options_json,
         @target_mode, @tag_id, @static_targets_json, @recurrence, @cron_expression,
         @scheduled_at, @next_run_at, @recurrence_anchor_at, @quiet_hours_respect, @total_targets, @created_by
       )`
    )
    .run({
      session_id,
      title,
      template_id: template_id || null,
      message_body,
      variants_json: JSON.stringify(Array.isArray(variants) ? variants : []),
      media_url: media_url || cleanMediaItems[0]?.url || null,
      media_base64: media_base64 || null,
      mimetype: mimetype || cleanMediaItems[0]?.mimetype || null,
      filename: filename || cleanMediaItems[0]?.filename || null,
      media_items_json: JSON.stringify(cleanMediaItems),
      send_options_json: JSON.stringify(cleanSendOpts),
      target_mode,
      tag_id: tag_id || null,
      static_targets_json: JSON.stringify(Array.isArray(static_targets) ? static_targets : []),
      recurrence,
      cron_expression: cron_expression || null,
      scheduled_at: normalizedScheduledAt,
      next_run_at: normalizedScheduledAt,
      recurrence_anchor_at: normalizedScheduledAt,
      quiet_hours_respect: quiet_hours_respect ? 1 : 0,
      total_targets: Number(total_targets) || 0,
      created_by,
    });
  return getScheduledCampaignById(info.lastInsertRowid);
}


function getScheduledCampaignById(id) {
  const db = getDb();
  return hydrateCampaign(
    db.prepare('SELECT * FROM scheduled_campaigns WHERE id = ?').get(Number(id)) || null
  );
}


const CAMPAIGN_LIST_COLUMNS = `
  c.id, c.session_id, c.title, c.template_id, c.message_body, c.variants_json,
  c.media_url, c.mimetype, c.filename, c.media_items_json, c.send_options_json,
  CASE WHEN c.media_base64 IS NOT NULL AND c.mimetype IS NOT NULL THEN 1 ELSE 0 END AS has_media_blob,
  c.target_mode, c.tag_id, c.static_targets_json, c.recurrence, c.cron_expression,
  c.scheduled_at, c.next_run_at, c.last_run_at, c.first_due_at,
  c.quiet_hours_respect, c.status, COALESCE(c.delivery_state, 'pending') AS delivery_state,
  c.total_targets, c.dispatched_count, COALESCE(c.delivered_count, 0) AS delivered_count,
  COALESCE(c.read_count, 0) AS read_count, c.failed_count,
  c.error_message, c.created_by, c.created_at, c.updated_at, t.name AS tag_name
`;


function listScheduledCampaigns({ session_id, session_ids, status } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) return [];
    const placeholders = session_ids.map((_, idx) => `@sid_${idx}`);
    session_ids.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    clauses.push(`c.session_id IN (${placeholders.join(', ')})`);
  }
  if (session_id) {
    clauses.push('c.session_id = @session_id');
    params.session_id = session_id;
  }
  if (status) {
    clauses.push('c.status = @status');
    params.status = status;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT ${CAMPAIGN_LIST_COLUMNS}
       FROM scheduled_campaigns c
       LEFT JOIN session_contact_tags t ON t.id = c.tag_id
       ${whereSql}
       ORDER BY c.id DESC`
    )
    .all(params);
  return rows.map((r) => {
    const hydrated = hydrateCampaignSummary(r);
    delete hydrated.has_media_blob;
    return { ...hydrated, tag_name: r.tag_name || null };
  });
}


function queryScheduledCampaigns({ session_id, session_ids, status, q = '', page = 1, limit = 25 } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  if (Array.isArray(session_ids)) {
    if (session_ids.length === 0) {
      return { rows: [], total: 0, page: 1, limit: Number(limit) || 25, totalPages: 1 };
    }
    const placeholders = session_ids.map((_, idx) => `@sid_${idx}`);
    session_ids.forEach((sid, idx) => {
      params[`sid_${idx}`] = sid;
    });
    clauses.push(`c.session_id IN (${placeholders.join(', ')})`);
  }
  if (session_id) {
    clauses.push('c.session_id = @session_id');
    params.session_id = session_id;
  }
  if (status) {
    clauses.push('c.status = @status');
    params.status = status;
  }
  if (q && String(q).trim()) {
    clauses.push("(c.title LIKE @q ESCAPE '\\' OR c.message_body LIKE @q ESCAPE '\\' OR c.session_id LIKE @q ESCAPE '\\')");
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db
    .prepare(`SELECT COUNT(*) AS cnt FROM scheduled_campaigns c ${whereSql}`)
    .get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(
      `SELECT ${CAMPAIGN_LIST_COLUMNS}
       FROM scheduled_campaigns c
       LEFT JOIN session_contact_tags t ON t.id = c.tag_id
       ${whereSql}
       ORDER BY c.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map((r) => {
      const hydrated = hydrateCampaignSummary(r);
      delete hydrated.has_media_blob;
      return { ...hydrated, tag_name: r.tag_name || null };
    });

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function getDueScheduledCampaigns() {
  if (!core.state.dbInstance) return [];
  return core.state.dbInstance
    .prepare(
      `SELECT * FROM scheduled_campaigns
       WHERE status = 'pending' AND next_run_at IS NOT NULL AND next_run_at <= datetime('now')
       ORDER BY next_run_at ASC, id ASC
       LIMIT 20`
    )
    .all()
    .map(hydrateCampaign);
}


function recoverInterruptedCampaigns() {
  if (!isDbOpen()) return 0;
  const db = getDb();
  return db
    .prepare(
      `UPDATE scheduled_campaigns
       SET status = 'pending',
           error_message = 'Dipulihkan otomatis setelah server restart',
           updated_at = datetime('now')
       WHERE status = 'running'`
    )
    .run().changes;
}


function getLatestCompletedTargetsForCampaign(campaignId, sinceUtc = null, batchId = null) {
  const db = getDb();
  const clauses = [
    'r.campaign_id = ?',
    "COALESCE(ml.status, r.status) IN ('queued', 'processing', 'sent', 'delivered', 'read', 'played')",
  ];
  const params = [Number(campaignId)];
  if (batchId) {
    clauses.push('r.batch_id = ?');
    params.push(String(batchId));
  } else if (sinceUtc) {
    clauses.push('r.run_at >= ?');
    params.push(sinceUtc);
  }
  const rows = db
    .prepare(
      `SELECT DISTINCT r.target_number
       FROM scheduled_campaign_runs r
       LEFT JOIN message_logs ml ON ml.id = r.log_id
       WHERE ${clauses.join(' AND ')}`
    )
    .all(...params);
  return new Set(rows.map((r) => String(r.target_number)));
}


function updateScheduledCampaign(id, fields = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };

  const allowed = [
    'title',
    'template_id',
    'message_body',
    'media_url',
    'media_base64',
    'mimetype',
    'filename',
    'target_mode',
    'tag_id',
    'recurrence',
    'cron_expression',
    'scheduled_at',
    'status',
    'delivery_state',
    'next_run_at',
    'recurrence_anchor_at',
    'active_batch_id',
    'last_run_at',
    'first_due_at',
    'total_targets',
    'dispatched_count',
    'delivered_count',
    'read_count',
    'failed_count',
    'error_message',
  ];
  for (const key of allowed) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = @${key}`);
      params[key] =
        key === 'scheduled_at' || key === 'next_run_at' || key === 'recurrence_anchor_at'
          ? fields[key]
            ? normalizeSqliteDateStr(fields[key])
            : null
          : fields[key];
    }
  }
  if (fields.variants !== undefined) {
    sets.push('variants_json = @variants_json');
    params.variants_json = JSON.stringify(Array.isArray(fields.variants) ? fields.variants : []);
  }
  if (fields.media_items !== undefined) {
    sets.push('media_items_json = @media_items_json');
    params.media_items_json = JSON.stringify(Array.isArray(fields.media_items) ? fields.media_items : []);
  }
  if (fields.send_options !== undefined) {
    sets.push('send_options_json = @send_options_json');
    params.send_options_json = JSON.stringify(
      fields.send_options && typeof fields.send_options === 'object' ? fields.send_options : {}
    );
  }
  if (fields.static_targets !== undefined) {
    sets.push('static_targets_json = @static_targets_json');
    params.static_targets_json = JSON.stringify(
      Array.isArray(fields.static_targets) ? fields.static_targets : []
    );
  }
  if (fields.quiet_hours_respect !== undefined) {
    sets.push('quiet_hours_respect = @quiet_hours_respect');
    params.quiet_hours_respect = fields.quiet_hours_respect ? 1 : 0;
  }
  db.prepare(`UPDATE scheduled_campaigns SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getScheduledCampaignById(id);
}


function recordScheduledCampaignRun({
  campaign_id,
  target_number,
  contact_name = null,
  rendered_message = '',
  log_id = null,
  status = 'queued',
  error_message = null,
}) {
  if (!core.state.dbInstance) return null;
  core.state.dbInstance
    .prepare(
      `INSERT INTO scheduled_campaign_runs (
         campaign_id, target_number, contact_name, rendered_message, log_id, status, error_message
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(campaign_id, target_number, contact_name, rendered_message, log_id, status, error_message);
}


function recordScheduledCampaignRunsBulk(entries = []) {
  if (!core.state.dbInstance || !Array.isArray(entries) || entries.length === 0) return;
  const stmt = core.state.dbInstance.prepare(
    `INSERT INTO scheduled_campaign_runs (
       campaign_id, batch_id, target_number, contact_name, rendered_message, log_id, status, error_message
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const tx = core.state.dbInstance.transaction(() => {
    for (const r of entries) {
      stmt.run(
        r.campaign_id,
        r.batch_id || null,
        r.target_number,
        r.contact_name || null,
        r.rendered_message || '',
        r.log_id || null,
        r.status || 'queued',
        r.error_message || null
      );
    }
  });
  tx();
}


function listScheduledCampaignRuns(campaignId, limit = 100) {
  const db = getDb();
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 300);
  return db
    .prepare(
      `SELECT r.*, ml.status AS delivery_status, ml.error_message AS delivery_error
       FROM scheduled_campaign_runs r
       LEFT JOIN message_logs ml ON ml.id = r.log_id
       WHERE r.campaign_id = ?
       ORDER BY r.id DESC
       LIMIT ?`
    )
    .all(Number(campaignId), safeLimit);
}


function queryScheduledCampaignRuns(campaignId, { page = 1, limit = 50, status = '' } = {}) {
  const db = getDb();
  const clauses = ['r.campaign_id = @campaign_id'];
  const params = { campaign_id: Number(campaignId) };
  if (status && String(status).trim()) {
    clauses.push('COALESCE(ml.status, r.status) = @status');
    params.status = String(status).trim();
  }
  const whereSql = `WHERE ${clauses.join(' AND ')}`;
  const total = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM scheduled_campaign_runs r
       LEFT JOIN message_logs ml ON ml.id = r.log_id
       ${whereSql}`
    )
    .get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 300);
  const rows = db
    .prepare(
      `SELECT r.*, ml.status AS delivery_status, ml.error_message AS delivery_error
       FROM scheduled_campaign_runs r
       LEFT JOIN message_logs ml ON ml.id = r.log_id
       ${whereSql}
       ORDER BY r.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset });
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function prepareCampaignRunsCsvExport(campaignId, { status = '', maxRows = 50000 } = {}) {
  const db = getDb();
  const safeMax = Math.min(Math.max(Math.floor(Number(maxRows) || 50000), 1), 200000);
  const clauses = ['r.campaign_id = @campaign_id'];
  const params = { campaign_id: Number(campaignId), maxRows: safeMax };
  if (status && String(status).trim()) {
    clauses.push('COALESCE(ml.status, r.status) = @status');
    params.status = String(status).trim();
  }
  const whereSql = `WHERE ${clauses.join(' AND ')}`;
  const total = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM scheduled_campaign_runs r
       LEFT JOIN message_logs ml ON ml.id = r.log_id
       ${whereSql}`
    )
    .get(params).cnt;
  const iterator = db
    .prepare(
      `SELECT r.*, ml.status AS delivery_status, ml.error_message AS delivery_error
       FROM scheduled_campaign_runs r
       LEFT JOIN message_logs ml ON ml.id = r.log_id
       ${whereSql}
       ORDER BY r.id DESC
       LIMIT @maxRows`
    )
    .iterate(params);
  return { total, maxRows: safeMax, iterator };
}


function deleteScheduledCampaign(id) {
  const db = getDb();
  return db.prepare('DELETE FROM scheduled_campaigns WHERE id = ?').run(Number(id)).changes > 0;
}


function hydrateSmartSynonym(row) {
  if (!row) return null;
  const syns = parseJsonSafe(row.synonyms_json || '[]', []);
  return {
    ...row,
    is_active: Boolean(row.is_active),
    synonyms: Array.isArray(syns) ? syns.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [],
  };
}


function bumpCustomSynonymsVersion() {
  core.invalidateRuntimeCaches('synonyms');
  core.publishRuntimeCacheInvalidation('synonyms');
}


function listSmartSynonyms({ sessionId = null, isActive = null, includeGlobal = true } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};
  if (sessionId) {
    if (includeGlobal) {
      clauses.push('(session_id = @session_id OR session_id IS NULL)');
    } else {
      clauses.push('session_id = @session_id');
    }
    params.session_id = sessionId;
  }
  if (isActive !== null && isActive !== undefined) {
    clauses.push('is_active = @is_active');
    params.is_active = isActive ? 1 : 0;
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM smart_synonyms ${whereSql} ORDER BY session_id IS NULL ASC, canonical_key ASC, id ASC`)
    .all(params)
    .map(hydrateSmartSynonym);
}


function getSmartSynonymById(id) {
  const db = getDb();
  return hydrateSmartSynonym(db.prepare('SELECT * FROM smart_synonyms WHERE id = ?').get(Number(id)) || null);
}


function createSmartSynonym({ session_id = null, canonical_key, synonyms = [], is_active = true } = {}) {
  const db = getDb();
  const cleanKey = String(canonical_key || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const cleanSyns = Array.from(
    new Set(
      (Array.isArray(synonyms) ? synonyms : String(synonyms || '').split(','))
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean)
    )
  );
  const info = db
    .prepare(
      `INSERT INTO smart_synonyms (session_id, canonical_key, synonyms_json, is_active)
       VALUES (?, ?, ?, ?)`
    )
    .run(session_id ? String(session_id).trim() : null, cleanKey, JSON.stringify(cleanSyns), is_active ? 1 : 0);
  bumpCustomSynonymsVersion();
  return getSmartSynonymById(info.lastInsertRowid);
}


function updateSmartSynonym(id, patch = {}) {
  const db = getDb();
  const existing = getSmartSynonymById(id);
  if (!existing) return null;
  const sets = [];
  const params = { id: Number(id) };
  if (patch.canonical_key !== undefined) {
    sets.push('canonical_key = @canonical_key');
    params.canonical_key = String(patch.canonical_key || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  }
  if (patch.synonyms !== undefined) {
    const cleanSyns = Array.from(
      new Set(
        (Array.isArray(patch.synonyms) ? patch.synonyms : String(patch.synonyms || '').split(','))
          .map((s) => String(s || '').trim().toLowerCase())
          .filter(Boolean)
      )
    );
    sets.push('synonyms_json = @synonyms_json');
    params.synonyms_json = JSON.stringify(cleanSyns);
  }
  if (patch.is_active !== undefined) {
    sets.push('is_active = @is_active');
    params.is_active = parseStrictBoolean(patch.is_active, true) === true ? 1 : 0;
  }
  if (patch.session_id !== undefined) {
    sets.push('session_id = @session_id');
    params.session_id = patch.session_id ? String(patch.session_id).trim() : null;
  }
  if (sets.length === 0) return existing;
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE smart_synonyms SET ${sets.join(', ')} WHERE id = @id`).run(params);
  bumpCustomSynonymsVersion();
  return getSmartSynonymById(id);
}


function deleteSmartSynonym(id) {
  const db = getDb();
  const deleted = db.prepare('DELETE FROM smart_synonyms WHERE id = ?').run(Number(id)).changes > 0;
  if (deleted) bumpCustomSynonymsVersion();
  return deleted;
}


function hydrateChatbotFlow(row) {
  if (!row) return null;
  const steps = parseJsonSafe(row.steps_json || '[]', []);
  return {
    ...row,
    is_active: Boolean(row.is_active),
    timeout_minutes: Math.max(1, Number(row.timeout_minutes || 30)),
    priority: Number(row.priority ?? 100),
    hit_count: Number(row.hit_count || 0),
    steps: Array.isArray(steps) ? steps : [],
  };
}


function listChatbotFlows({ sessionId = null, sessionIds = null } = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};
  if (sessionId) {
    clauses.push('session_id = @session_id');
    params.session_id = sessionId;
  } else if (Array.isArray(sessionIds)) {
    if (sessionIds.length === 0) return [];
    const ph = sessionIds.map((_, i) => `@sid_${i}`);
    sessionIds.forEach((sid, i) => {
      params[`sid_${i}`] = sid;
    });
    clauses.push(`session_id IN (${ph.join(', ')})`);
  }
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM chatbot_flows ${whereSql} ORDER BY priority ASC, id ASC`)
    .all(params)
    .map(hydrateChatbotFlow);
}


function listActiveChatbotFlows(sessionId) {
  if (!sessionId || !isDbOpen()) return [];
  const db = getDb();
  return db
    .prepare('SELECT * FROM chatbot_flows WHERE session_id = ? AND is_active = 1 ORDER BY priority ASC, id ASC')
    .all(sessionId)
    .map(hydrateChatbotFlow);
}


function getChatbotFlowById(id) {
  const db = getDb();
  return hydrateChatbotFlow(db.prepare('SELECT * FROM chatbot_flows WHERE id = ?').get(Number(id)) || null);
}


function createChatbotFlow({
  session_id,
  name,
  trigger_type = 'keyword',
  trigger_keyword = '',
  steps = [],
  timeout_minutes = 30,
  priority = 100,
  is_active = true,
} = {}) {
  const db = getDb();
  const cleanTriggerType = ['keyword', 'regex', 'fallback'].includes(trigger_type) ? trigger_type : 'keyword';
  const info = db
    .prepare(
      `INSERT INTO chatbot_flows (
        session_id, name, trigger_type, trigger_keyword, steps_json, timeout_minutes, priority, is_active
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      session_id,
      String(name || 'Flow Chatbot').trim(),
      cleanTriggerType,
      String(trigger_keyword || '').trim(),
      JSON.stringify(Array.isArray(steps) ? steps : []),
      Math.max(1, Math.min(1440, Math.floor(Number(timeout_minutes) || 30))),
      Math.max(1, Math.min(9999, Math.floor(Number(priority) || 100))),
      is_active ? 1 : 0
    );
  return getChatbotFlowById(info.lastInsertRowid);
}


function updateChatbotFlow(id, patch = {}) {
  const db = getDb();
  const existing = getChatbotFlowById(id);
  if (!existing) return null;
  const sets = [];
  const params = { id: Number(id) };
  if (patch.name !== undefined) {
    sets.push('name = @name');
    params.name = String(patch.name || '').trim();
  }
  if (patch.trigger_type !== undefined) {
    sets.push('trigger_type = @trigger_type');
    params.trigger_type = ['keyword', 'regex', 'fallback'].includes(patch.trigger_type)
      ? patch.trigger_type
      : existing.trigger_type;
  }
  if (patch.trigger_keyword !== undefined) {
    sets.push('trigger_keyword = @trigger_keyword');
    params.trigger_keyword = String(patch.trigger_keyword || '').trim();
  }
  if (patch.steps !== undefined) {
    sets.push('steps_json = @steps_json');
    params.steps_json = JSON.stringify(Array.isArray(patch.steps) ? patch.steps : []);
  }
  if (patch.timeout_minutes !== undefined) {
    sets.push('timeout_minutes = @timeout_minutes');
    params.timeout_minutes = Math.max(1, Math.min(1440, Math.floor(Number(patch.timeout_minutes) || 30)));
  }
  if (patch.priority !== undefined) {
    sets.push('priority = @priority');
    params.priority = Math.max(1, Math.min(9999, Math.floor(Number(patch.priority) || 100)));
  }
  if (patch.is_active !== undefined) {
    sets.push('is_active = @is_active');
    params.is_active = parseStrictBoolean(patch.is_active, true) === true ? 1 : 0;
  }
  if (sets.length === 0) return existing;
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE chatbot_flows SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getChatbotFlowById(id);
}


function deleteChatbotFlow(id) {
  const db = getDb();
  return db.prepare('DELETE FROM chatbot_flows WHERE id = ?').run(Number(id)).changes > 0;
}


function incrementChatbotFlowHitCount(id) {
  if (!isDbOpen()) return;
  const db = getDb();
  db.prepare("UPDATE chatbot_flows SET hit_count = hit_count + 1, updated_at = datetime('now') WHERE id = ?").run(
    Number(id)
  );
}


function getChatbotState(sessionId, rawPeer) {
  if (!sessionId || !rawPeer || !isDbOpen()) return null;
  const db = getDb();
  const peerKey = canonicalPeerKey(rawPeer);
  if (!peerKey) return null;
  const row = db
    .prepare('SELECT * FROM chatbot_states WHERE session_id = ? AND peer_key = ?')
    .get(sessionId, peerKey);
  if (!row) return null;
  const expMs = Date.parse(`${String(row.expires_at).replace(' ', 'T')}Z`);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) {
    db.prepare('DELETE FROM chatbot_states WHERE session_id = ? AND peer_key = ?').run(sessionId, peerKey);
    return null;
  }
  return {
    ...row,
    context: parseJsonSafe(row.context_json || '{}', {}),
  };
}


function upsertChatbotState({
  session_id,
  peer,
  flow_id,
  current_step_id,
  context = {},
  timeout_minutes = 30,
} = {}) {
  const db = getDb();
  const peerKey = canonicalPeerKey(peer);
  if (!session_id || !peerKey || !flow_id || !current_step_id) return null;
  const mins = Math.max(1, Math.min(1440, Math.floor(Number(timeout_minutes) || 30)));
  const expiresAt = new Date(Date.now() + mins * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  db.prepare(
    `INSERT INTO chatbot_states (session_id, peer_key, flow_id, current_step_id, context_json, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(session_id, peer_key) DO UPDATE SET
       flow_id = excluded.flow_id,
       current_step_id = excluded.current_step_id,
       context_json = excluded.context_json,
       expires_at = excluded.expires_at,
       updated_at = datetime('now')`
  ).run(session_id, peerKey, Number(flow_id), String(current_step_id), JSON.stringify(context || {}), expiresAt);
  return getChatbotState(session_id, peerKey);
}


function clearChatbotState(sessionId, rawPeer) {
  if (!sessionId || !rawPeer || !isDbOpen()) return false;
  const db = getDb();
  const peerKey = canonicalPeerKey(rawPeer);
  if (!peerKey) return false;
  return (
    db.prepare('DELETE FROM chatbot_states WHERE session_id = ? AND peer_key = ?').run(sessionId, peerKey).changes > 0
  );
}


function listChatbotStates({ flowId = null, sessionId = null, limit = 100 } = {}) {
  if (!isDbOpen()) return [];
  const db = getDb();
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 300);
  const clauses = ["expires_at > datetime('now')"];
  const params = [];
  if (flowId) {
    clauses.push('flow_id = ?');
    params.push(Number(flowId));
  }
  if (sessionId) {
    clauses.push('session_id = ?');
    params.push(String(sessionId).trim());
  }
  params.push(safeLimit);
  return db
    .prepare(
      `SELECT session_id, peer_key, flow_id, current_step_id, context_json, expires_at, updated_at
       FROM chatbot_states
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, peer_key ASC
       LIMIT ?`
    )
    .all(...params)
    .map((r) => ({
      ...r,
      context: parseJsonSafe(r.context_json || '{}', {}),
    }));
}


function clearChatbotStatesByFlow(flowId, { peer = null } = {}) {
  if (!flowId || !isDbOpen()) return 0;
  const db = getDb();
  if (peer) {
    const peerKey = canonicalPeerKey(peer) || String(peer).trim();
    return db
      .prepare('DELETE FROM chatbot_states WHERE flow_id = ? AND peer_key = ?')
      .run(Number(flowId), peerKey).changes;
  }
  return db.prepare('DELETE FROM chatbot_states WHERE flow_id = ?').run(Number(flowId)).changes;
}


module.exports = {
  createTemplate,
  getTemplateById,
  listTemplates,
  queryTemplates,
  updateTemplate,
  deleteTemplate,
  createAutoReply,
  getAutoReplyById,
  listAutoReplies,
  queryAutoReplies,
  getActiveAutoReplies,
  incrementAutoReplyHitCount,
  updateAutoReply,
  deleteAutoReply,
  clearAutoReplyCooldownsByRule,
  getRecentPeerContextMessages,
  createScheduledMessage,
  getScheduledMessageById,
  listScheduledMessages,
  queryScheduledMessages,
  getDueScheduledMessages,
  updateScheduledMessage,
  touchScheduledMessageFirstDue,
  updateScheduledMessageStatus,
  deleteScheduledMessage,
  createScheduledCampaign,
  getScheduledCampaignById,
  listScheduledCampaigns,
  queryScheduledCampaigns,
  getDueScheduledCampaigns,
  recoverInterruptedCampaigns,
  getLatestCompletedTargetsForCampaign,
  updateScheduledCampaign,
  recordScheduledCampaignRun,
  recordScheduledCampaignRunsBulk,
  listScheduledCampaignRuns,
  queryScheduledCampaignRuns,
  prepareCampaignRunsCsvExport,
  deleteScheduledCampaign,
  listSmartSynonyms,
  getSmartSynonymById,
  createSmartSynonym,
  updateSmartSynonym,
  deleteSmartSynonym,
  listChatbotFlows,
  listActiveChatbotFlows,
  getChatbotFlowById,
  createChatbotFlow,
  updateChatbotFlow,
  deleteChatbotFlow,
  incrementChatbotFlowHitCount,
  getChatbotState,
  upsertChatbotState,
  clearChatbotState,
  listChatbotStates,
  clearChatbotStatesByFlow,
};
