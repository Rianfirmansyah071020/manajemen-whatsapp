const db = require('../config/db');
const SessionManager = require('../services/SessionManager');
const { normalizePhoneDigits } = require('../services/SessionManager');
const QueueService = require('../services/QueueService');
const WebhookService = require('../services/WebhookService');
const MessageComposer = require('../services/MessageComposerService');
const { isAdminOrMaster, canAccessTemplate } = require('../middlewares/authMiddleware');
const mediaStore = require('../utils/mediaStore');
const { streamCsvExport } = require('../utils/csvStream');
const { sendServerError } = require('../utils/errorSanitizer');

function assertLogSessionAccess(auth, sessionId) {
  if (isAdminOrMaster(auth)) return null;
  if (auth.type === 'apikey' && auth.sessionId) {
    if (auth.sessionId !== sessionId) {
      return { status: 403, error: 'Akses sesi ditolak' };
    }
    return null;
  }
  if (auth.userId && !db.getUserSessionPermission(auth.userId, sessionId)) {
    return { status: 403, error: 'Anda tidak memiliki akses ke sesi ini' };
  }
  if (!auth.userId) {
    return { status: 403, error: 'Akses sesi ditolak' };
  }
  return null;
}

function checkDailyQuota(session, requestedCount = 1) {
  const limit = db.getSessionEffectiveDailyLimit(session);
  if (!limit || limit <= 0) return { ok: true };
  const used = db.countTodayOutboundMessages(session.session_id);
  if (used + requestedCount > limit) {
    return {
      ok: false,
      code: 429,
      error: `Kuota kirim harian akun "${session.session_id}" tercapai (${used}/${limit} pesan hari ini).`,
    };
  }
  return { ok: true, used, limit };
}

function getActorKey(auth) {
  if (!auth) return 'anonymous';
  if (auth.type === 'user' && auth.userId) return `user:${auth.userId}`;
  if (auth.role === 'master') return 'master';
  if (auth.type === 'apikey') return `apikey:${auth.sessionId || 'master'}`;
  return String(auth.actor || 'anonymous');
}

function parseOptionalDelayMs(rawDelay) {
  if (rawDelay === undefined || rawDelay === null || rawDelay === '') {
    return { ok: true, value: undefined };
  }
  const num = Number(rawDelay);
  if (!Number.isFinite(num) || num < 0 || num > 600000) {
    return { ok: false, error: 'delayMs harus bernilai 0 hingga 600000 ms (10 menit)' };
  }
  return { ok: true, value: Math.floor(num) };
}

function reserveQuotaOrError(session, entries = []) {
  const limit = db.getSessionEffectiveDailyLimit(session);
  const res = db.reserveDailyQuotaAndInsertLogs({
    sessionId: session.session_id,
    dailyLimit: limit,
    requestedCount: entries.length,
    entries,
  });
  if (!res.ok) {
    return {
      ok: false,
      code: 429,
      error: `Kuota kirim harian akun "${session.session_id}" tercapai (${res.used}/${res.limit} pesan hari ini).`,
    };
  }
  return res;
}

function resolveSessionId(req) {
  if (req.auth.role === 'session') {
    return req.auth.sessionId;
  }
  return String(req.body?.session_id || req.query?.session_id || '').trim();
}

function validateSessionReadyForQueue(session, allowDisconnected = false) {
  if (!session) {
    return { ok: false, code: 404, error: 'Sesi tidak ditemukan' };
  }

  const runtime = SessionManager.getState(session.session_id);
  const effectiveStatus = runtime.status || session.status;

  if (!allowDisconnected && !['connected', 'connecting', 'authenticated'].includes(effectiveStatus)) {
    return {
      ok: false,
      code: 409,
      error: `Akun "${session.session_id}" belum terhubung (status: ${effectiveStatus}). Pindai QR terlebih dahulu.`,
    };
  }

  return { ok: true, status: effectiveStatus };
}

function buildQueueMediaFields(items = [], fallbackCaption = '') {
  if (!Array.isArray(items) || items.length === 0) return {};
  const first = items[0];
  const isLocal = first.url && String(first.url).startsWith('local://');
  return {
    ...(isLocal
      ? {
          mediaRef: first.url,
          mimetype: first.mimetype || 'application/octet-stream',
          filename: first.filename || 'attachment',
        }
      : {
          mediaUrl: first.url,
        }),
    mediaItems: items,
    ...(fallbackCaption ? { caption: fallbackCaption } : {}),
  };
}

