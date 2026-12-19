const db = require('../config/db');
const WebhookService = require('../services/WebhookService');
const MessageComposer = require('../services/MessageComposerService');
const AutoReplySmartEngine = require('../services/AutoReplySmartEngine');
const SessionManager = require('../services/SessionManager');
const SchedulerService = require('../services/SchedulerService');
const QueueService = require('../services/QueueService');
const RealtimeBus = require('../services/RealtimeBus');

function resolveAutomationEmitOpts(item = {}) {
  if (item?.session_id) {
    return { scope: 'session', sessionId: item.session_id };
  }
  if (item?.is_shared === true || item?.is_shared === 1) {
    return { scope: 'all' };
  }
  if (item?.owner_user_id) {
    return { scope: 'user', userId: item.owner_user_id, includeMaster: true };
  }
  return { scope: 'master' };
}
const { isAdminOrMaster, canAccessTemplate, hasMinSessionPermission } = require('../middlewares/authMiddleware');
const mediaStore = require('../utils/mediaStore');
const { streamCsvExport } = require('../utils/csvStream');
const { sendServerError } = require('../utils/errorSanitizer');
const { formatRichContentSummary, validateRichPayloads } = require('../utils/richPayload');

const HHMM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const VAR_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/;
const ALLOWED_AUTO_REPLY_MATCH_TYPES = ['exact', 'contains', 'regex', 'smart'];

function extractRichSendOptions(rawBody = {}) {
  const src = rawBody.send_options && typeof rawBody.send_options === 'object' ? rawBody.send_options : rawBody;
  const out = {};
  if (src.sendMediaAsDocument === true || src.sendMediaAsDocument === 'true') out.sendMediaAsDocument = true;
  if (src.sendMediaAsSticker === true || src.sendMediaAsSticker === 'true') out.sendMediaAsSticker = true;
  if (src.sendAudioAsVoice === true || src.sendAudioAsVoice === 'true') out.sendAudioAsVoice = true;
  if (src.sendMediaAsHd === true || src.sendMediaAsHd === 'true') out.sendMediaAsHd = true;
  if (src.isViewOnce === true || src.isViewOnce === 'true') out.isViewOnce = true;
  if (src.sendVideoAsGif === true || src.sendVideoAsGif === 'true') out.sendVideoAsGif = true;
  const validated = validateRichPayloads(src);
  if (!validated.ok) {
    return { _validationError: validated.error };
  }
  if (validated.location) out.location = validated.location;
  if (validated.poll) out.poll = validated.poll;
  if (validated.contact) out.contact = validated.contact;
  if (validated.event) out.event = validated.event;
  if (validated.template) out.template = validated.template;
  if (validated.interactive) out.interactive = validated.interactive;
  return out;
}

function extractSingleTokenVarKey(tokenText) {
  const m = String(tokenText || '')
    .trim()
    .match(/^\{\{\s*([a-zA-Z0-9_-]+)(?:\|[^}]*)?\s*\}\}$/);
  return m ? m[1].toLowerCase() : null;
}

function validateAndBuildMessageTokenPayload(req, { existing = null } = {}) {
  const body = req.body || {};
  const isCreate = !existing;
  const out = {};

  if (isCreate || body.label !== undefined) {
    const label = String(body.label || '').trim();
    if (!label) return { status: 400, error: 'Label kata kunci wajib diisi' };
    if (label.length > 60) return { status: 400, error: 'Label kata kunci maksimal 60 karakter' };
    out.label = label;
  }

  if (isCreate || body.token_text !== undefined) {
    const token_text = String(body.token_text || '').trim();
    if (!token_text) return { status: 400, error: 'Teks sisipan (token) wajib diisi' };
    if (token_text.length > 1000) return { status: 400, error: 'Teks sisipan maksimal 1000 karakter' };
    out.token_text = token_text;
  }

  if (isCreate || body.category !== undefined) {
    const cat = String(body.category || 'umum').trim() || 'umum';
    if (cat.length > 40) return { status: 400, error: 'Kategori kata kunci maksimal 40 karakter' };
    out.category = cat;
  }

  if (isCreate || body.description !== undefined) {
    const desc = body.description !== null && body.description !== undefined ? String(body.description).trim() : '';
    if (desc.length > 160) return { status: 400, error: 'Keterangan kata kunci maksimal 160 karakter' };
    out.description = desc || null;
  }

  if (isCreate || body.default_value !== undefined) {
    const defVal = body.default_value !== null && body.default_value !== undefined ? String(body.default_value).trim() : '';
    if (defVal.length > 500) return { status: 400, error: 'Nilai default variabel maksimal 500 karakter' };
    out.default_value = defVal || null;
  }

  const effectiveTokenText = out.token_text !== undefined ? out.token_text : existing?.token_text || '';
  const effectiveDefaultValue = out.default_value !== undefined ? out.default_value : existing?.default_value || null;

  if (body.var_key !== undefined) {
    const rawVarKey = body.var_key ? String(body.var_key).trim().toLowerCase() : '';
    if (rawVarKey) {
      if (!VAR_KEY_PATTERN.test(rawVarKey)) {
        return { status: 400, error: 'Nama variabel hanya boleh huruf, angka, underscore (_), atau strip (-)' };
      }
      if (MessageComposer.BUILTIN_VAR_NAMES.has(rawVarKey)) {
        return { status: 400, error: `Variabel bawaan sistem "{{${rawVarKey}}}" tidak dapat ditimpa` };
      }
    }
    out.var_key = rawVarKey || null;
  } else if (isCreate && effectiveDefaultValue) {
    const derived = extractSingleTokenVarKey(effectiveTokenText);
    if (derived && !MessageComposer.BUILTIN_VAR_NAMES.has(derived)) {
      out.var_key = derived;
    }
  }

  if (isCreate || body.sort_order !== undefined) {
    const rawOrder = body.sort_order === '' || body.sort_order === undefined || body.sort_order === null ? 100 : Number(body.sort_order);
    if (!Number.isFinite(rawOrder) || rawOrder < -999 || rawOrder > 9999) {
      return { status: 400, error: 'Urutan tampil harus angka antara -999 hingga 9999' };
    }
    out.sort_order = Math.round(rawOrder);
  }

  if (isCreate || body.session_id !== undefined) {
    const sid = body.session_id ? String(body.session_id).trim() : null;
    if (sid) {
      if (!db.getSessionById(sid)) {
        return { status: 404, error: 'Sesi tidak ditemukan' };
      }
      if (!hasSessionAccess(req.auth, sid, { minPermission: 'operator' })) {
        return { status: 403, error: 'Anda tidak memiliki akses ke sesi ini' };
      }
    }
    out.session_id = sid;
  }

  if (req.auth?.type === 'apikey' && req.auth.role === 'session' && !out.session_id && (!existing || !existing.session_id)) {
    out.session_id = req.auth.sessionId;
  }
  const effectiveSessionId = out.session_id !== undefined ? out.session_id : existing?.session_id || null;
  if (isCreate) {
    const wantShared = db.parseStrictBoolean(body.is_shared, false) === true;
    out.is_shared = isAdminOrMaster(req.auth) ? wantShared : Boolean(effectiveSessionId && wantShared);
  } else {
    if (!isAdminOrMaster(req.auth) && !effectiveSessionId) {
      out.is_shared = false;
    } else if (body.is_shared !== undefined) {
      const nextShared = db.parseStrictBoolean(body.is_shared, existing.is_shared);
      if (isAdminOrMaster(req.auth) || effectiveSessionId) {
        out.is_shared = Boolean(nextShared);
      }
    }
  }

  return { ok: true, payload: out };
}

function parsePositiveIdParam(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function collectRowLocalRefs(row) {
  const refs = [];
  if (!row) return refs;
  if (row.media_url && String(row.media_url).startsWith('local://')) {
    refs.push(String(row.media_url).trim());
  }
  if (Array.isArray(row.media_items)) {
    for (const it of row.media_items) {
      const u = it?.url || it?.mediaUrl || it?.mediaRef;
      if (u && String(u).startsWith('local://')) refs.push(String(u).trim());
    }
  }
  return Array.from(new Set(refs));
}

function pruneUnreferencedLocalRefs(candidateRefs = []) {
  const obsolete = [];
  for (const ref of candidateRefs || []) {
    if (ref && String(ref).startsWith('local://') && !db.isLocalMediaRefReferencedAnywhere(ref)) {
      obsolete.push(ref);
    }
  }
  if (obsolete.length > 0) {
    mediaStore.deleteLocalMediaFiles(obsolete);
  }
}

function hasSessionAccess(auth, sessionId, { minPermission = 'viewer' } = {}) {
  if (isAdminOrMaster(auth)) return true;
  if (auth.type === 'apikey' && auth.sessionId) {
    return auth.sessionId === sessionId;
  }
  if (auth.userId) {
    const perm = db.getUserSessionPermission(auth.userId, sessionId);
    return hasMinSessionPermission(perm, minPermission);
  }
  return false;
}

function getAccessibleSessionIds(auth) {
  if (isAdminOrMaster(auth)) return null;
  if (auth.type === 'apikey' && auth.sessionId) {
    return [auth.sessionId];
  }
  if (auth.userId) {
    return db.getUserSessionIds(auth.userId);
  }
  return [];
}

function normalizeScheduleDate(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  let normalized = str;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(normalized)) {
    // Naive datetime inputs without timezone offset come from WIB console UI -> interpret as UTC+07:00.
    normalized = `${normalized.replace(' ', 'T')}+07:00`;
  }
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString().slice(0, 19).replace('T', ' ');
}