async function sendMessage(req, res) {
  let newlyCreatedRefs = [];
  let createdLogId = null;
  try {
    const sessionId = resolveSessionId(req);
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'session_id wajib diisi' });
    }

    const session = db.getSessionById(sessionId);
    const check = validateSessionReadyForQueue(session, Boolean(req.body?.forceQueue));
    if (!check.ok) {
      return res.status(check.code).json({ success: false, error: check.error });
    }

    const {
      to,
      message,
      text,
      caption,
      delayMs,
      template_id,
      variables,
      compose,
      simulateTyping,
      quotedMessageId,
      mentions,
      sendSeen,
      sendAudioAsVoice,
      sendMediaAsDocument,
      sendMediaAsSticker,
      respectQuietHours,
      bypassQuietHours,
      location,
      poll,
      contact,
      idempotency_key,
    } = req.body || {};

    const cleanIdempotencyKey = String(idempotency_key || req.get('Idempotency-Key') || '').trim();
    if (cleanIdempotencyKey) {
      const existingDup = db.findMessageLogByIdempotencyKey(sessionId, cleanIdempotencyKey);
      if (existingDup) {
        return res.status(200).json({
          success: true,
          deduplicated: true,
          data: {
            logId: existingDup.id,
            jobId: existingDup.job_id,
            queueMode: QueueService.getMode(),
            session_id: existingDup.session_id,
            to: existingDup.target_number,
            mediaCount: existingDup.media_count || 0,
            status: existingDup.status,
          },
        });
      }
    }

    const delayParsed = parseOptionalDelayMs(delayMs);
    if (!delayParsed.ok) {
      return res.status(400).json({ success: false, error: delayParsed.error });
    }

    const recipient = String(to || '').trim();
    let contentText = String(message ?? text ?? '').trim();
    const templateRow = template_id ? db.getTemplateById(Number(template_id)) : null;
    if (template_id && !templateRow) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (templateRow && !canAccessTemplate(req.auth, templateRow)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke template ini' });
    }

    if (!recipient) {
      return res.status(400).json({ success: false, error: 'Nomor tujuan (to) wajib diisi' });
    }

    const hasValidLocation =
      location &&
      typeof location === 'object' &&
      Number.isFinite(Number(location.latitude)) &&
      Number.isFinite(Number(location.longitude));
    const hasValidPoll =
      poll &&
      typeof poll === 'object' &&
      String(poll.title || '').trim() &&
      Array.isArray(poll.options) &&
      poll.options.length >= 2;
    const hasValidContact =
      contact &&
      typeof contact === 'object' &&
      (String(contact.vcard || '').trim() || (String(contact.name || '').trim() && String(contact.phone || '').trim()));

    const mediaResolution = await mediaStore.resolveOutboundMediaItems(req.body, {
      validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
      onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, sessionId),
    });
    if (!mediaResolution.ok) {
      return res.status(mediaResolution.code || 400).json({
        success: false,
        error: mediaResolution.error,
      });
    }

    newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
    const mediaItems = mediaResolution.items;
    const primaryMedia = mediaResolution.primary;
    const hasMedia = mediaItems.length > 0;

    if (!contentText && !hasMedia && !templateRow && !hasValidLocation && !hasValidPoll && !hasValidContact) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({
        success: false,
        error: 'Isi pesan (message) atau media wajib diisi',
      });
    }

    const digits = !recipient.includes('@') ? normalizePhoneDigits(recipient) : recipient;
    const contactRow =
      digits && !digits.includes('@') ? db.getSessionContactByPhone(sessionId, digits) : null;
    if (contactRow?.is_opted_out && db.parseStrictBoolean(req.body?.ignoreOptOut, false) !== true) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(409).json({
        success: false,
        error: 'Kontak tujuan sedang dalam status Opt-Out (Berhenti Berlangganan)',
      });
    }

    if (templateRow || compose === true) {
      const groupRow =
        recipient.endsWith('@g.us') && typeof db.getSessionGroupByIdOrJid === 'function'
          ? db.getSessionGroupByIdOrJid(sessionId, recipient)
          : null;
      const composed = MessageComposer.composeMessage({
        body: contentText || templateRow?.body || '',
        variants: templateRow?.variants || [],
        variables: {
          nama: contactRow?.name || groupRow?.name || '',
          nomor: digits || recipient,
          keterangan:
            contactRow?.notes ||
            (groupRow ? `Grup (${groupRow.participantCount || 0} anggota)` : ''),
          ...(contactRow?.custom_fields || {}),
          ...(variables && typeof variables === 'object' ? variables : {}),
        },
        session,
        variantMode: 'random',
      });
      if (composed) {
        contentText = composed;
      }
    }

    const effectiveCaption =
      hasMedia && (compose === true || templateRow)
        ? caption || contentText
        : caption;

    const messageType = hasMedia
      ? 'media'
      : hasValidLocation
        ? 'location'
        : hasValidPoll
          ? 'poll'
          : hasValidContact
            ? 'vcard'
            : 'text';
    const mediaLabel =
      mediaItems.length > 1
        ? `[${mediaItems.length} Media: ${primaryMedia?.filename || primaryMedia?.url || 'lampiran'}]`
        : `[Media: ${primaryMedia?.filename || primaryMedia?.url}]`;
    const logPreview = hasMedia
      ? effectiveCaption || contentText || mediaLabel
      : hasValidLocation
        ? `[Lokasi: ${location.name || `${location.latitude},${location.longitude}`}]`
        : hasValidPoll
          ? `[Polling: ${poll.title}]`
          : hasValidContact
            ? `[Kontak: ${contact.name || contact.phone || 'vCard'}]`
            : contentText;

    const quotaReserve = reserveQuotaOrError(session, [
      {
        session_id: sessionId,
        direction: 'outbound',
        target_number: recipient,
        message_type: messageType,
        content: logPreview,
        media_url: primaryMedia?.url || null,
        media_mime: hasMedia ? primaryMedia?.mimetype || null : null,
        media_filename: hasMedia ? primaryMedia?.filename || null : null,
        media_items: mediaItems,
        status: 'queued',
        triggered_by: req.auth.actor || null,
        idempotency_key: cleanIdempotencyKey || null,
        quoted_message_id: quotedMessageId ? String(quotedMessageId).trim() : null,
        poll_options: hasValidPoll ? poll.options : [],
      },
    ]);
    if (!quotaReserve.ok) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(quotaReserve.code).json({ success: false, error: quotaReserve.error });
    }

    const logEntry = quotaReserve.inserted[0];
    createdLogId = logEntry.id;

    const jobInfo = await QueueService.enqueue(sessionId, {
      logId: logEntry.id,
      to: recipient,
      message: contentText,
      ...buildQueueMediaFields(mediaItems, effectiveCaption),
      ...(hasValidLocation ? { location } : {}),
      ...(hasValidPoll ? { poll } : {}),
      ...(hasValidContact ? { contact } : {}),
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(Array.isArray(mentions) ? { mentions } : {}),
      ...(typeof sendSeen === 'boolean' ? { sendSeen } : {}),
      ...(sendAudioAsVoice === true ? { sendAudioAsVoice: true } : {}),
      ...(sendMediaAsDocument === true ? { sendMediaAsDocument: true } : {}),
      ...(sendMediaAsSticker === true ? { sendMediaAsSticker: true } : {}),
      simulateTyping,
      delayMs: delayParsed.value,
      respectQuietHours: db.parseStrictBoolean(respectQuietHours, false),
      bypassQuietHours: db.parseStrictBoolean(bypassQuietHours, false),
    });

    return res.status(202).json({
      success: true,
      data: {
        logId: logEntry.id,
        jobId: jobInfo.jobId,
        queueMode: jobInfo.mode,
        session_id: sessionId,
        to: recipient,
        mediaCount: mediaItems.length,
        status: 'queued',
      },
    });
  } catch (err) {
    if (createdLogId) {
      try {
        db.updateMessageLogStatus(createdLogId, { status: 'failed', error_message: err.message });
      } catch {}
    } else {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    }
    return sendServerError(res, err);
  }
}

async function sendBulkMessages(req, res) {
  let newlyCreatedRefs = [];
  let insertedLogIds = [];
  try {
    const sessionId = resolveSessionId(req);
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'session_id wajib diisi' });
    }

    const session = db.getSessionById(sessionId);
    const check = validateSessionReadyForQueue(session, Boolean(req.body?.forceQueue));
    if (!check.ok) {
      return res.status(check.code).json({ success: false, error: check.error });
    }

    const {
      recipients,
      tag_id,
      contact_ids,
      template_id,
      variants,
      message,
      caption,
      delayMs,
      compose,
      simulateTyping,
      respectQuietHours,
      bypassQuietHours,
    } = req.body || {};

    const delayParsed = parseOptionalDelayMs(delayMs);
    if (!delayParsed.ok) {
      return res.status(400).json({ success: false, error: delayParsed.error });
    }

    const templateRow = template_id ? db.getTemplateById(Number(template_id)) : null;
    if (template_id && !templateRow) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (templateRow && !canAccessTemplate(req.auth, templateRow)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke template ini' });
    }
    const baseBody = String(message || templateRow?.body || '').trim();
    const effectiveVariants = Array.isArray(variants)
      ? variants
      : templateRow?.variants || [];

    let combinedList = [];
    const seenTargets = new Set();
    const pushUniqueTarget = (entry) => {
      const raw = typeof entry === 'string' ? entry.trim() : String(entry?.to || '').trim();
      if (!raw) return;
      const key = raw.includes('@') ? raw : normalizePhoneDigits(raw) || raw;
      if (seenTargets.has(key)) return;
      seenTargets.add(key);
      combinedList.push(entry);
    };

    const mapStoredContact = (c) => ({
      to: c.phone_number,
      variables: {
        nama: c.name || '',
        nomor: c.phone_number,
        keterangan: c.notes || '',
        ...(c.custom_fields || {}),
      },
    });

    if (tag_id) {
      const tagRow = db.getContactTagById(Number(tag_id));
      if (!tagRow || tagRow.session_id !== sessionId) {
        return res.status(404).json({ success: false, error: 'Tag kontak tidak ditemukan pada sesi ini' });
      }
      db.getActiveContactsForCampaign(sessionId, { tagId: Number(tag_id) }).forEach((c) =>
        pushUniqueTarget(mapStoredContact(c))
      );
    }
    if (Array.isArray(contact_ids) && contact_ids.length > 0) {
      db.getActiveContactsForCampaign(sessionId, { contactIds: contact_ids }).forEach((c) =>
        pushUniqueTarget(mapStoredContact(c))
      );
    }
    if (Array.isArray(recipients) && recipients.length > 0) {
      recipients.forEach((item) => pushUniqueTarget(item));
    }

    if (!tag_id && !(Array.isArray(contact_ids) && contact_ids.length > 0) && !(Array.isArray(recipients) && recipients.length > 0)) {
      return res.status(400).json({
        success: false,
        error: 'recipients, tag_id, atau contact_ids harus diisi',
      });
    }
    const resolvedList = combinedList;

    if (resolvedList.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Tidak ada kontak aktif yang dapat dikirimi pesan',
      });
    }

    if (resolvedList.length > 500) {
      return res.status(400).json({
        success: false,
        error: 'Maksimal 500 penerima per batch permintaan',
      });
    }

    const mediaResolution = await mediaStore.resolveOutboundMediaItems(req.body, {
      validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
      onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, sessionId),
    });
    if (!mediaResolution.ok) {
      return res.status(mediaResolution.code || 400).json({
        success: false,
        error: mediaResolution.error,
      });
    }
    newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
    const mediaItems = mediaResolution.items;
    const primaryMedia = mediaResolution.primary;
    const hasMedia = mediaItems.length > 0;

    const candidatePhones = [];
    for (const item of resolvedList) {
      const rawTarget = typeof item === 'string' ? item.trim() : String(item?.to || '').trim();
      if (rawTarget && !rawTarget.includes('@')) {
        const digits = normalizePhoneDigits(rawTarget);
        if (digits) candidatePhones.push(digits);
      }
    }
    const contactsByPhone = db.getSessionContactsMapByPhones(sessionId, candidatePhones);
    const groupsByJid = new Map(db.listSessionGroups(sessionId).map((g) => [g.id, g]));

    const shouldCompose = compose !== false;
    const pendingItems = [];
    let skippedOptOut = 0;

    for (let idx = 0; idx < resolvedList.length; idx += 1) {
      const item = resolvedList[idx];
      const rawTarget = typeof item === 'string' ? item.trim() : String(item?.to || '').trim();
      if (!rawTarget) continue;

      const normalizedDigits = !rawTarget.includes('@') ? normalizePhoneDigits(rawTarget) : rawTarget;
      const storedContact = !normalizedDigits.includes('@') ? contactsByPhone.get(normalizedDigits) : null;
      if (storedContact?.is_opted_out) {
        skippedOptOut += 1;
        continue;
      }

      const rawTemplate =
        typeof item === 'string'
          ? baseBody
          : String(item?.message ?? baseBody).trim();

      if (!rawTemplate && !hasMedia) continue;

      const groupMeta = rawTarget.endsWith('@g.us') ? groupsByJid.get(rawTarget) : null;
      const rowVars =
        typeof item === 'object' && item
          ? {
              ...(storedContact?.custom_fields || {}),
              ...item,
              ...(item.variables || {}),
              ...(item.custom_fields || {}),
              nama:
                item.nama ||
                item.name ||
                item.variables?.nama ||
                storedContact?.name ||
                groupMeta?.name ||
                '',
              nomor: normalizedDigits || rawTarget,
              keterangan:
                item.keterangan ||
                item.notes ||
                item.variables?.keterangan ||
                storedContact?.notes ||
                (groupMeta ? `Grup (${groupMeta.participantCount || 0} anggota)` : ''),
            }
          : {
              ...(storedContact?.custom_fields || {}),
              nama: storedContact?.name || groupMeta?.name || '',
              nomor: normalizedDigits || rawTarget,
              keterangan: storedContact?.notes || (groupMeta ? `Grup (${groupMeta.participantCount || 0} anggota)` : ''),
            };

      const bodyText = shouldCompose
        ? MessageComposer.composeMessage({
            body: rawTemplate,
            variants: typeof item === 'object' && item?.message ? [] : effectiveVariants,
            variables: rowVars,
            session,
            recipientIndex: idx,
            variantMode: 'rotate',
          })
        : rawTemplate;

      const effectiveCaption = hasMedia ? caption || bodyText : undefined;
      pendingItems.push({ rawTarget, bodyText, effectiveCaption });
    }

    if (pendingItems.length === 0) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({
        success: false,
        error:
          skippedOptOut > 0
            ? 'Semua nomor target sedang berstatus Opt-Out (Berhenti)'
            : 'Tidak ada item penerima yang valid (to dan message wajib terisi)',
      });
    }

    const mediaBulkLabel =
      mediaItems.length > 1
        ? `[${mediaItems.length} Media: ${primaryMedia?.filename || primaryMedia?.url || 'lampiran'}]`
        : `[Media: ${primaryMedia?.filename || primaryMedia?.url}]`;
    const logEntries = pendingItems.map((it) => ({
      session_id: sessionId,
      direction: 'outbound',
      target_number: it.rawTarget,
      message_type: hasMedia ? 'media' : 'text',
      content: hasMedia ? it.effectiveCaption || mediaBulkLabel : it.bodyText,
      media_url: primaryMedia?.url || null,
      media_mime: hasMedia ? primaryMedia?.mimetype || null : null,
      media_filename: hasMedia ? primaryMedia?.filename || null : null,
      media_items: mediaItems,
      status: 'queued',
      triggered_by: req.auth.actor || null,
    }));

    const quotaReserve = reserveQuotaOrError(session, logEntries);
    if (!quotaReserve.ok) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(quotaReserve.code).json({ success: false, error: quotaReserve.error });
    }

    const insertedLogs = quotaReserve.inserted;
    insertedLogIds = insertedLogs.map((row) => row.id);
    const jobPayloads = insertedLogs.map((logRow, i) => ({
      logId: logRow.id,
      to: pendingItems[i].rawTarget,
      message: pendingItems[i].bodyText,
      ...buildQueueMediaFields(mediaItems, pendingItems[i].effectiveCaption),
      simulateTyping,
      respectQuietHours: Boolean(respectQuietHours),
      bypassQuietHours: Boolean(bypassQuietHours),
      delayMs: delayParsed.value,
    }));

    const jobInfos = await QueueService.enqueueBulk(sessionId, jobPayloads);
    const queuedJobs = insertedLogs.map((logRow, i) => ({
      logId: logRow.id,
      jobId: jobInfos[i]?.jobId || null,
      to: pendingItems[i].rawTarget,
    }));

    return res.status(202).json({
      success: true,
      data: {
        session_id: sessionId,
        queueMode: QueueService.getMode(),
        queuedCount: queuedJobs.length,
        skippedOptOut,
        jobs: queuedJobs,
      },
    });
  } catch (err) {
    if (insertedLogIds.length > 0) {
      try {
        db.markLogListFailed(insertedLogIds, err.message);
      } catch {}
    } else {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    }
    return sendServerError(res, err);
  }
}