async function listTemplates(req, res) {
  try {
    const isAdmin = isAdminOrMaster(req.auth);
    const accessibleSessionIds = getAccessibleSessionIds(req.auth);
    const filterSessionId = req.query.session_id ? String(req.query.session_id).trim() : '';
    if (filterSessionId && !hasSessionAccess(req.auth, filterSessionId)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke sesi ini' });
    }
    const hasPagination =
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.q !== undefined ||
      req.query.category !== undefined;
    const result = db.queryTemplates({
      userId: req.auth.userId || null,
      isAdmin,
      accessibleSessionIds,
      session_id: filterSessionId,
      q: req.query.q ? String(req.query.q).trim() : '',
      category: req.query.category ? String(req.query.category).trim() : '',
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

async function getTemplate(req, res) {
  try {
    const id = Number(req.params.id);
    const tpl = db.getTemplateById(id);
    if (!tpl) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (!canAccessTemplate(req.auth, tpl)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke template ini' });
    }
    return res.json({ success: true, data: tpl });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createTemplate(req, res) {
  try {
    const title = String(req.body?.title || '').trim();
    const category = String(req.body?.category || 'umum').trim() || 'umum';
    const body = String(req.body?.body || '').trim();
    const rawSessionId = req.body?.session_id ? String(req.body.session_id).trim() : null;
    const session_id =
      rawSessionId || (req.auth?.type === 'apikey' && req.auth.role === 'session' ? req.auth.sessionId : null);
    const variants = Array.isArray(req.body?.variants) ? req.body.variants : [];
    const wantShared =
      isAdminOrMaster(req.auth) && db.parseStrictBoolean(req.body?.is_shared, false) === true;

    if (!title || !body) {
      return res.status(400).json({ success: false, error: 'Judul dan isi template wajib diisi' });
    }
    if (session_id) {
      if (!db.getSessionById(session_id)) {
        return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
      }
      if (!hasSessionAccess(req.auth, session_id, { minPermission: 'operator' })) {
        return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke sesi ini' });
      }
    }

    const created = db.createTemplate({
      owner_user_id: req.auth.userId || null,
      session_id,
      title,
      category,
      body,
      variants,
      is_shared: wantShared,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'template.create',
      target: String(created.id),
      detail: `${title} (${session_id || 'global'})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'template',
        action: 'created',
        id: created.id,
        session_id: created.session_id || null,
        is_shared: Boolean(created.is_shared),
      },
      resolveAutomationEmitOpts(created)
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateTemplate(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID template tidak valid' });
    }
    const existing = db.getTemplateById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (!canAccessTemplate(req.auth, existing, { forWrite: true })) {
      return res.status(403).json({ success: false, error: 'Hanya pembuat template, pemilik sesi, atau admin yang dapat mengubah' });
    }

    const patch = {};
    if (req.body?.title !== undefined) {
      const cleanTitle = String(req.body.title).trim();
      if (!cleanTitle) {
        return res.status(400).json({ success: false, error: 'Judul template tidak boleh kosong' });
      }
      patch.title = cleanTitle;
    }
    if (req.body?.category !== undefined) {
      patch.category = String(req.body.category).trim() || 'umum';
    }
    if (req.body?.body !== undefined) {
      const cleanBody = String(req.body.body).trim();
      if (!cleanBody) {
        return res.status(400).json({ success: false, error: 'Isi template tidak boleh kosong' });
      }
      patch.body = cleanBody;
    }
    if (req.body?.variants !== undefined) {
      patch.variants = Array.isArray(req.body.variants) ? req.body.variants : [];
    }
    if (req.body?.is_shared !== undefined && isAdminOrMaster(req.auth)) {
      patch.is_shared = db.parseStrictBoolean(req.body.is_shared, existing.is_shared);
    }
    if (req.body?.session_id !== undefined) {
      const nextSid = req.body.session_id ? String(req.body.session_id).trim() : null;
      if (nextSid) {
        if (!db.getSessionById(nextSid)) {
          return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
        }
        if (!hasSessionAccess(req.auth, nextSid, { minPermission: 'operator' })) {
          return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke sesi ini' });
        }
      }
      patch.session_id = nextSid;
    }

    const updated = db.updateTemplate(id, patch);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'template.update',
      target: String(id),
      detail: updated?.title || existing.title,
      ip_address: req.ip || null,
    });
    const tplTarget = updated || existing;
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'template',
        action: 'updated',
        id,
        session_id: tplTarget.session_id || null,
        is_shared: Boolean(tplTarget.is_shared),
      },
      resolveAutomationEmitOpts(tplTarget)
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteTemplate(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID template tidak valid' });
    }
    const existing = db.getTemplateById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (!canAccessTemplate(req.auth, existing, { forWrite: true })) {
      return res.status(403).json({ success: false, error: 'Hanya pembuat template, pemilik sesi, atau admin yang dapat menghapus' });
    }
    db.deleteTemplate(id);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'template.delete',
      target: String(id),
      detail: existing.title,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'template',
        action: 'deleted',
        id,
        session_id: existing.session_id || null,
        is_shared: Boolean(existing.is_shared),
      },
      resolveAutomationEmitOpts(existing)
    );
    return res.json({ success: true, message: 'Template dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listMessageTokens(req, res) {
  try {
    const isAdmin = isAdminOrMaster(req.auth);
    const accessibleSessionIds = getAccessibleSessionIds(req.auth);
    const filterSessionId = req.query.session_id ? String(req.query.session_id).trim() : '';
    if (filterSessionId && filterSessionId !== '__global__' && !hasSessionAccess(req.auth, filterSessionId)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke sesi ini' });
    }
    const includeGlobal = db.parseStrictBoolean(req.query.include_global, true) !== false;
    const hasPagination =
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.q !== undefined ||
      req.query.category !== undefined;
    const result = db.queryMessageTokens({
      userId: req.auth.userId || null,
      isAdmin,
      accessibleSessionIds,
      session_id: filterSessionId,
      include_global: includeGlobal,
      q: req.query.q ? String(req.query.q).trim() : '',
      category: req.query.category ? String(req.query.category).trim() : '',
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

async function createMessageToken(req, res) {
  try {
    const verdict = validateAndBuildMessageTokenPayload(req);
    if (!verdict.ok) {
      return res.status(verdict.status).json({ success: false, error: verdict.error });
    }
    const created = db.createMessageToken({
      owner_user_id: req.auth.userId || null,
      ...verdict.payload,
      is_system: false,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message_token.create',
      target: created.session_id || 'global',
      detail: `Tambah kata kunci "${created.label}" -> ${created.token_text.slice(0, 80)}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'token',
        action: 'created',
        id: created.id,
        session_id: created.session_id || null,
        is_shared: Boolean(created.is_shared),
      },
      resolveAutomationEmitOpts(created)
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateMessageToken(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID kata kunci tidak valid' });
    }
    const existing = db.getMessageTokenById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Kata kunci tidak ditemukan' });
    }
    if (!canAccessTemplate(req.auth, existing, { forWrite: true })) {
      return res.status(403).json({
        success: false,
        error: 'Hanya pembuat, pemilik sesi, atau admin yang dapat mengubah kata kunci ini',
      });
    }
    const verdict = validateAndBuildMessageTokenPayload(req, { existing });
    if (!verdict.ok) {
      return res.status(verdict.status).json({ success: false, error: verdict.error });
    }
    const updated = db.updateMessageToken(id, verdict.payload);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message_token.update',
      target: updated.session_id || 'global',
      detail: `Ubah kata kunci #${id} "${updated.label}"`,
      ip_address: req.ip || null,
    });
    const tokTarget = updated || existing;
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'token',
        action: 'updated',
        id,
        session_id: tokTarget.session_id || null,
        is_shared: Boolean(tokTarget.is_shared),
      },
      resolveAutomationEmitOpts(tokTarget)
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteMessageToken(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID kata kunci tidak valid' });
    }
    const existing = db.getMessageTokenById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Kata kunci tidak ditemukan' });
    }
    if (!canAccessTemplate(req.auth, existing, { forWrite: true })) {
      return res.status(403).json({
        success: false,
        error: 'Hanya pembuat, pemilik sesi, atau admin yang dapat menghapus kata kunci ini',
      });
    }
    db.deleteMessageToken(id);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message_token.delete',
      target: existing.session_id || 'global',
      detail: `Hapus kata kunci #${id} "${existing.label}"`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      {
        type: 'token',
        action: 'deleted',
        id,
        session_id: existing.session_id || null,
        is_shared: Boolean(existing.is_shared),
      },
      resolveAutomationEmitOpts(existing)
    );
    return res.json({ success: true, message: 'Kata kunci dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function restoreDefaultMessageTokens(req, res) {
  try {
    if (!isAdminOrMaster(req.auth)) {
      return res.status(403).json({
        success: false,
        error: 'Hanya admin yang dapat memulihkan kata kunci bawaan global',
      });
    }
    const result = db.restoreDefaultMessageTokens();
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message_token.restore',
      target: 'global',
      detail: `Pulihkan ${result.addedCount} kata kunci bawaan`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'token', action: 'restored', session_id: null, is_shared: true },
      { scope: 'all' }
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listAutoReplies(req, res) {
  try {
    const session_id = req.query.session_id ? String(req.query.session_id).trim() : undefined;
    if (session_id && !hasSessionAccess(req.auth, session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const session_ids = getAccessibleSessionIds(req.auth);
    const hasPagination =
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.q !== undefined ||
      req.query.isActive !== undefined;
    const result = db.queryAutoReplies({
      session_id,
      ...(Array.isArray(session_ids) && !session_id ? { session_ids } : {}),
      q: req.query.q ? String(req.query.q).trim() : '',
      isActive: req.query.isActive,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : hasPagination ? 25 : 200,
    });
    return res.json({
      success: true,
      data: mediaStore.annotateMediaAvailabilityList(result.rows),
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

async function getAutoReply(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID auto-reply tidak valid' });
    }
    const row = db.getAutoReplyById(id);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Aturan auto-reply tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, row.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    return res.json({ success: true, data: mediaStore.annotateMediaAvailability(row) });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createAutoReply(req, res) {
  let newlyCreatedRefs = [];
  try {
    const body = req.body || {};
    const session_id = String(body.session_id || '').trim();
    const is_fallback = db.parseStrictBoolean(body.is_fallback, false) === true;
    const rawKeyword = String(body.keyword || '').trim();
    const keyword = is_fallback && !rawKeyword ? '*' : rawKeyword;
    const match_type = ALLOWED_AUTO_REPLY_MATCH_TYPES.includes(body.match_type) ? body.match_type : 'contains';
    const reply_text = String(body.reply_text || '').trim();
    const is_active = db.parseStrictBoolean(body.is_active, true);
    const active_start = body.active_start ? String(body.active_start).trim() : null;
    const active_end = body.active_end ? String(body.active_end).trim() : null;
    const cooldown_seconds = Math.max(0, Math.floor(Number(body.cooldown_seconds) || 0));
    const parsedPriority =
      body.priority !== undefined && body.priority !== '' && body.priority !== null ? Number(body.priority) : NaN;
    const priority = Number.isFinite(parsedPriority) ? Math.floor(parsedPriority) : 100;
    const active_days = body.active_days ?? null;
    const reply_as_quote = body.reply_as_quote === undefined ? true : db.parseStrictBoolean(body.reply_as_quote, true);
    const allow_groups = db.parseStrictBoolean(body.allow_groups, false) === true;

    if (!session_id || (!is_fallback && !keyword) || !reply_text) {
      return res.status(400).json({
        success: false,
        error: 'session_id, keyword, dan reply_text wajib diisi',
      });
    }
    if (!is_fallback && match_type === 'regex') {
      const rxCheck = MessageComposer.validateSafeRegexPattern(keyword);
      if (!rxCheck.ok) {
        return res.status(400).json({ success: false, error: rxCheck.error });
      }
    }
    if ((active_start && !HHMM_PATTERN.test(active_start)) || (active_end && !HHMM_PATTERN.test(active_end))) {
      return res.status(400).json({ success: false, error: 'Format jam aktif wajib HH:MM (mis. 08:00)' });
    }
    if (!db.getSessionById(session_id)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    let resolvedMediaUrl = null;
    const mediaResolution = await mediaStore.resolveOutboundMediaItems(body, {
      validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
      onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, session_id),
    });
    if (!mediaResolution.ok) {
      return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
    }
    newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
    resolvedMediaUrl = mediaResolution.primary?.url || null;

    const created = db.createAutoReply({
      session_id,
      keyword,
      match_type,
      reply_text,
      is_active,
      media_url: resolvedMediaUrl,
      active_start,
      active_end,
      cooldown_seconds,
      priority,
      active_days,
      reply_as_quote,
      allow_groups,
      is_fallback,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'autoreply.create',
      target: session_id,
      detail: `Keyword "${keyword}"`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'auto_reply', action: 'created', id: created?.id || null, session_id },
      { scope: 'session', sessionId: session_id }
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return sendServerError(res, err);
  }
}

async function updateAutoReply(req, res) {
  let newlyCreatedRefs = [];
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID aturan auto-reply tidak valid' });
    }
    const existing = db.getAutoReplyById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Aturan auto-reply tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    const body = req.body || {};
    const patch = {};
    const oldMediaRef = existing.media_url && String(existing.media_url).startsWith('local://') ? existing.media_url : null;
    if (body.keyword !== undefined) {
      const kw = String(body.keyword || '').trim();
      const effectiveFallback = body.is_fallback !== undefined ? db.parseStrictBoolean(body.is_fallback, existing.is_fallback) : existing.is_fallback;
      if (!kw && !effectiveFallback) return res.status(400).json({ success: false, error: 'Keyword tidak boleh kosong' });
      patch.keyword = kw || '*';
    }
    if (body.match_type !== undefined) {
      patch.match_type = ALLOWED_AUTO_REPLY_MATCH_TYPES.includes(body.match_type) ? body.match_type : 'contains';
    }
    const nextMatchType = patch.match_type || existing.match_type;
    const nextKeyword = patch.keyword !== undefined ? patch.keyword : existing.keyword;
    const nextFallback = body.is_fallback !== undefined ? db.parseStrictBoolean(body.is_fallback, existing.is_fallback) : existing.is_fallback;
    if (!nextFallback && nextMatchType === 'regex') {
      const rxCheck = MessageComposer.validateSafeRegexPattern(nextKeyword);
      if (!rxCheck.ok) {
        return res.status(400).json({ success: false, error: rxCheck.error });
      }
    }
    if (body.priority !== undefined) {
      const parsedPrio = body.priority === '' || body.priority === null ? NaN : Number(body.priority);
      patch.priority = Number.isFinite(parsedPrio) ? Math.floor(parsedPrio) : 100;
    }
    if (body.active_days !== undefined) {
      patch.active_days = body.active_days;
    }
    if (body.reply_as_quote !== undefined) {
      patch.reply_as_quote = db.parseStrictBoolean(body.reply_as_quote, true);
    }
    if (body.allow_groups !== undefined) {
      patch.allow_groups = db.parseStrictBoolean(body.allow_groups, false);
    }
    if (body.is_fallback !== undefined) {
      patch.is_fallback = db.parseStrictBoolean(body.is_fallback, false);
    }
    if (body.reply_text !== undefined) {
      const rt = String(body.reply_text || '').trim();
      if (!rt) return res.status(400).json({ success: false, error: 'Teks balasan tidak boleh kosong' });
      patch.reply_text = rt;
    }
    if (body.is_active !== undefined) {
      patch.is_active = db.parseStrictBoolean(body.is_active, existing.is_active);
    }
    const hasMediaChange =
      body.media_url !== undefined ||
      body.mediaUrl !== undefined ||
      body.mediaBase64 !== undefined ||
      body.media_base64 !== undefined ||
      body.mediaItems !== undefined;
    if (body.clearMedia === true || body.media_url === null || body.media_url === '') {
      patch.media_url = null;
    } else if (hasMediaChange) {
      const mediaResolution = await mediaStore.resolveOutboundMediaItems(body, {
        validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
        onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, existing.session_id),
      });
      if (!mediaResolution.ok) {
        return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
      }
      newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
      patch.media_url = mediaResolution.primary?.url || null;
    }
    if (body.active_start !== undefined) {
      const val = body.active_start ? String(body.active_start).trim() : null;
      if (val && !HHMM_PATTERN.test(val)) {
        return res.status(400).json({ success: false, error: 'Format active_start wajib HH:MM' });
      }
      patch.active_start = val;
    }
    if (body.active_end !== undefined) {
      const val = body.active_end ? String(body.active_end).trim() : null;
      if (val && !HHMM_PATTERN.test(val)) {
        return res.status(400).json({ success: false, error: 'Format active_end wajib HH:MM' });
      }
      patch.active_end = val;
    }
    if (body.cooldown_seconds !== undefined) {
      patch.cooldown_seconds = Math.max(0, Math.floor(Number(body.cooldown_seconds) || 0));
    }

    const updated = db.updateAutoReply(id, patch);
    if (typeof db.clearAutoReplyCooldownsByRule === 'function') {
      db.clearAutoReplyCooldownsByRule(existing.session_id, id);
    }
    if (typeof SessionManager.clearAutoReplyRuleCooldowns === 'function') {
      SessionManager.clearAutoReplyRuleCooldowns(existing.session_id, id);
    }
    if (oldMediaRef && patch.media_url !== undefined && patch.media_url !== oldMediaRef) {
      pruneUnreferencedLocalRefs([oldMediaRef]);
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'autoreply.update',
      target: existing.session_id,
      detail: `Update aturan #${id} (${updated.keyword})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'auto_reply', action: 'updated', id, session_id: existing.session_id },
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return sendServerError(res, err);
  }
}

async function deleteAutoReply(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID aturan auto-reply tidak valid' });
    }
    const existing = db.getAutoReplyById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Aturan auto-reply tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    const oldRefs = collectRowLocalRefs(existing);
    db.deleteAutoReply(id);
    if (typeof db.clearAutoReplyCooldownsByRule === 'function') {
      db.clearAutoReplyCooldownsByRule(existing.session_id, id);
    }
    if (typeof SessionManager.clearAutoReplyRuleCooldowns === 'function') {
      SessionManager.clearAutoReplyRuleCooldowns(existing.session_id, id);
    }
    pruneUnreferencedLocalRefs(oldRefs);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'autoreply.delete',
      target: existing.session_id,
      detail: `Hapus aturan #${id} (${existing.keyword})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'auto_reply', action: 'deleted', id, session_id: existing.session_id },
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, message: 'Aturan auto-reply dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function testAutoReplyMatch(req, res) {
  try {
    const body = req.body || {};
    const session_id = String(body.session_id || '').trim();
    const message = String(body.message || '').trim();
    const isGroup = db.parseStrictBoolean(body.is_group, false) === true;
    const onlyDraft = db.parseStrictBoolean(body.only_draft, false) === true;
    const contextMessages = Array.isArray(body.context_messages) ? body.context_messages.slice(0, 6) : [];

    if (!session_id || !message) {
      return res.status(400).json({
        success: false,
        error: 'session_id dan message wajib diisi untuk simulasi',
      });
    }
    const session = db.getSessionById(session_id);
    if (!session) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    let rules = onlyDraft ? [] : db.getActiveAutoReplies(session_id);
    if (body.draft_rule && typeof body.draft_rule === 'object') {
      const dr = body.draft_rule;
      const drFallback = db.parseStrictBoolean(dr.is_fallback, false) === true;
      const drKw = String(dr.keyword || '').trim() || (drFallback ? '*' : '');
      const drMatchType = ALLOWED_AUTO_REPLY_MATCH_TYPES.includes(dr.match_type) ? dr.match_type : 'smart';
      if (!drFallback && drMatchType === 'regex' && drKw) {
        const rxCheck = MessageComposer.validateSafeRegexPattern(drKw);
        if (!rxCheck.ok) {
          return res.status(400).json({ success: false, error: rxCheck.error });
        }
      }
      if (drKw) {
        const draftId = dr.id ? Number(dr.id) : -1;
        const draftRuleObj = {
          id: draftId,
          session_id,
          keyword: drKw,
          match_type: drMatchType,
          reply_text: String(dr.reply_text || '').trim() || '(Contoh balasan draft)',
          is_active: true,
          priority: Number.isFinite(Number(dr.priority)) ? Math.floor(Number(dr.priority)) : 100,
          active_days: dr.active_days ?? null,
          active_start: dr.active_start ? String(dr.active_start).trim() : null,
          active_end: dr.active_end ? String(dr.active_end).trim() : null,
          allow_groups: db.parseStrictBoolean(dr.allow_groups, false) === true,
          is_fallback: drFallback,
          isDraft: true,
        };
        rules = rules.filter((r) => Number(r.id) !== draftId);
        rules.unshift(draftRuleObj);
      }
    }

    rules.sort((a, b) => {
      if (Boolean(a.is_fallback) !== Boolean(b.is_fallback)) return a.is_fallback ? 1 : -1;
      const pa = Number(a.priority ?? 100);
      const pb = Number(b.priority ?? 100);
      if (pa !== pb) return pa - pb;
      return Number(a.id || 0) - Number(b.id || 0);
    });

    const isAllowed = (rule) => SessionManager._isAutoReplyInScheduleAndAllowed(rule, { isGroup });
    const allowedNormal = rules.filter((r) => !r.is_fallback && isAllowed(r));
    const allowedFallback = rules.filter((r) => r.is_fallback && isAllowed(r));

    const { winner, candidates } = AutoReplySmartEngine.selectBestMatchingRule(allowedNormal, message, {
      hasText: true,
      contextMessages,
    });

    let matchedRule = winner ? winner.rule : null;
    let matchedBy = winner ? 'rule' : null;
    let matchDetails = winner ? winner.evalRes : null;

    if (!matchedRule && allowedFallback.length > 0) {
      matchedRule = allowedFallback[0];
      matchedBy = 'fallback';
      matchDetails = {
        matched: true,
        score: 1,
        reason: 'Memicu aturan fallback karena tidak ada kata kunci lain yang cocok',
      };
    }

    const renderedReply = matchedRule
      ? MessageComposer.composeMessage({
          body: matchedRule.reply_text,
          variables: {
            nama: body.sample_name || 'Bapak/Ibu',
            pengirim: '6281234567890',
            nomor: '6281234567890',
            pesan: message,
            kata_kunci: matchedRule.keyword,
          },
          session,
        })
      : '';

    return res.json({
      success: true,
      data: {
        matched: Boolean(matchedRule),
        matchedBy,
        rule: matchedRule
          ? {
              id: matchedRule.id,
              keyword: matchedRule.keyword,
              match_type: matchedRule.match_type,
              priority: matchedRule.priority,
              is_fallback: Boolean(matchedRule.is_fallback),
              isDraft: Boolean(matchedRule.isDraft),
            }
          : null,
        matchDetails,
        renderedReply,
        candidates: candidates.slice(0, 5).map((c) => ({
          id: c.rule.id,
          keyword: c.rule.keyword,
          match_type: c.rule.match_type,
          priority: c.rule.priority,
          isDraft: Boolean(c.rule.isDraft),
          score: c.evalRes.score,
          rankingScore: c.evalRes.rankingScore,
          reason: c.evalRes.reason,
          matchedClause: c.evalRes.matchedClause || c.rule.keyword,
        })),
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listSchedules(req, res) {
  try {
    const session_id = req.query.session_id ? String(req.query.session_id).trim() : undefined;
    if (session_id && !hasSessionAccess(req.auth, session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const session_ids = getAccessibleSessionIds(req.auth);
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const result = db.queryScheduledMessages({
      session_id,
      ...(Array.isArray(session_ids) && !session_id ? { session_ids } : {}),
      status: req.query.status ? String(req.query.status).trim() : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : hasPagination ? 25 : 200,
    });
    return res.json({
      success: true,
      data: mediaStore.annotateMediaAvailabilityList(result.rows),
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

async function getSchedule(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID jadwal tidak valid' });
    }
    const row = db.getScheduledMessageById(id);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Jadwal tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, row.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    return res.json({ success: true, data: mediaStore.annotateMediaAvailability(row) });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function cloneSchedule(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID jadwal tidak valid' });
    }
    const source = db.getScheduledMessageById(id);
    if (!source) {
      return res.status(404).json({ success: false, error: 'Jadwal tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, source.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    let scheduledAt;
    if (req.body?.scheduled_at !== undefined && req.body?.scheduled_at !== null && req.body?.scheduled_at !== '') {
      scheduledAt = normalizeScheduleDate(req.body.scheduled_at);
      if (!scheduledAt) {
        return res.status(400).json({ success: false, error: 'Format tanggal scheduled_at tidak valid' });
      }
    } else {
      scheduledAt = new Date(Date.now() + 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    }
    const created = db.createScheduledMessage({
      session_id: source.session_id,
      target_number: source.target_number,
      message_type: source.message_type || 'text',
      content: source.content || '',
      media_url: source.media_url || null,
      media_items: source.media_items || [],
      send_options: source.send_options || {},
      scheduled_at: scheduledAt,
      created_by: req.auth.actor || null,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'schedule.clone',
      target: source.session_id,
      detail: `Duplikat jadwal #${id} -> #${created.id} (${source.target_number})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'schedule:updated',
      RealtimeBus.buildSafeSchedulePayload(created, { action: 'created' }),
      { scope: 'session', sessionId: source.session_id }
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createSchedule(req, res) {
  let newlyCreatedRefs = [];
  try {
    const session_id = String(req.body?.session_id || '').trim();
    const target_number = String(req.body?.target_number || req.body?.to || '').trim();
    const content = String(req.body?.content || req.body?.message || '').trim();
    const scheduled_at = normalizeScheduleDate(req.body?.scheduled_at);

    if (!session_id || !target_number || !scheduled_at) {
      return res.status(400).json({
        success: false,
        error: 'session_id, target_number, content/media, dan scheduled_at (tanggal valid) wajib diisi',
      });
    }
    if (!db.getSessionById(session_id)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    const mediaResolution = await mediaStore.resolveOutboundMediaItems(req.body, {
      validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
      onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, session_id),
    });
    if (!mediaResolution.ok) {
      return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
    }
    newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
    const mediaItems = mediaResolution.items;
    const primaryMedia = mediaResolution.primary;
    const sendOptions = extractRichSendOptions(req.body);
    if (sendOptions._validationError) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({ success: false, error: sendOptions._validationError });
    }
    const richSummary = formatRichContentSummary({
      hasMedia: mediaItems.length > 0,
      location: sendOptions.location || null,
      poll: sendOptions.poll || null,
      contact: sendOptions.contact || null,
      event: sendOptions.event || null,
    });
    const hasRichObject = Boolean(sendOptions.location || sendOptions.poll || sendOptions.contact || sendOptions.event);

    if (!content && mediaItems.length === 0 && !hasRichObject) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({
        success: false,
        error: 'Isi pesan atau lampiran media wajib diisi',
      });
    }

    const created = db.createScheduledMessage({
      session_id,
      target_number,
      message_type: richSummary.messageType,
      content: content || richSummary.preview,
      media_url: primaryMedia?.url || null,
      media_items: mediaItems,
      send_options: sendOptions,
      scheduled_at,
      created_by: req.auth.actor || null,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'schedule.create',
      target: session_id,
      detail: `Untuk ${target_number} pada ${scheduled_at}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'schedule:updated',
      RealtimeBus.buildSafeSchedulePayload(created, { action: 'created' }),
      { scope: 'session', sessionId: session_id }
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return sendServerError(res, err);
  }
}

async function updateSchedule(req, res) {
  let newlyCreatedRefs = [];
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledMessageById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Jadwal tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (existing.status === 'dispatched') {
      return res.status(409).json({ success: false, error: 'Jadwal yang sudah dieksekusi tidak dapat diedit' });
    }

    const patch = {};
    if (req.body?.target_number !== undefined || req.body?.to !== undefined) {
      const target = String(req.body?.target_number ?? req.body?.to ?? '').trim();
      if (!target) {
        return res.status(400).json({ success: false, error: 'target_number tidak boleh kosong' });
      }
      patch.target_number = target;
    }
    if (req.body?.content !== undefined || req.body?.message !== undefined) {
      patch.content = String(req.body?.content ?? req.body?.message ?? '').trim();
    }
    if (req.body?.scheduled_at !== undefined) {
      const normalized = normalizeScheduleDate(req.body.scheduled_at);
      if (!normalized) {
        return res.status(400).json({ success: false, error: 'Format tanggal scheduled_at tidak valid' });
      }
      patch.scheduled_at = normalized;
      if (['cancelled', 'failed'].includes(existing.status)) {
        patch.status = 'pending';
        patch.error_message = null;
        patch.first_due_at = null;
      }
    }

    const hasExplicitMedia =
      req.body?.mediaItems !== undefined ||
      req.body?.media_items !== undefined ||
      req.body?.attachments !== undefined ||
      req.body?.media_url !== undefined ||
      req.body?.mediaUrl !== undefined ||
      req.body?.mediaBase64 !== undefined ||
      req.body?.media_base64 !== undefined;

    if (req.body?.clearMedia === true) {
      patch.media_url = null;
      patch.media_items = [];
      patch.message_type = 'text';
    } else if (hasExplicitMedia) {
      const mediaResolution = await mediaStore.resolveOutboundMediaItems(req.body, {
        validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
        onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, existing.session_id),
      });
      if (!mediaResolution.ok) {
        return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
      }
      newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
      if (mediaResolution.items.length > 0) {
        patch.media_url = mediaResolution.primary.url;
        patch.media_items = mediaResolution.items;
        patch.message_type = 'media';
      } else {
        patch.media_url = null;
        patch.media_items = [];
        patch.message_type = 'text';
      }
    }

    const hasSendOptsPatch =
      req.body?.send_options !== undefined ||
      req.body?.sendMediaAsDocument !== undefined ||
      req.body?.sendMediaAsSticker !== undefined ||
      req.body?.sendAudioAsVoice !== undefined ||
      req.body?.sendMediaAsHd !== undefined ||
      req.body?.isViewOnce !== undefined ||
      req.body?.sendVideoAsGif !== undefined ||
      req.body?.location !== undefined ||
      req.body?.poll !== undefined ||
      req.body?.contact !== undefined ||
      req.body?.event !== undefined;
    const nextSchedSendOpts = hasSendOptsPatch
      ? extractRichSendOptions(req.body)
      : existing.send_options || {};
    if (nextSchedSendOpts._validationError) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({ success: false, error: nextSchedSendOpts._validationError });
    }
    const schedHasRich = Boolean(
      nextSchedSendOpts?.location ||
        nextSchedSendOpts?.poll ||
        nextSchedSendOpts?.contact ||
        nextSchedSendOpts?.event
    );
    const effectiveContent = patch.content !== undefined ? patch.content : String(existing.content || '').trim();
    const effectiveMediaCount =
      patch.media_items !== undefined
        ? patch.media_items.length
        : Array.isArray(existing.media_items) && existing.media_items.length > 0
          ? existing.media_items.length
          : existing.media_url
            ? 1
            : 0;
    if (!effectiveContent && effectiveMediaCount === 0 && !schedHasRich) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({ success: false, error: 'Isi pesan atau lampiran media wajib ada' });
    }

    if (hasSendOptsPatch) {
      patch.send_options = nextSchedSendOpts;
      const schedSummary = formatRichContentSummary({
        hasMedia: effectiveMediaCount > 0,
        location: nextSchedSendOpts.location || null,
        poll: nextSchedSendOpts.poll || null,
        contact: nextSchedSendOpts.contact || null,
        event: nextSchedSendOpts.event || null,
      });
      patch.message_type = schedSummary.messageType;
      if (!effectiveContent && schedSummary.preview) {
        patch.content = schedSummary.preview;
      }
    }

    const oldRefs = collectRowLocalRefs(existing);
    const updated = db.updateScheduledMessage(id, patch);
    if (patch.media_items !== undefined || patch.media_url === null) {
      pruneUnreferencedLocalRefs(oldRefs);
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'schedule.update',
      target: existing.session_id,
      detail: `Edit jadwal #${id}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'schedule:updated',
      RealtimeBus.buildSafeSchedulePayload(updated || existing, { action: 'updated' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return sendServerError(res, err);
  }
}

async function cancelSchedule(req, res) {
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledMessageById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Jadwal tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (existing.status !== 'pending') {
      return res.status(400).json({
        success: false,
        error: `Jadwal berstatus ${existing.status} tidak dapat dibatalkan`,
      });
    }

    const updated = db.updateScheduledMessageStatus(id, 'cancelled', 'Dibatalkan oleh pengguna');
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'schedule.cancel',
      target: existing.session_id,
      detail: `Batalkan jadwal #${id} (${existing.target_number})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'schedule:updated',
      RealtimeBus.buildSafeSchedulePayload(updated || existing, { action: 'cancelled' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteSchedule(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID jadwal tidak valid' });
    }
    const existing = db.getScheduledMessageById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Jadwal tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    const oldRefs = collectRowLocalRefs(existing);
    db.deleteScheduledMessage(id);
    pruneUnreferencedLocalRefs(oldRefs);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'schedule.delete',
      target: existing.session_id,
      detail: `Hapus jadwal #${id} (${existing.target_number})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'schedule:updated',
      RealtimeBus.buildSafeSchedulePayload(existing, { action: 'deleted' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, message: 'Jadwal pesan dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function previewTemplateVariations(req, res) {
  try {
    const body = String(req.body?.body || '').trim();
    const variants = Array.isArray(req.body?.variants) ? req.body.variants : [];
    const variables = req.body?.variables && typeof req.body.variables === 'object' ? req.body.variables : {};
    const count = req.body?.count ? Number(req.body.count) : 3;
    const reqSessionId = req.body?.session_id ? String(req.body.session_id).trim() : null;
    if (reqSessionId) {
      if (!hasSessionAccess(req.auth, reqSessionId)) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
    }
    const session = reqSessionId ? db.getSessionById(reqSessionId) : null;

    if (!body && variants.length === 0) {
      return res.status(400).json({ success: false, error: 'Isi pesan wajib diisi untuk pratinjau' });
    }

    const previews = MessageComposer.previewVariations({
      body,
      variants,
      variables,
      session,
      count,
    });
    const requiredVariables = MessageComposer.extractVariableNames([body, ...variants]);
    return res.json({
      success: true,
      data: {
        previews,
        requiredVariables,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listCampaigns(req, res) {
  try {
    const session_id = req.query.session_id ? String(req.query.session_id).trim() : undefined;
    if (session_id && !hasSessionAccess(req.auth, session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const session_ids = getAccessibleSessionIds(req.auth);
    const hasPagination =
      req.query.page !== undefined ||
      req.query.limit !== undefined ||
      req.query.q !== undefined;
    const result = db.queryScheduledCampaigns({
      session_id,
      ...(Array.isArray(session_ids) && !session_id ? { session_ids } : {}),
      status: req.query.status ? String(req.query.status).trim() : undefined,
      q: req.query.q ? String(req.query.q).trim() : '',
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : hasPagination ? 25 : 200,
    });
    return res.json({
      success: true,
      data: mediaStore.annotateMediaAvailabilityList(result.rows),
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

async function getCampaign(req, res) {
  try {
    const id = Number(req.params.id);
    const campaign = db.getScheduledCampaignById(id);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, campaign.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    return res.json({ success: true, data: mediaStore.annotateMediaAvailability(campaign) });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createCampaign(req, res) {
  let newlyCreatedRefs = [];
  try {
    const session_id = String(req.body?.session_id || '').trim();
    const title = String(req.body?.title || '').trim() || 'Campaign Terjadwal';
    const template_id = req.body?.template_id ? Number(req.body.template_id) : null;
    const templateRow = template_id ? db.getTemplateById(template_id) : null;
    if (template_id && !templateRow) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (templateRow && !canAccessTemplate(req.auth, templateRow)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke template ini' });
    }

    const message_body = String(req.body?.message_body || req.body?.content || templateRow?.body || '').trim();
    const variants = Array.isArray(req.body?.variants)
      ? req.body.variants
      : templateRow?.variants || [];

    const target_mode = ['tag', 'contacts', 'csv'].includes(req.body?.target_mode)
      ? req.body.target_mode
      : 'csv';
    const tag_id = req.body?.tag_id ? Number(req.body.tag_id) : null;
    const static_targets = Array.isArray(req.body?.static_targets) ? req.body.static_targets : [];
    const recurrence = ['once', 'daily', 'weekly', 'monthly', 'cron'].includes(req.body?.recurrence)
      ? req.body.recurrence
      : 'once';
    let cron_expression = req.body?.cron_expression ? String(req.body.cron_expression).trim() : null;
    if (recurrence === 'cron') {
      const cronCheck = MessageComposer.validateCronExpression(cron_expression);
      if (!cronCheck.ok) {
        return res.status(400).json({ success: false, error: cronCheck.error });
      }
      cron_expression = cronCheck.expr;
    } else {
      cron_expression = null;
    }
    const scheduled_at = normalizeScheduleDate(req.body?.scheduled_at);
    const quiet_hours_respect = db.parseStrictBoolean(req.body?.quiet_hours_respect, true) !== false;

    if (!session_id || !scheduled_at) {
      return res.status(400).json({
        success: false,
        error: 'session_id, message_body/media, dan scheduled_at wajib diisi dengan format tanggal valid',
      });
    }
    if (!db.getSessionById(session_id)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    let total_targets = 0;
    if (target_mode === 'tag') {
      if (!tag_id) {
        return res.status(400).json({ success: false, error: 'tag_id wajib dipilih untuk mode tag' });
      }
      const tagRow = db.getContactTagById(tag_id);
      if (!tagRow || tagRow.session_id !== session_id) {
        return res.status(404).json({ success: false, error: 'Tag kontak tidak ditemukan pada sesi ini' });
      }
      total_targets = db.getActiveContactsForCampaign(session_id, { tagId: tag_id }).length;
    } else if (target_mode === 'contacts') {
      if (static_targets.length === 0) {
        return res.status(400).json({ success: false, error: 'Pilih minimal 1 kontak atau grup WA tujuan' });
      }
      total_targets = SchedulerService._resolveCampaignTargets({
        session_id,
        target_mode: 'contacts',
        static_targets,
      }).length;
      if (total_targets === 0) {
        return res.status(400).json({ success: false, error: 'Tidak ada kontak aktif atau grup WA valid yang dipilih' });
      }
    } else {
      if (static_targets.length === 0) {
        return res.status(400).json({ success: false, error: 'Daftar penerima CSV wajib diisi' });
      }
      total_targets = static_targets.length;
    }

    const maxTargets = Math.max(100, Number(process.env.MAX_CAMPAIGN_TARGETS || 5000) || 5000);
    if (total_targets > maxTargets) {
      return res.status(400).json({
        success: false,
        error: `Maksimal ${maxTargets} penerima per campaign (terdeteksi ${total_targets}).`,
      });
    }

    const mediaResolution = await mediaStore.resolveOutboundMediaItems(req.body, {
      validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
      onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, session_id),
    });
    if (!mediaResolution.ok) {
      return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
    }
    newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
    const mediaItems = mediaResolution.items;
    const primaryMedia = mediaResolution.primary;
    const sendOptions = extractRichSendOptions(req.body);
    if (sendOptions._validationError) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({ success: false, error: sendOptions._validationError });
    }
    const richSummary = formatRichContentSummary({
      hasMedia: mediaItems.length > 0,
      location: sendOptions.location || null,
      poll: sendOptions.poll || null,
      contact: sendOptions.contact || null,
      event: sendOptions.event || null,
    });
    const hasRichObject = Boolean(sendOptions.location || sendOptions.poll || sendOptions.contact || sendOptions.event);

    if (!message_body && mediaItems.length === 0 && !hasRichObject) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({
        success: false,
        error: 'session_id, message_body/media, dan scheduled_at wajib diisi dengan format tanggal valid',
      });
    }

    const finalMediaUrl = primaryMedia?.url || null;
    const finalMimetype = primaryMedia?.mimetype || null;
    const finalFilename = primaryMedia?.filename || null;

    const created = db.createScheduledCampaign({
      session_id,
      title,
      template_id,
      message_body: message_body || richSummary.preview,
      variants,
      media_url: finalMediaUrl,
      media_base64: null,
      mimetype: finalMimetype,
      filename: finalFilename,
      media_items: mediaItems,
      send_options: sendOptions,
      target_mode,
      tag_id,
      static_targets,
      recurrence,
      cron_expression,
      scheduled_at,
      quiet_hours_respect,
      total_targets,
      created_by: req.auth.actor || null,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.create',
      target: session_id,
      detail: `${title} (${target_mode}, ${recurrence}, ${total_targets} target)`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(created, { action: 'created' }),
      { scope: 'session', sessionId: session_id }
    );

    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return sendServerError(res, err);
  }
}

async function getCampaignRuns(req, res) {
  try {
    const id = Number(req.params.id);
    const campaign = db.getScheduledCampaignById(id);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, campaign.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const result = db.queryScheduledCampaignRuns(id, {
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
      status: req.query.status ? String(req.query.status).trim() : '',
    });
    return res.json({
      success: true,
      data: { campaign, runs: result.rows },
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

function campaignCsvSafe(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function validateFlowStepsInput(steps) {
  const FlowEngineService = require('../services/FlowEngineService');
  return FlowEngineService.validateFlowSteps(steps);
}

async function listFlows(req, res) {
  try {
    const requestedSid = req.query.session_id ? String(req.query.session_id).trim() : null;
    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      if (requestedSid && requestedSid !== req.auth.sessionId) {
        return res.status(403).json({ success: false, error: 'API Key ini hanya untuk sesi tertentu' });
      }
      return res.json({ success: true, data: db.listChatbotFlows({ sessionId: req.auth.sessionId }) });
    }
    if (requestedSid) {
      if (!hasSessionAccess(req.auth, requestedSid)) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
      return res.json({ success: true, data: db.listChatbotFlows({ sessionId: requestedSid }) });
    }
    if (!isAdminOrMaster(req.auth) && req.auth.userId) {
      const sids = db.getUserSessionIds(req.auth.userId);
      return res.json({ success: true, data: db.listChatbotFlows({ sessionIds: sids }) });
    }
    return res.json({ success: true, data: db.listChatbotFlows() });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createFlow(req, res) {
  try {
    const {
      session_id,
      name,
      trigger_type = 'keyword',
      trigger_keyword = '',
      steps = [],
      timeout_minutes = 30,
      priority = 100,
      is_active = true,
    } = req.body || {};

    const cleanSid = req.auth.type === 'apikey' && req.auth.sessionId ? req.auth.sessionId : String(session_id || '').trim();
    if (!cleanSid || !name) {
      return res.status(400).json({ success: false, error: 'session_id dan name flow wajib diisi' });
    }
    if (!db.getSessionById(cleanSid)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, cleanSid, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (!['keyword', 'regex', 'fallback'].includes(trigger_type)) {
      return res.status(400).json({ success: false, error: 'trigger_type harus keyword, regex, atau fallback' });
    }
    if (trigger_type !== 'fallback' && !String(trigger_keyword || '').trim()) {
      return res.status(400).json({ success: false, error: 'trigger_keyword wajib diisi kecuali tipe fallback' });
    }
    if (trigger_type === 'regex') {
      const rxChk = MessageComposer.validateSafeRegexPattern(trigger_keyword);
      if (!rxChk.ok) {
        return res.status(400).json({ success: false, error: rxChk.error || 'Pola regex tidak valid' });
      }
    }
    const stepsCheck = validateFlowStepsInput(steps);
    if (!stepsCheck.ok) {
      return res.status(400).json({ success: false, error: stepsCheck.error });
    }

    const row = db.createChatbotFlow({
      session_id: cleanSid,
      name: String(name).trim(),
      trigger_type,
      trigger_keyword: String(trigger_keyword || '').trim(),
      steps,
      timeout_minutes,
      priority,
      is_active: db.parseStrictBoolean(is_active, true) === true,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'flow.create',
      target: cleanSid,
      detail: `${row.name} (${row.steps.length} langkah)`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'flow', action: 'created', id: row.id, session_id: cleanSid },
      { scope: 'session', sessionId: cleanSid }
    );
    return res.status(201).json({ success: true, data: row });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getFlow(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID flow tidak valid' });
    const row = db.getChatbotFlowById(id);
    if (!row) return res.status(404).json({ success: false, error: 'Flow tidak ditemukan' });
    if (!hasSessionAccess(req.auth, row.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    return res.json({ success: true, data: row });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function testChatbotFlow(req, res) {
  try {
    const FlowEngineService = require('../services/FlowEngineService');
    const body = req.body || {};
    let flow = null;
    if (body.flow_id) {
      const id = parsePositiveIdParam(body.flow_id);
      if (!id) return res.status(400).json({ success: false, error: 'flow_id tidak valid' });
      flow = db.getChatbotFlowById(id);
      if (!flow) return res.status(404).json({ success: false, error: 'Flow tidak ditemukan' });
      if (!hasSessionAccess(req.auth, flow.session_id)) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
    } else {
      const stepsCheck = validateFlowStepsInput(body.steps);
      if (!stepsCheck.ok) {
        return res.status(400).json({ success: false, error: stepsCheck.error });
      }
      flow = {
        id: null,
        session_id: body.session_id ? String(body.session_id).trim() : null,
        name: String(body.name || 'Draft Simulasi').trim(),
        trigger_type: body.trigger_type || 'keyword',
        trigger_keyword: String(body.trigger_keyword || '').trim(),
        steps: body.steps,
        timeout_minutes: Number(body.timeout_minutes) || 30,
      };
      if (flow.session_id && !hasSessionAccess(req.auth, flow.session_id)) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
    }
    const session = flow.session_id ? db.getSessionById(flow.session_id) : null;
    const simResult = await FlowEngineService.simulateFlow({
      flow,
      session,
      message: String(body.message || '').trim(),
      currentStepId: body.current_step_id || null,
      context: body.context && typeof body.context === 'object' ? body.context : {},
      notifyName: body.sample_name || 'Simulasi User',
    });
    return res.json({ success: true, data: simResult });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listFlowStates(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID flow tidak valid' });
    const flow = db.getChatbotFlowById(id);
    if (!flow) return res.status(404).json({ success: false, error: 'Flow tidak ditemukan' });
    if (!hasSessionAccess(req.auth, flow.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const states = db.listChatbotStates({ flowId: id, sessionId: flow.session_id });
    return res.json({ success: true, data: states });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function clearFlowState(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID flow tidak valid' });
    const flow = db.getChatbotFlowById(id);
    if (!flow) return res.status(404).json({ success: false, error: 'Flow tidak ditemukan' });
    if (!hasSessionAccess(req.auth, flow.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const peer = req.query.peer || req.body?.peer || null;
    const cleared = db.clearChatbotStatesByFlow(id, { peer });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'flow.states_clear',
      target: flow.session_id,
      detail: `Reset ${cleared} state aktif flow #${id}${peer ? ` (peer: ${peer})` : ''}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'flow:session_updated',
      { session_id: flow.session_id, flow_id: id, action: 'state_cleared', peer: peer || null, cleared },
      { scope: 'session', sessionId: flow.session_id }
    );
    return res.json({ success: true, data: { cleared } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateFlow(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID flow tidak valid' });
    const existing = db.getChatbotFlowById(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Flow tidak ditemukan' });
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }

    const nextType = req.body?.trigger_type !== undefined ? req.body.trigger_type : existing.trigger_type;
    const nextKw = req.body?.trigger_keyword !== undefined ? req.body.trigger_keyword : existing.trigger_keyword;
    if (!['keyword', 'regex', 'fallback'].includes(nextType)) {
      return res.status(400).json({ success: false, error: 'trigger_type harus keyword, regex, atau fallback' });
    }
    if (nextType === 'regex') {
      const rxChk = MessageComposer.validateSafeRegexPattern(nextKw);
      if (!rxChk.ok) return res.status(400).json({ success: false, error: rxChk.error || 'Pola regex tidak valid' });
    }
    if (req.body?.steps !== undefined) {
      const stepsCheck = validateFlowStepsInput(req.body.steps);
      if (!stepsCheck.ok) return res.status(400).json({ success: false, error: stepsCheck.error });
    }

    const updated = db.updateChatbotFlow(id, req.body || {});
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'flow.update',
      target: existing.session_id,
      detail: `Edit flow #${id} (${updated?.name || existing.name})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'flow', action: 'updated', id, session_id: existing.session_id },
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteFlow(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID flow tidak valid' });
    const existing = db.getChatbotFlowById(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Flow tidak ditemukan' });
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    db.deleteChatbotFlow(id);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'flow.delete',
      target: existing.session_id,
      detail: `Hapus flow #${id} (${existing.name})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'flow', action: 'deleted', id, session_id: existing.session_id },
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listSmartSynonyms(req, res) {
  try {
    const requestedSid = req.query.session_id ? String(req.query.session_id).trim() : null;
    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      return res.json({ success: true, data: db.listSmartSynonyms({ sessionId: req.auth.sessionId }) });
    }
    if (requestedSid) {
      if (!hasSessionAccess(req.auth, requestedSid)) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
      return res.json({ success: true, data: db.listSmartSynonyms({ sessionId: requestedSid }) });
    }
    if (!isAdminOrMaster(req.auth) && req.auth.userId) {
      const sids = new Set(db.getUserSessionIds(req.auth.userId));
      const all = db.listSmartSynonyms();
      return res.json({
        success: true,
        data: all.filter((r) => !r.session_id || sids.has(r.session_id)),
      });
    }
    return res.json({ success: true, data: db.listSmartSynonyms() });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createSmartSynonym(req, res) {
  try {
    const { session_id = null, canonical_key, synonyms = [], is_active = true } = req.body || {};
    const cleanSid =
      req.auth.type === 'apikey' && req.auth.sessionId
        ? req.auth.sessionId
        : session_id
          ? String(session_id).trim()
          : null;
    if (cleanSid) {
      if (!db.getSessionById(cleanSid)) {
        return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
      }
      if (!hasSessionAccess(req.auth, cleanSid, { minPermission: 'operator' })) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
    } else if (!isAdminOrMaster(req.auth)) {
      return res.status(403).json({ success: false, error: 'Sinonim global hanya dapat dibuat Admin' });
    }

    if (!canonical_key || !String(canonical_key).trim()) {
      return res.status(400).json({ success: false, error: 'canonical_key wajib diisi' });
    }
    const synArr = Array.isArray(synonyms)
      ? synonyms
      : String(synonyms || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    if (synArr.length === 0) {
      return res.status(400).json({ success: false, error: 'Minimal 1 sinonim wajib diisi' });
    }
    const created = db.createSmartSynonym({
      session_id: cleanSid,
      canonical_key: String(canonical_key).trim(),
      synonyms: synArr,
      is_active: db.parseStrictBoolean(is_active, true) === true,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'smart_synonym.create',
      target: cleanSid || 'global',
      detail: `${created.canonical_key} (${synArr.length} sinonim)`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'synonym', action: 'created', id: created.id, session_id: cleanSid || null, is_shared: !cleanSid },
      cleanSid ? { scope: 'session', sessionId: cleanSid } : { scope: 'all' }
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateSmartSynonym(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID sinonim tidak valid' });
    const existing = db.getSmartSynonymById(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Sinonim tidak ditemukan' });
    if (existing.session_id) {
      if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
    } else if (!isAdminOrMaster(req.auth)) {
      return res.status(403).json({ success: false, error: 'Sinonim global hanya dapat diubah Admin' });
    }
    const updated = db.updateSmartSynonym(id, req.body || {});
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'smart_synonym.update',
      target: existing.session_id || 'global',
      detail: `Edit sinonim #${id} (${updated?.canonical_key || existing.canonical_key})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'synonym', action: 'updated', id, session_id: existing.session_id || null, is_shared: !existing.session_id },
      existing.session_id ? { scope: 'session', sessionId: existing.session_id } : { scope: 'all' }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteSmartSynonym(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) return res.status(400).json({ success: false, error: 'ID sinonim tidak valid' });
    const existing = db.getSmartSynonymById(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Sinonim tidak ditemukan' });
    if (existing.session_id) {
      if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
        return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
      }
    } else if (!isAdminOrMaster(req.auth)) {
      return res.status(403).json({ success: false, error: 'Sinonim global hanya dapat dihapus Admin' });
    }
    db.deleteSmartSynonym(id);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'smart_synonym.delete',
      target: existing.session_id || 'global',
      detail: `Hapus sinonim #${id} (${existing.canonical_key})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'automation:changed',
      { type: 'synonym', action: 'deleted', id, session_id: existing.session_id || null, is_shared: !existing.session_id },
      existing.session_id ? { scope: 'session', sessionId: existing.session_id } : { scope: 'all' }
    );
    return res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function exportCampaignRunsCsv(req, res) {
  try {
    const id = Number(req.params.id);
    const campaign = db.getScheduledCampaignById(id);
    if (!campaign) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, campaign.session_id)) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    const maxExportRows = Number(process.env.EXPORT_MAX_ROWS || 50000);
    const { total, maxRows, iterator } = db.prepareCampaignRunsCsvExport(id, {
      status: statusFilter,
      maxRows: maxExportRows,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="campaign-${id}-runs-${stamp}.csv"`);
    res.setHeader('X-Export-Total', String(total));
    res.setHeader('X-Export-Truncated', total > maxRows ? 'true' : 'false');

    const headers = ['id', 'batch_id', 'target_number', 'contact_name', 'status', 'error_message', 'run_at'];
    await streamCsvExport(res, {
      iterator,
      headerLine: `\uFEFF${headers.map(campaignCsvSafe).join(',')}\r\n`,
      formatBatch: (batch) =>
        batch.map((r) =>
          [
            r.id,
            r.batch_id || '',
            r.target_number,
            r.contact_name || '',
            r.delivery_status || r.status || '',
            r.delivery_error || r.error_message || '',
            r.run_at || '',
          ]
            .map(campaignCsvSafe)
            .join(',')
        ),
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.runs_export',
      target: `${campaign.session_id}:${id}`,
      detail: `Export ${Math.min(total, maxRows)} dari ${total} log campaign runs`,
      ip_address: req.ip || null,
    });
    return undefined;
  } catch (err) {
    if (!res.headersSent) return sendServerError(res, err);
    return res.end();
  }
}

async function pauseCampaign(req, res) {
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledCampaignById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (!['pending', 'running'].includes(existing.status)) {
      return res.status(409).json({
        success: false,
        error: `Campaign berstatus ${existing.status} tidak dapat dijeda`,
      });
    }
    const updated = db.updateScheduledCampaign(id, { status: 'paused' });
    await QueueService.cancelJobsForCampaign(existing.session_id, id, 'Campaign dijeda operator').catch(() => {});
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.pause',
      target: existing.session_id,
      detail: `Jeda campaign #${id} (${existing.title})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(updated || existing, { action: 'paused' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function resumeCampaign(req, res) {
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledCampaignById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (existing.status !== 'paused') {
      return res.status(409).json({
        success: false,
        error: `Campaign berstatus ${existing.status} tidak sedang dijeda`,
      });
    }
    const updated = db.updateScheduledCampaign(id, {
      status: 'pending',
      next_run_at: existing.next_run_at || existing.scheduled_at,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.resume',
      target: existing.session_id,
      detail: `Lanjutkan campaign #${id} (${existing.title})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(updated || existing, { action: 'resumed' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function cancelCampaign(req, res) {
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledCampaignById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (['completed', 'cancelled'].includes(existing.status)) {
      return res.status(409).json({
        success: false,
        error: `Campaign berstatus ${existing.status} tidak dapat dibatalkan`,
      });
    }
    const updated = db.updateScheduledCampaign(id, {
      status: 'cancelled',
      next_run_at: null,
      error_message: 'Dibatalkan oleh pengguna',
    });
    await QueueService.cancelJobsForCampaign(existing.session_id, id, 'Campaign dibatalkan pengguna').catch(() => {});
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.cancel',
      target: existing.session_id,
      detail: `Batalkan campaign #${id} (${existing.title})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(updated || existing, { action: 'cancelled' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteCampaign(req, res) {
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledCampaignById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (existing.status === 'running') {
      return res.status(409).json({
        success: false,
        error: 'Campaign sedang berjalan; jeda atau batalkan sebelum menghapus',
      });
    }

    const oldRefs = collectRowLocalRefs(existing);
    db.deleteScheduledCampaign(id);
    pruneUnreferencedLocalRefs(oldRefs);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.delete',
      target: existing.session_id,
      detail: `Hapus campaign #${id} (${existing.title})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(existing, { action: 'deleted' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, message: 'Campaign dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateCampaign(req, res) {
  let newlyCreatedRefs = [];
  try {
    const id = Number(req.params.id);
    const existing = db.getScheduledCampaignById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, existing.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    if (existing.status === 'running') {
      return res.status(409).json({
        success: false,
        error: 'Campaign sedang dieksekusi dan tidak dapat diedit saat ini',
      });
    }

    const patch = {};
    if (req.body?.title !== undefined) {
      const title = String(req.body.title).trim();
      if (!title) return res.status(400).json({ success: false, error: 'Judul campaign tidak boleh kosong' });
      patch.title = title;
    }
    if (req.body?.message_body !== undefined) {
      patch.message_body = String(req.body.message_body).trim();
    }
    if (req.body?.variants !== undefined) {
      patch.variants = Array.isArray(req.body.variants) ? req.body.variants : [];
    }
    if (req.body?.recurrence !== undefined && ['once', 'daily', 'weekly', 'monthly', 'cron'].includes(req.body.recurrence)) {
      patch.recurrence = req.body.recurrence;
    }
    if (req.body?.cron_expression !== undefined || patch.recurrence === 'cron') {
      const targetRec = patch.recurrence || existing.recurrence;
      if (targetRec === 'cron') {
        const expr = req.body?.cron_expression !== undefined ? req.body.cron_expression : existing.cron_expression;
        const cronCheck = MessageComposer.validateCronExpression(expr);
        if (!cronCheck.ok) {
          mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
          return res.status(400).json({ success: false, error: cronCheck.error });
        }
        patch.cron_expression = cronCheck.expr;
      } else if (patch.recurrence !== undefined) {
        patch.cron_expression = null;
      }
    }
    if (req.body?.scheduled_at !== undefined) {
      const normalized = normalizeScheduleDate(req.body.scheduled_at);
      if (!normalized) {
        return res.status(400).json({ success: false, error: 'Format tanggal scheduled_at tidak valid' });
      }
      patch.scheduled_at = normalized;
      patch.next_run_at = normalized;
      patch.active_batch_id = null;
      if (['completed', 'failed', 'cancelled'].includes(existing.status)) {
        patch.status = 'pending';
        patch.error_message = null;
        patch.first_due_at = null;
        patch.dispatched_count = 0;
        patch.failed_count = 0;
      }
    }
    const hasExplicitMediaPayload =
      req.body?.mediaItems !== undefined ||
      req.body?.media_items !== undefined ||
      req.body?.attachments !== undefined ||
      req.body?.media_url !== undefined ||
      req.body?.mediaUrl !== undefined ||
      req.body?.mediaBase64 !== undefined ||
      req.body?.media_base64 !== undefined;
    if (req.body?.clearMedia === true) {
      patch.media_url = null;
      patch.media_base64 = null;
      patch.mimetype = null;
      patch.filename = null;
      patch.media_items = [];
    } else if (hasExplicitMediaPayload) {
      const mediaResolution = await mediaStore.resolveOutboundMediaItems(req.body, {
        validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
        onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, existing.session_id),
      });
      if (!mediaResolution.ok) {
        return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
      }
      newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
      if (mediaResolution.items.length > 0) {
        patch.media_url = mediaResolution.primary.url;
        patch.media_base64 = null;
        patch.mimetype = mediaResolution.primary.mimetype;
        patch.filename = mediaResolution.primary.filename;
        patch.media_items = mediaResolution.items;
      } else if (
        (Array.isArray(req.body?.mediaItems) && req.body.mediaItems.length === 0) ||
        req.body?.media_url === null ||
        req.body?.media_url === ''
      ) {
        patch.media_url = null;
        patch.media_base64 = null;
        patch.mimetype = null;
        patch.filename = null;
        patch.media_items = [];
      }
    }

    const hasCampSendOptsPatch =
      req.body?.send_options !== undefined ||
      req.body?.sendMediaAsDocument !== undefined ||
      req.body?.sendMediaAsSticker !== undefined ||
      req.body?.sendAudioAsVoice !== undefined ||
      req.body?.sendMediaAsHd !== undefined ||
      req.body?.isViewOnce !== undefined ||
      req.body?.sendVideoAsGif !== undefined ||
      req.body?.location !== undefined ||
      req.body?.poll !== undefined ||
      req.body?.contact !== undefined ||
      req.body?.event !== undefined;
    const nextSendOpts = hasCampSendOptsPatch
      ? extractRichSendOptions(req.body)
      : existing.send_options || {};
    if (nextSendOpts._validationError) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({ success: false, error: nextSendOpts._validationError });
    }
    const effectiveHasRich = Boolean(
      nextSendOpts?.location || nextSendOpts?.poll || nextSendOpts?.contact || nextSendOpts?.event
    );
    const effectiveBody =
      patch.message_body !== undefined ? patch.message_body : String(existing.message_body || '').trim();
    const effectiveHasMedia =
      patch.media_items !== undefined
        ? patch.media_items.length > 0
        : (Array.isArray(existing.media_items) && existing.media_items.length > 0) ||
          Boolean(existing.media_url || existing.media_base64);
    if (!effectiveBody && !effectiveHasMedia && !effectiveHasRich) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({ success: false, error: 'Isi pesan campaign tidak boleh kosong tanpa media' });
    }

    if (req.body?.quiet_hours_respect !== undefined) {
      patch.quiet_hours_respect = db.parseStrictBoolean(req.body.quiet_hours_respect, existing.quiet_hours_respect) === true;
    }
    if (req.body?.tag_id !== undefined) {
      const nextTagId = req.body.tag_id ? Number(req.body.tag_id) : null;
      if (nextTagId) {
        const tagRow = db.getContactTagById(nextTagId);
        if (!tagRow || tagRow.session_id !== existing.session_id) {
          mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
          return res.status(404).json({ success: false, error: 'Tag kontak tidak ditemukan pada sesi ini' });
        }
      }
      patch.tag_id = nextTagId;
    }
    if (req.body?.template_id !== undefined) {
      const nextTplId = req.body.template_id ? Number(req.body.template_id) : null;
      if (nextTplId) {
        const tplRow = db.getTemplateById(nextTplId);
        if (!tplRow) {
          mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
          return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
        }
        if (!canAccessTemplate(req.auth, tplRow)) {
          mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
          return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke template ini' });
        }
      }
      patch.template_id = nextTplId;
    }
    if (req.body?.target_mode !== undefined && ['tag', 'contacts', 'csv'].includes(req.body.target_mode)) {
      patch.target_mode = req.body.target_mode;
    }
    if (req.body?.static_targets !== undefined) {
      patch.static_targets = Array.isArray(req.body.static_targets) ? req.body.static_targets : [];
    }
    if (
      patch.tag_id !== undefined ||
      patch.target_mode !== undefined ||
      patch.static_targets !== undefined
    ) {
      const effectiveMode = patch.target_mode || existing.target_mode;
      const effectiveTagId = patch.tag_id !== undefined ? patch.tag_id : existing.tag_id;
      const effectiveStatic = patch.static_targets !== undefined ? patch.static_targets : existing.static_targets;
      if (effectiveMode === 'csv' && (!Array.isArray(effectiveStatic) || effectiveStatic.length === 0)) {
        mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
        return res.status(400).json({ success: false, error: 'Daftar penerima CSV wajib diisi' });
      }
      if (effectiveMode === 'tag' && !effectiveTagId) {
        mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
        return res.status(400).json({ success: false, error: 'tag_id wajib dipilih untuk mode tag' });
      }
      patch.total_targets = SchedulerService._resolveCampaignTargets({
        session_id: existing.session_id,
        target_mode: effectiveMode,
        tag_id: effectiveTagId,
        static_targets: effectiveStatic,
      }).length;
      if (effectiveMode === 'contacts' && patch.total_targets === 0) {
        mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
        return res.status(400).json({ success: false, error: 'Tidak ada kontak aktif atau grup WA valid yang dipilih' });
      }
      const maxTargets = Math.max(100, Number(process.env.MAX_CAMPAIGN_TARGETS || 5000) || 5000);
      if (patch.total_targets > maxTargets) {
        mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
        return res.status(400).json({
          success: false,
          error: `Maksimal ${maxTargets} penerima per campaign (terdeteksi ${patch.total_targets}).`,
        });
      }
    }

    if (hasCampSendOptsPatch) {
      patch.send_options = nextSendOpts;
      const campSummary = formatRichContentSummary({
        hasMedia: effectiveHasMedia,
        location: nextSendOpts.location || null,
        poll: nextSendOpts.poll || null,
        contact: nextSendOpts.contact || null,
        event: nextSendOpts.event || null,
      });
      if (!effectiveBody && campSummary.preview) {
        patch.message_body = campSummary.preview;
      }
    }

    const oldRefs = collectRowLocalRefs(existing);
    const updated = db.updateScheduledCampaign(id, patch);
    if (patch.media_items !== undefined || patch.media_url === null) {
      pruneUnreferencedLocalRefs(oldRefs);
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.update',
      target: existing.session_id,
      detail: `Edit campaign #${id} (${updated.title})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(updated || existing, { action: 'updated' }),
      { scope: 'session', sessionId: existing.session_id }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return sendServerError(res, err);
  }
}

async function cloneCampaign(req, res) {
  try {
    const id = parsePositiveIdParam(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'ID campaign tidak valid' });
    }
    const source = db.getScheduledCampaignById(id);
    if (!source) {
      return res.status(404).json({ success: false, error: 'Campaign tidak ditemukan' });
    }
    if (!hasSessionAccess(req.auth, source.session_id, { minPermission: 'operator' })) {
      return res.status(403).json({ success: false, error: 'Akses sesi ditolak' });
    }
    let scheduledAt;
    if (req.body?.scheduled_at !== undefined && req.body?.scheduled_at !== null && req.body?.scheduled_at !== '') {
      scheduledAt = normalizeScheduleDate(req.body.scheduled_at);
      if (!scheduledAt) {
        return res.status(400).json({ success: false, error: 'Format tanggal scheduled_at tidak valid' });
      }
    } else {
      scheduledAt = new Date(Date.now() + 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    }
    const nextTitle = String(req.body?.title || `${source.title} (Salinan)`).trim().slice(0, 120);
    const cloned = db.createScheduledCampaign({
      session_id: source.session_id,
      title: nextTitle,
      template_id: source.template_id,
      message_body: source.message_body,
      variants: source.variants || [],
      media_url: source.media_url,
      media_base64: source.media_base64,
      mimetype: source.mimetype,
      filename: source.filename,
      media_items: source.media_items || [],
      send_options: source.send_options || {},
      target_mode: source.target_mode,
      tag_id: source.tag_id,
      static_targets: source.static_targets || [],
      recurrence: source.recurrence || 'once',
      cron_expression: source.cron_expression || null,
      scheduled_at: scheduledAt,
      quiet_hours_respect: source.quiet_hours_respect,
      total_targets: source.total_targets || 0,
      created_by: req.auth.actor || null,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'campaign.clone',
      target: source.session_id,
      detail: `Duplikat campaign #${id} -> #${cloned.id} (${nextTitle})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'campaign:updated',
      RealtimeBus.buildSafeCampaignPayload(cloned, { action: 'created' }),
      { scope: 'session', sessionId: source.session_id }
    );
    return res.status(201).json({ success: true, data: cloned });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  listTemplates,
  getTemplate,
  createTemplate,
  updateTemplate,
  deleteTemplate,
  previewTemplateVariations,
  listMessageTokens,
  createMessageToken,
  updateMessageToken,
  deleteMessageToken,
  restoreDefaultMessageTokens,
  listAutoReplies,
  getAutoReply,
  createAutoReply,
  updateAutoReply,
  deleteAutoReply,
  testAutoReplyMatch,
  listSchedules,
  getSchedule,
  createSchedule,
  updateSchedule,
  cloneSchedule,
  cancelSchedule,
  deleteSchedule,
  listCampaigns,
  getCampaign,
  createCampaign,
  updateCampaign,
  cloneCampaign,
  getCampaignRuns,
  exportCampaignRunsCsv,
  listFlows,
  getFlow,
  createFlow,
  updateFlow,
  deleteFlow,
  testChatbotFlow,
  listFlowStates,
  clearFlowState,
  listSmartSynonyms,
  createSmartSynonym,
  updateSmartSynonym,
  deleteSmartSynonym,
  pauseCampaign,
  resumeCampaign,
  cancelCampaign,
  deleteCampaign,
};