function csvEscape(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

async function getMessageLogs(req, res) {
  try {
    let sessionId = req.query.session_id ? String(req.query.session_id).trim() : undefined;
    let sessionIds;

    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      sessionId = req.auth.sessionId;
    } else if (sessionId) {
      const deny = assertLogSessionAccess(req.auth, sessionId);
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
      sessionIds = db.getUserSessionIds(req.auth.userId);
    }

    const requestedLimit = req.query.limit ? Number(req.query.limit) : 25;
    const clampedLimit = Math.min(Math.max(Math.floor(requestedLimit) || 25, 1), 200);
    const result = db.queryMessageLogs({
      session_id: sessionId,
      session_ids: sessionIds,
      status: req.query.status ? String(req.query.status).trim() : undefined,
      direction: req.query.direction ? String(req.query.direction).trim() : undefined,
      q: req.query.q ? String(req.query.q).trim() : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom).trim() : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo).trim() : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: clampedLimit,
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

async function exportMessageLogsCsv(req, res) {
  try {
    let sessionId = req.query.session_id ? String(req.query.session_id).trim() : undefined;
    let sessionIds;

    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      sessionId = req.auth.sessionId;
    } else if (sessionId) {
      const deny = assertLogSessionAccess(req.auth, sessionId);
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
      sessionIds = db.getUserSessionIds(req.auth.userId);
    }

    const maxExportRows = Number(process.env.EXPORT_MAX_ROWS || 50000);
    const { total, maxRows, iterator } = db.iterateMessageLogsForExport({
      session_id: sessionId,
      session_ids: sessionIds,
      status: req.query.status ? String(req.query.status).trim() : undefined,
      direction: req.query.direction ? String(req.query.direction).trim() : undefined,
      q: req.query.q ? String(req.query.q).trim() : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom).trim() : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo).trim() : undefined,
      maxRows: maxExportRows,
    });

    const headers = [
      'id',
      'session_id',
      'direction',
      'target_number',
      'sender_jid',
      'message_type',
      'content',
      'status',
      'triggered_by',
      'error_message',
      'created_at',
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="message-logs.csv"');
    res.setHeader('X-Export-Total', String(total));
    res.setHeader('X-Export-Truncated', total > maxRows ? 'true' : 'false');

    await streamCsvExport(res, {
      iterator,
      headerLine: `\uFEFF${headers.map(csvEscape).join(',')}\r\n`,
      formatBatch: (batch) => batch.map((row) => headers.map((h) => csvEscape(row[h])).join(',')),
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'messages.export_csv',
      target: sessionId || 'all_accessible',
      detail: `Ekspor riwayat pesan (${total} baris tersedia)`,
      ip_address: req.ip || null,
    });
    return undefined;
  } catch (err) {
    if (!res.headersSent) {
      return sendServerError(res, err);
    }
    return res.end();
  }
}

async function retryMessage(req, res) {
  let newLogId = null;
  try {
    const logId = Number(req.params.logId);
    const oldLog = db.getMessageLogById(logId);
    if (!oldLog) {
      return res.status(404).json({ success: false, error: 'Log pesan tidak ditemukan' });
    }

    const deny = assertLogSessionAccess(req.auth, oldLog.session_id);
    if (deny) {
      return res.status(deny.status).json({ success: false, error: deny.error });
    }

    if (oldLog.direction !== 'outbound' || oldLog.status !== 'failed') {
      return res.status(400).json({
        success: false,
        error: 'Hanya pesan keluar berstatus failed yang dapat dikirim ulang',
      });
    }

    const session = db.getSessionById(oldLog.session_id);
    const check = validateSessionReadyForQueue(session, Boolean(req.body?.forceQueue));
    if (!check.ok) {
      return res.status(check.code).json({ success: false, error: check.error });
    }

    const mediaItems =
      Array.isArray(oldLog.media_items) && oldLog.media_items.length > 0
        ? oldLog.media_items
        : oldLog.media_url
          ? [{ url: oldLog.media_url, mimetype: oldLog.media_mime || null, filename: oldLog.media_filename || null }]
          : [];
    const isMedia = oldLog.message_type === 'media' && mediaItems.length > 0;
    if (isMedia) {
      for (const item of mediaItems) {
        if (item.url && String(item.url).startsWith('local://') && !mediaStore.resolveLocalMediaPath(item.url)) {
          return res.status(410).json({
            success: false,
            error: 'File media lampiran sudah kedaluwarsa atau dihapus dari server',
          });
        }
      }
    }
    const primaryMedia = mediaItems[0] || null;
    const mediaJobPatch = isMedia ? buildQueueMediaFields(mediaItems, oldLog.content || '') : {};

    const quotaReserve = reserveQuotaOrError(session, [
      {
        session_id: oldLog.session_id,
        direction: 'outbound',
        target_number: oldLog.target_number,
        message_type: isMedia ? 'media' : 'text',
        content: oldLog.content || '',
        media_url: isMedia ? primaryMedia?.url || oldLog.media_url : null,
        media_mime: isMedia ? primaryMedia?.mimetype || oldLog.media_mime : null,
        media_filename: isMedia ? primaryMedia?.filename || oldLog.media_filename : null,
        media_items: isMedia ? mediaItems : [],
        status: 'queued',
        triggered_by: `${req.auth.actor || 'system'}:retry`,
      },
    ]);
    if (!quotaReserve.ok) {
      return res.status(quotaReserve.code).json({ success: false, error: quotaReserve.error });
    }

    const newLog = quotaReserve.inserted[0];
    newLogId = newLog.id;

    const jobInfo = await QueueService.enqueue(oldLog.session_id, {
      logId: newLog.id,
      to: oldLog.target_number,
      message: oldLog.content || '',
      respectQuietHours: db.parseStrictBoolean(req.body?.respectQuietHours, false),
      ...mediaJobPatch,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.retry',
      target: `${oldLog.session_id}:${oldLog.id}`,
      detail: `Retry ke ${oldLog.target_number} -> logId ${newLog.id}`,
      ip_address: req.ip || null,
    });

    return res.status(202).json({
      success: true,
      data: {
        logId: newLog.id,
        jobId: jobInfo.jobId,
        session_id: oldLog.session_id,
        status: 'queued',
      },
    });
  } catch (err) {
    if (newLogId) {
      try {
        db.updateMessageLogStatus(newLogId, { status: 'failed', error_message: err.message });
      } catch {}
    }
    return sendServerError(res, err);
  }
}

async function retryBulkMessages(req, res) {
  try {
    const rawIds = Array.isArray(req.body?.logIds) ? req.body.logIds : [];
    const uniqueIds = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))
    ).slice(0, 100);

    if (uniqueIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Pilih minimal 1 pesan gagal (logIds) untuk dikirim ulang' });
    }

    const bySession = new Map();
    const skipped = [];
    for (const id of uniqueIds) {
      const oldLog = db.getMessageLogById(id);
      if (!oldLog) {
        skipped.push({ id, reason: 'Log tidak ditemukan' });
        continue;
      }
      const deny = assertLogSessionAccess(req.auth, oldLog.session_id);
      if (deny) {
        skipped.push({ id, reason: deny.error });
        continue;
      }
      if (oldLog.direction !== 'outbound' || oldLog.status !== 'failed') {
        skipped.push({ id, reason: 'Bukan pesan keluar berstatus failed' });
        continue;
      }
      if (!bySession.has(oldLog.session_id)) bySession.set(oldLog.session_id, []);
      bySession.get(oldLog.session_id).push(oldLog);
    }

    const queued = [];
    for (const [sessionId, rows] of bySession.entries()) {
      const session = db.getSessionById(sessionId);
      const check = validateSessionReadyForQueue(session, Boolean(req.body?.forceQueue));
      if (!check.ok) {
        rows.forEach((r) => skipped.push({ id: r.id, reason: check.error }));
        continue;
      }

      const validRows = [];
      for (const oldLog of rows) {
        const mediaItems =
          Array.isArray(oldLog.media_items) && oldLog.media_items.length > 0
            ? oldLog.media_items
            : oldLog.media_url
              ? [{ url: oldLog.media_url, mimetype: oldLog.media_mime || null, filename: oldLog.media_filename || null }]
              : [];
        const isMedia = oldLog.message_type === 'media' && mediaItems.length > 0;
        const missingLocal =
          isMedia &&
          mediaItems.some((m) => m.url && String(m.url).startsWith('local://') && !mediaStore.resolveLocalMediaPath(m.url));
        if (missingLocal) {
          skipped.push({ id: oldLog.id, reason: 'File media lokal sudah kedaluwarsa' });
          continue;
        }
        validRows.push({ oldLog, mediaItems, isMedia });
      }
      if (validRows.length === 0) continue;

      const entries = validRows.map(({ oldLog, mediaItems, isMedia }) => {
        const primary = mediaItems[0] || null;
        return {
          session_id: sessionId,
          direction: 'outbound',
          target_number: oldLog.target_number,
          message_type: isMedia ? 'media' : 'text',
          content: oldLog.content || '',
          media_url: isMedia ? primary?.url || oldLog.media_url : null,
          media_mime: isMedia ? primary?.mimetype || oldLog.media_mime : null,
          media_filename: isMedia ? primary?.filename || oldLog.media_filename : null,
          media_items: isMedia ? mediaItems : [],
          status: 'queued',
          triggered_by: `${req.auth.actor || 'system'}:retry_bulk`,
        };
      });

      const quotaReserve = reserveQuotaOrError(session, entries);
      if (!quotaReserve.ok) {
        validRows.forEach(({ oldLog }) => skipped.push({ id: oldLog.id, reason: quotaReserve.error }));
        continue;
      }

      const inserted = quotaReserve.inserted;
      const payloads = inserted.map((newLog, i) => {
        const { oldLog, mediaItems, isMedia } = validRows[i];
        return {
          logId: newLog.id,
          to: oldLog.target_number,
          message: oldLog.content || '',
          respectQuietHours: db.parseStrictBoolean(req.body?.respectQuietHours, false),
          ...(isMedia ? buildQueueMediaFields(mediaItems, oldLog.content || '') : {}),
        };
      });
      try {
        const infos = await QueueService.enqueueBulk(sessionId, payloads);
        inserted.forEach((newLog, i) => {
          queued.push({
            oldLogId: validRows[i].oldLog.id,
            logId: newLog.id,
            jobId: infos[i]?.jobId || null,
            session_id: sessionId,
          });
        });
      } catch (qErr) {
        db.markLogListFailed(inserted.map((r) => r.id), qErr.message);
        validRows.forEach(({ oldLog }) => skipped.push({ id: oldLog.id, reason: qErr.message }));
      }
    }

    if (queued.length > 0) {
      db.createAuditLog({
        actor: req.auth.actor || 'system',
        action: 'message.retry_bulk',
        target: `${queued.length} pesan`,
        detail: `Queued ${queued.length}, skipped ${skipped.length}`,
        ip_address: req.ip || null,
      });
    }

    return res.status(queued.length > 0 ? 202 : 400).json({
      success: queued.length > 0,
      data: { queuedCount: queued.length, skippedCount: skipped.length, queued, skipped },
      error: queued.length === 0 ? skipped[0]?.reason || 'Tidak ada pesan gagal yang dapat dikirim ulang' : undefined,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function pauseQueue(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const stats = await QueueService.pauseSessionQueue(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'queue.pause',
      target: sessionId,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: stats });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function resumeQueue(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const stats = await QueueService.resumeSessionQueue(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'queue.resume',
      target: sessionId,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: stats });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function drainQueue(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = await QueueService.drainSessionQueue(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'queue.drain',
      target: sessionId,
      detail: `Cleared ${result.clearedCount} pending jobs`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getQueueStats(req, res) {
  try {
    const requestedId = req.query.session_id ? String(req.query.session_id).trim() : null;
    const targetSessionId =
      req.auth.type === 'apikey' && req.auth.sessionId ? req.auth.sessionId : requestedId;

    if (targetSessionId) {
      const deny = assertLogSessionAccess(req.auth, targetSessionId);
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    }

    const stats = await QueueService.getStats(targetSessionId);

    if (req.auth.userId && !isAdminOrMaster(req.auth) && !targetSessionId) {
      const allowedSet = new Set(db.getUserSessionIds(req.auth.userId));
      const filteredQueues = {};
      const totals = { waiting: 0, active: 0, completed: 0, failed: 0 };
      for (const [sid, q] of Object.entries(stats.queues || {})) {
        if (!allowedSet.has(sid)) continue;
        filteredQueues[sid] = q;
        totals.waiting += q.waiting || 0;
        totals.active += q.active || 0;
        totals.completed += q.completed || 0;
        totals.failed += q.failed || 0;
      }
      return res.json({
        success: true,
        data: { mode: stats.mode, queues: filteredQueues, totals },
      });
    }

    return res.json({
      success: true,
      data: stats,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getConversations(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'session_id wajib dipilih' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = db.querySessionConversations(sessionId, {
      q: req.query.q ? String(req.query.q).trim() : '',
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
      actorKey: getActorKey(req.auth),
      unreadOnly: req.query.unreadOnly ?? req.query.unread ?? false,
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

async function markInboxRead(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.body?.peer || req.query?.peer || '').trim();
    const markAll = req.body?.all === true || req.query?.all === 'true' || peer === '__all__';
    const lastReadLogId = req.body?.lastReadLogId ? Number(req.body.lastReadLogId) : null;
    if (!sessionId || (!markAll && !peer)) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (markAll) {
      const data = db.markAllInboxPeersRead({ actorKey: getActorKey(req.auth), sessionId });
      return res.json({ success: true, data });
    }
    const data = db.markInboxPeerRead({
      actorKey: getActorKey(req.auth),
      sessionId,
      rawPeer: peer,
      lastReadLogId,
    });
    SessionManager.markPeerSeen(sessionId, peer).catch(() => {});
    return res.json({ success: true, data });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getUnreadSummary(req, res) {
  try {
    let sessionIds = null;
    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      sessionIds = [req.auth.sessionId];
    } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
      sessionIds = db.getUserSessionIds(req.auth.userId);
    }
    const summary = db.getUnreadSummaryBySession(getActorKey(req.auth), sessionIds);
    return res.json({ success: true, data: summary });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getConversationThread(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan nomor/peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = db.queryConversationMessages(sessionId, peer, {
      limit: req.query.limit ? Number(req.query.limit) : 60,
      beforeId: req.query.beforeId ? Number(req.query.beforeId) : null,
    });
    return res.json({
      success: true,
      data: result.rows,
      pagination: {
        limit: result.limit,
        hasMore: result.hasMore,
        oldestId: result.oldestId,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getMessageMedia(req, res) {
  try {
    const logId = Number(req.params.logId);
    if (!Number.isInteger(logId) || logId <= 0) {
      return res.status(400).json({ success: false, error: 'logId tidak valid' });
    }
    const logRow = db.getMessageLogById(logId);
    if (!logRow) {
      return res.status(404).json({ success: false, error: 'Log pesan tidak ditemukan' });
    }

    const deny = assertLogSessionAccess(req.auth, logRow.session_id);
    if (deny) {
      return res.status(deny.status).json({ success: false, error: deny.error });
    }

    const idx = Math.max(0, Math.floor(Number(req.query.index || 0) || 0));
    const mediaList =
      Array.isArray(logRow.media_items) && logRow.media_items.length > 0
        ? logRow.media_items
        : logRow.media_url
          ? [{ url: logRow.media_url, mimetype: logRow.media_mime, filename: logRow.media_filename }]
          : [];
    const targetItem = mediaList[idx];

    if (!targetItem || !targetItem.url || !String(targetItem.url).startsWith('local://')) {
      return res.status(404).json({ success: false, error: 'Lampiran media lokal tidak tersedia' });
    }

    const resolvedPath = mediaStore.resolveLocalMediaPath(targetItem.url);
    if (!resolvedPath) {
      return res.status(404).json({ success: false, error: 'File lampiran sudah tidak ada di disk' });
    }

    const mime = targetItem.mimetype || logRow.media_mime || 'application/octet-stream';
    const rawName = targetItem.filename || logRow.media_filename || `media-${logId}-${idx + 1}`;
    const inlineRequested = String(req.query.download || '') !== '1';

    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Disposition',
      mediaStore.buildContentDisposition(inlineRequested ? 'inline' : 'attachment', rawName)
    );
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    return res.sendFile(resolvedPath);
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function reactMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const rawEmoji = req.body?.emoji !== undefined ? req.body.emoji : req.body?.reaction;
    const emoji = rawEmoji !== undefined ? String(rawEmoji) : '👍';
    if (!sessionId || !waMessageId) {
      return res.status(400).json({ success: false, error: 'session_id dan waMessageId wajib diisi' });
    }
    const result = await SessionManager.reactToMessage(sessionId, waMessageId, emoji);
    if (typeof db.updateMessageLogReaction === 'function') {
      const ownJid = SessionManager.clients?.get(sessionId)?.info?.wid?._serialized || null;
      const updated = db.updateMessageLogReaction({
        waMessageId,
        reactorJid: ownJid || req.auth?.actor || 'me',
        emoji,
      });
      if (updated && SessionManager.io) {
        SessionManager._emit('message:status', updated);
      }
    }
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
}

async function getSessionQueueJobs(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const page = req.query.page ? Number(req.query.page) : 1;
    const limit = req.query.limit ? Number(req.query.limit) : 30;
    const result = db.querySessionQueuedMessages(sessionId, { page, limit });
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

async function cancelQueuedLog(req, res) {
  try {
    const logId = Number(req.params.logId);
    if (!Number.isInteger(logId) || logId <= 0) {
      return res.status(400).json({ success: false, error: 'logId tidak valid' });
    }
    const row = db.getMessageLogById(logId);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Log pesan tidak ditemukan' });
    }
    const deny = assertLogSessionAccess(req.auth, row.session_id);
    if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    if (!['queued', 'processing'].includes(row.status)) {
      return res.status(400).json({
        success: false,
        error: `Pesan berstatus "${row.status}" tidak sedang berada di antrean`,
      });
    }
    const result = await QueueService.cancelQueuedJob(row.session_id, row.id, 'Dibatalkan oleh operator');
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'queue.job_cancel',
      target: `${row.session_id}:${row.id}`,
      detail: `Batalkan pesan antrean ke ${row.target_number}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function revokeMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const everyone = req.body?.everyone !== false;
    if (!sessionId || !waMessageId) {
      return res.status(400).json({ success: false, error: 'session_id dan waMessageId wajib diisi' });
    }
    const result = await SessionManager.revokeMessage(sessionId, waMessageId, everyone);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.revoke',
      target: sessionId,
      detail: `${waMessageId} (everyone=${everyone})`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
}

async function editMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const newContent = String(req.body?.content ?? req.body?.newContent ?? req.body?.message ?? '').trim();
    if (!sessionId || !waMessageId || !newContent) {
      return res.status(400).json({
        success: false,
        error: 'session_id, waMessageId, dan isi pesan baru wajib diisi',
      });
    }
    const result = await SessionManager.editMessage(sessionId, waMessageId, newContent);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.edit',
      target: sessionId,
      detail: waMessageId,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
}

async function forwardMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const targetNumber = String(req.body?.to ?? req.body?.target_number ?? req.body?.targetNumber ?? '').trim();
    if (!sessionId || !waMessageId || !targetNumber) {
      return res.status(400).json({
        success: false,
        error: 'session_id, waMessageId, dan nomor/JID tujuan (to) wajib diisi',
      });
    }
    const result = await SessionManager.forwardMessage(sessionId, waMessageId, targetNumber);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.forward',
      target: sessionId,
      detail: `${waMessageId} -> ${result.forwardedTo}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
}

async function checkNumbersRegistered(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'session_id wajib dipilih' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    let numbers = [];
    if (Array.isArray(req.body?.numbers)) {
      numbers = req.body.numbers;
    } else if (typeof req.body?.numbers === 'string') {
      numbers = req.body.numbers.split(/[\s,;]+/).filter(Boolean);
    } else if (req.body?.to) {
      numbers = [String(req.body.to).trim()];
    }

    if (numbers.length === 0) {
      return res.status(400).json({ success: false, error: 'Minimal 1 nomor telepon wajib diisi' });
    }

    const results = await SessionManager.checkNumbersRegistered(sessionId, numbers);
    return res.json({ success: true, data: results });
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
}

module.exports = {
  sendMessage,
  sendBulkMessages,
  getMessageLogs,
  exportMessageLogsCsv,
  retryMessage,
  retryBulkMessages,
  pauseQueue,
  resumeQueue,
  drainQueue,
  getQueueStats,
  getSessionQueueJobs,
  cancelQueuedLog,
  getConversations,
  getConversationThread,
  markInboxRead,
  getUnreadSummary,
  reactMessage,
  revokeMessage,
  editMessage,
  forwardMessage,
  getMessageMedia,
  checkNumbersRegistered,
};
