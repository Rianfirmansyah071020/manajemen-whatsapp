const db = require('../config/db');
const SessionManager = require('../services/SessionManager');
const { normalizePhoneDigits } = require('../services/SessionManager');
const QueueService = require('../services/QueueService');
const WebhookService = require('../services/WebhookService');
const RealtimeBus = require('../services/RealtimeBus');
const MessageComposer = require('../services/MessageComposerService');

const BATCH_INDIVIDUAL_EMIT_LIMIT = 20;

function emitDeletedHistoryEvents(deletedRowsMeta = []) {
  if (!Array.isArray(deletedRowsMeta) || deletedRowsMeta.length === 0) return;
  const bySession = new Map();
  for (const r of deletedRowsMeta) {
    const sid = String(r.session_id || '').trim();
    if (!sid) continue;
    let bucket = bySession.get(sid);
    if (!bucket) {
      bucket = { logIds: [], peers: new Set() };
      bySession.set(sid, bucket);
    }
    if (r.id) bucket.logIds.push(Number(r.id));
    if (r.peer_key) bucket.peers.add(String(r.peer_key));
  }
  for (const [sid, bucket] of bySession.entries()) {
    RealtimeBus.emitRealtime(
      'message:deleted',
      {
        session_id: sid,
        logIds: bucket.logIds,
        peers: Array.from(bucket.peers),
        deletedCount: bucket.logIds.length,
      },
      { scope: 'session', sessionId: sid }
    );
  }
}

function emitQueuedBatchOrItems(sessionId, insertedLogs = [], jobInfos = []) {
  if (!Array.isArray(insertedLogs) || insertedLogs.length === 0) return;
  if (insertedLogs.length <= BATCH_INDIVIDUAL_EMIT_LIMIT) {
    for (let i = 0; i < insertedLogs.length; i += 1) {
      const row = insertedLogs[i];
      if (!row) continue;
      RealtimeBus.emitRealtime(
        'message:status',
        { ...row, ...(jobInfos[i]?.jobId ? { job_id: jobInfos[i].jobId } : {}) },
        { scope: 'session', sessionId }
      );
    }
    return;
  }
  RealtimeBus.emitRealtime(
    'message:batch_queued',
    {
      session_id: sessionId,
      count: insertedLogs.length,
      firstLogIds: insertedLogs.slice(0, 20).map((r) => r.id),
      status: 'queued',
      source_channel: insertedLogs[0]?.source_channel || null,
      triggered_by: insertedLogs[0]?.triggered_by || null,
    },
    { scope: 'session', sessionId }
  );
}

function emitFailedBatchOrItems(sessionId, logIds = [], errorMessage = 'Gagal mengirim pesan') {
  if (!Array.isArray(logIds) || logIds.length === 0) return;
  if (logIds.length <= BATCH_INDIVIDUAL_EMIT_LIMIT) {
    const rows = typeof db.getMessageLogsByIds === 'function' ? db.getMessageLogsByIds(logIds) : [];
    for (const row of rows) {
      RealtimeBus.emitRealtime('message:status', row, { scope: 'session', sessionId: row.session_id || sessionId });
    }
    return;
  }
  RealtimeBus.emitRealtime(
    'message:batch_failed',
    {
      session_id: sessionId,
      count: logIds.length,
      logIds: logIds.slice(0, 50),
      status: 'failed',
      error_message: errorMessage,
    },
    { scope: 'session', sessionId }
  );
}
const SessionRouterService = require('../services/SessionRouterService');
const { getDriverCapabilities } = require('../services/drivers/WaTransportAdapter');
const { isAdminOrMaster, canAccessTemplate, hasMinSessionPermission } = require('../middlewares/authMiddleware');
const mediaStore = require('../utils/mediaStore');
const { streamCsvExport } = require('../utils/csvStream');
const { sendServerError, sanitizeClientErrorMessage } = require('../utils/errorSanitizer');
const { formatRichContentSummary, validateRichPayloads } = require('../utils/richPayload');

function extractPersonalDigitsForOptOut(rawTarget) {
  const clean = String(rawTarget || '').trim();
  if (!clean) return '';
  if (
    clean.endsWith('@g.us') ||
    clean.endsWith('@lid') ||
    clean.endsWith('@broadcast') ||
    clean.endsWith('@newsletter')
  ) {
    return '';
  }
  const bare = clean.includes('@') ? clean.split('@')[0] : clean;
  return normalizePhoneDigits(bare);
}

function assertLogSessionAccess(auth, sessionId, { minPermission = 'viewer' } = {}) {
  if (isAdminOrMaster(auth)) return null;
  if (auth.type === 'apikey' && auth.sessionId) {
    if (auth.sessionId !== sessionId) {
      return { status: 403, error: 'Akses sesi ditolak' };
    }
    return null;
  }
  if (auth.userId) {
    const perm = db.getUserSessionPermission(auth.userId, sessionId);
    if (!perm) {
      return { status: 403, error: 'Anda tidak memiliki akses ke sesi ini' };
    }
    if (!hasMinSessionPermission(perm, minPermission)) {
      return {
        status: 403,
        error: `Peran "${perm}" hanya diizinkan melakukan aksi tingkat "${minPermission}" atau lebih tinggi`,
      };
    }
    return null;
  }
  return { status: 403, error: 'Akses sesi ditolak' };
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

function resolveOutboundSourceMeta(auth) {
  if (!auth) return { source_channel: null, api_key_prefix: null };
  const isApiCall = auth.type === 'apikey' || auth.authChannel === 'bearer';
  return {
    source_channel: isApiCall ? 'api' : 'dashboard',
    api_key_prefix: isApiCall ? auth.keyPrefix || null : null,
  };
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
      error: `Kuota kirim harian akun "${session.session_id}" tercapai (${res.usedToday}/${res.limit} pesan hari ini).`,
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

function extractMediaFlagOptions(body = {}) {
  const strictSendSeen = body.sendSeen !== undefined ? db.parseStrictBoolean(body.sendSeen, false) : undefined;
  return {
    ...(body.quotedMessageId ? { quotedMessageId: String(body.quotedMessageId).trim() } : {}),
    ...(Array.isArray(body.mentions) && body.mentions.length > 0 ? { mentions: body.mentions } : {}),
    ...(Array.isArray(body.groupMentions) && body.groupMentions.length > 0 ? { groupMentions: body.groupMentions } : {}),
    ...(typeof strictSendSeen === 'boolean' ? { sendSeen: strictSendSeen } : {}),
    ...(db.parseStrictBoolean(body.sendAudioAsVoice, false) === true ? { sendAudioAsVoice: true } : {}),
    ...(db.parseStrictBoolean(body.sendMediaAsDocument, false) === true ? { sendMediaAsDocument: true } : {}),
    ...(db.parseStrictBoolean(body.sendMediaAsSticker, false) === true ? { sendMediaAsSticker: true } : {}),
    ...(db.parseStrictBoolean(body.sendMediaAsHd, false) === true ? { sendMediaAsHd: true } : {}),
    ...(db.parseStrictBoolean(body.isViewOnce, false) === true ? { isViewOnce: true } : {}),
    ...(db.parseStrictBoolean(body.sendVideoAsGif, false) === true ? { sendVideoAsGif: true } : {}),
  };
}

function buildStoredSendOptions({ rich = {}, mediaFlags = {} } = {}) {
  const out = {
    ...(rich.location ? { location: rich.location } : {}),
    ...(rich.poll ? { poll: rich.poll } : {}),
    ...(rich.contact ? { contact: rich.contact } : {}),
    ...(rich.event ? { event: rich.event } : {}),
    ...(rich.template ? { template: rich.template } : {}),
    ...(rich.interactive ? { interactive: rich.interactive } : {}),
    ...mediaFlags,
  };
  return Object.keys(out).length > 0 ? out : null;
}

function validateDriverRequirements(session, { isGroup = false, rich = {} } = {}) {
  const caps = getDriverCapabilities(session?.driver_type || 'wwebjs');
  if ((rich.template || rich.interactive) && !caps.supportsTemplatesHsm && !caps.supportsInteractive) {
    return {
      ok: false,
      code: 400,
      error: `Akun "${session.session_id}" menggunakan driver ${session.driver_type || 'wwebjs'} yang tidak mendukung payload template HSM / interactive Cloud API`,
    };
  }
  if (rich.poll && !caps.supportsPoll) {
    return { ok: false, code: 400, error: `Driver akun "${session.session_id}" tidak mendukung Polling` };
  }
  if (rich.event && !caps.supportsScheduledEvent) {
    return { ok: false, code: 400, error: `Driver akun "${session.session_id}" tidak mendukung Acara Terjadwal` };
  }
  if (isGroup && !caps.supportsGroups) {
    return { ok: false, code: 400, error: `Driver akun "${session.session_id}" tidak mendukung pengiriman ke grup` };
  }
  return { ok: true };
}

function resolveTargetSessionForSend(
  req,
  {
    minPermission = 'agent',
    allowDisconnected = false,
    requestedCount = 1,
    peer = '',
    requirements = {},
  } = {}
) {
  const explicitId = String(req.body?.session_id || req.query?.session_id || '').trim();
  const hasPoolOrCategory = Boolean(req.body?.session_pool || req.body?.session_category);

  if (!explicitId && hasPoolOrCategory) {
    const routed = SessionRouterService.selectCandidateSessions({
      auth: req.auth,
      sessionPool: req.body?.session_pool,
      sessionCategory: req.body?.session_category,
      strategy: req.body?.routing_strategy,
      peer,
      minPermission,
      requestedCount,
      allowDisconnected,
      requirements,
    });
    if (!routed.ok) {
      return routed;
    }
    return { ok: true, session: routed.session, routed: true, routingStrategy: routed.strategy };
  }

  const sessionId = explicitId || (req.auth?.role === 'session' ? req.auth.sessionId : '');
  if (!sessionId) {
    return { ok: false, code: 400, error: 'session_id wajib diisi (atau tentukan session_pool/session_category)' };
  }
  const session = db.getSessionById(sessionId);
  const ready = validateSessionReadyForQueue(session, allowDisconnected);
  if (!ready.ok) return ready;
  const capCheck = validateDriverRequirements(session, {
    isGroup: Boolean(requirements.isGroup),
    rich: requirements.rich || {},
  });
  if (!capCheck.ok) return capCheck;
  return { ok: true, session, routed: false, routingStrategy: null };
}

function shouldEnableHumanHandoff(req) {
  return (
    db.parseStrictBoolean(req.body?.human_handoff, false) === true ||
    db.parseStrictBoolean(req.body?.pause_bot, false) === true ||
    Number(req.body?.pause_bot_minutes || 0) > 0 ||
    db.getGatewaySetting('human_handoff_on_manual_reply', 'false') === 'true'
  );
}

function resolveHumanHandoffMinutes(req) {
  return Number(req.body?.pause_bot_minutes || 0) > 0
    ? Number(req.body.pause_bot_minutes)
    : Number(db.getGatewaySetting('human_handoff_minutes', '60')) || 60;
}

function extractRetryMediaAndOptions(oldLog) {
  const mediaItems =
    Array.isArray(oldLog.media_items) && oldLog.media_items.length > 0
      ? oldLog.media_items
      : oldLog.media_url
        ? [{ url: oldLog.media_url, mimetype: oldLog.media_mime || null, filename: oldLog.media_filename || null }]
        : [];
  const isMedia = oldLog.message_type === 'media' && mediaItems.length > 0;
  const savedOpts = oldLog.send_options && typeof oldLog.send_options === 'object' ? oldLog.send_options : {};
  const preservedPoll = savedOpts.poll || null;
  const preservedLocation = savedOpts.location || null;
  const preservedContact = savedOpts.contact || null;
  const preservedEvent = savedOpts.event || null;
  const preservedTemplate = savedOpts.template || null;
  const preservedInteractive = savedOpts.interactive || null;
  const preservedType = isMedia
    ? 'media'
    : oldLog.message_type && oldLog.message_type !== 'text'
      ? oldLog.message_type
      : preservedTemplate
        ? 'template'
        : preservedInteractive
          ? 'interactive'
          : preservedPoll
            ? 'poll'
            : preservedLocation
              ? 'location'
              : preservedContact
                ? 'vcard'
                : preservedEvent
                  ? 'event'
                  : 'text';
  const mediaFlags = extractMediaFlagOptions(savedOpts);
  const pollOptions = Array.isArray(oldLog.poll_options) && oldLog.poll_options.length > 0
    ? oldLog.poll_options
    : preservedPoll?.options || [];
  return {
    mediaItems,
    isMedia,
    primaryMedia: mediaItems[0] || null,
    savedOpts,
    preservedRich: {
      ...(preservedLocation ? { location: preservedLocation } : {}),
      ...(preservedPoll ? { poll: preservedPoll } : {}),
      ...(preservedContact ? { contact: preservedContact } : {}),
      ...(preservedEvent ? { event: preservedEvent } : {}),
      ...(preservedTemplate ? { template: preservedTemplate } : {}),
      ...(preservedInteractive ? { interactive: preservedInteractive } : {}),
    },
    mediaFlags,
    preservedType,
    pollOptions,
  };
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
          ...(first.mimetype ? { mimetype: first.mimetype } : {}),
          ...(first.filename ? { filename: first.filename } : {}),
        }),
    mediaItems: items,
    ...(fallbackCaption ? { caption: fallbackCaption } : {}),
  };
}

async function sendMessage(req, res) {
  let newlyCreatedRefs = [];
  let createdLogId = null;
  try {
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
      respectQuietHours,
      bypassQuietHours,
      location,
      poll,
      contact,
      event,
      template,
      interactive,
      idempotency_key,
    } = req.body || {};

    const recipient = String(to || '').trim();
    if (!recipient) {
      return res.status(400).json({ success: false, error: 'Nomor tujuan (to) wajib diisi' });
    }

    const richCheck = validateRichPayloads({ location, poll, contact, event, template, interactive });
    if (!richCheck.ok) {
      return res.status(400).json({ success: false, error: richCheck.error });
    }

    const sessionRes = resolveTargetSessionForSend(req, {
      minPermission: 'agent',
      allowDisconnected: db.parseStrictBoolean(req.body?.forceQueue, false) === true,
      requestedCount: 1,
      peer: recipient,
      requirements: {
        isGroup: recipient.endsWith('@g.us'),
        hasPoll: Boolean(richCheck.poll),
        hasEvent: Boolean(richCheck.event),
        hasTemplate: Boolean(richCheck.template),
        hasInteractive: Boolean(richCheck.interactive),
        rich: richCheck,
      },
    });
    if (!sessionRes.ok) {
      return res.status(sessionRes.code).json({ success: false, error: sessionRes.error });
    }
    const session = sessionRes.session;
    const sessionId = session.session_id;
    targetSessionId = sessionId;
    res.locals.apiSendMeta = {
      session_id: sessionId,
      target_number: recipient,
      recipient_count: 1,
    };

    const cleanIdempotencyKey = String(idempotency_key || req.get('Idempotency-Key') || '').trim();
    if (cleanIdempotencyKey) {
      const existingDup = db.findMessageLogByIdempotencyKey(sessionId, cleanIdempotencyKey);
      if (existingDup) {
        res.locals.apiSendMeta = {
          session_id: existingDup.session_id,
          target_number: existingDup.target_number,
          recipient_count: 1,
          message_type: existingDup.message_type || 'text',
          content_preview: existingDup.content || null,
          log_id: existingDup.id,
          job_id: existingDup.job_id || null,
          outcome: 'deduplicated',
        };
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

    let contentText = String(message ?? text ?? '').trim();
    const templateRow = template_id ? db.getTemplateById(Number(template_id)) : null;
    if (template_id && !templateRow) {
      return res.status(404).json({ success: false, error: 'Template tidak ditemukan' });
    }
    if (templateRow && !canAccessTemplate(req.auth, templateRow)) {
      return res.status(403).json({ success: false, error: 'Anda tidak memiliki akses ke template ini' });
    }

    const validLocation = richCheck.location;
    const validPoll = richCheck.poll;
    const validContact = richCheck.contact;
    const validEvent = richCheck.event;
    const validTemplate = richCheck.template;
    const validInteractive = richCheck.interactive;
    const hasValidLocation = Boolean(validLocation);
    const hasValidPoll = Boolean(validPoll);
    const hasValidContact = Boolean(validContact);
    const hasValidEvent = Boolean(validEvent);
    const hasValidTemplate = Boolean(validTemplate);
    const hasValidInteractive = Boolean(validInteractive);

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

    if (
      !contentText &&
      !hasMedia &&
      !templateRow &&
      !hasValidLocation &&
      !hasValidPoll &&
      !hasValidContact &&
      !hasValidEvent &&
      !hasValidTemplate &&
      !hasValidInteractive
    ) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(400).json({
        success: false,
        error: 'Isi pesan (message) atau media wajib diisi',
      });
    }

    const digits = extractPersonalDigitsForOptOut(recipient);
    const contactRow = digits ? db.getSessionContactByPhone(sessionId, digits) : null;
    const isBlockedOrOptedOut =
      digits && typeof db.isNumberOptedOutOrBlocked === 'function'
        ? db.isNumberOptedOutOrBlocked(sessionId, digits)
        : Boolean(contactRow?.is_opted_out);
    if ((contactRow?.is_opted_out || isBlockedOrOptedOut) && db.parseStrictBoolean(req.body?.ignoreOptOut, false) !== true) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(409).json({
        success: false,
        error:
          isBlockedOrOptedOut && !contactRow?.is_opted_out
            ? 'Kontak tujuan masuk Global Blocklist / Opt-Out lintas sesi'
            : 'Kontak tujuan sedang dalam status Opt-Out (Berhenti Berlangganan)',
      });
    }

    const wantsCompose = db.parseStrictBoolean(compose, false) === true;
    if (templateRow || wantsCompose) {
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
      hasMedia && (wantsCompose || templateRow)
        ? caption || contentText
        : caption;

    const richSummary = formatRichContentSummary({
      hasMedia,
      location: validLocation,
      poll: validPoll,
      contact: validContact,
      event: validEvent,
      template: validTemplate,
      interactive: validInteractive,
    });
    const messageType = richSummary.messageType;
    const mediaLabel =
      mediaItems.length > 1
        ? `[${mediaItems.length} Media: ${primaryMedia?.filename || primaryMedia?.url || 'lampiran'}]`
        : `[Media: ${primaryMedia?.filename || primaryMedia?.url}]`;
    const logPreview = hasMedia
      ? effectiveCaption || contentText || mediaLabel
      : richSummary.preview || contentText;
    const mediaFlags = extractMediaFlagOptions(req.body || {});
    const sendOptionsToStore = buildStoredSendOptions({
      rich: {
        location: validLocation,
        poll: validPoll,
        contact: validContact,
        event: validEvent,
        template: validTemplate,
        interactive: validInteractive,
      },
      mediaFlags,
    });

    const outboundSourceMeta = resolveOutboundSourceMeta(req.auth);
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
        ...outboundSourceMeta,
        idempotency_key: cleanIdempotencyKey || null,
        quoted_message_id: quotedMessageId ? String(quotedMessageId).trim() : null,
        poll_options: validPoll ? validPoll.options : [],
        send_options: sendOptionsToStore,
      },
    ]);
    if (!quotaReserve.ok) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(quotaReserve.code).json({ success: false, error: quotaReserve.error });
    }

    const logEntry = quotaReserve.inserted[0];
    createdLogId = logEntry.id;
    RealtimeBus.emitRealtime('message:status', logEntry, { scope: 'session', sessionId });

    const jobInfo = await QueueService.enqueue(sessionId, {
      logId: logEntry.id,
      to: recipient,
      message: contentText,
      ...buildQueueMediaFields(mediaItems, effectiveCaption),
      ...(validLocation ? { location: validLocation } : {}),
      ...(validPoll ? { poll: validPoll } : {}),
      ...(validContact ? { contact: validContact } : {}),
      ...(validEvent ? { event: validEvent } : {}),
      ...(validTemplate ? { template: validTemplate } : {}),
      ...(validInteractive ? { interactive: validInteractive } : {}),
      ...mediaFlags,
      simulateTyping: simulateTyping === undefined ? undefined : db.parseStrictBoolean(simulateTyping, false),
      delayMs: delayParsed.value,
      respectQuietHours: db.parseStrictBoolean(respectQuietHours, false),
      bypassQuietHours: db.parseStrictBoolean(bypassQuietHours, false),
    });

    res.locals.apiSendMeta = {
      session_id: sessionId,
      target_number: recipient,
      recipient_count: 1,
      message_type: messageType,
      content_preview: logPreview,
      log_id: logEntry.id,
      job_id: jobInfo.jobId || null,
      outcome: 'accepted',
    };

    if (shouldEnableHumanHandoff(req) && !recipient.endsWith('@g.us') && typeof db.setConversationHumanHandoff === 'function') {
      const handoffMeta = db.setConversationHumanHandoff(sessionId, recipient, { minutes: resolveHumanHandoffMinutes(req) });
      if (handoffMeta) {
        RealtimeBus.emitRealtime('inbox:meta_updated', handoffMeta, { scope: 'session', sessionId });
        RealtimeBus.emitRealtime(
          'inbox:handoff',
          {
            session_id: sessionId,
            peer: handoffMeta.peer_key || recipient,
            peer_key: handoffMeta.peer_key || recipient,
            active: true,
            human_handled_until: handoffMeta.human_handled_until || null,
            humanHandledUntil: handoffMeta.human_handled_until || null,
          },
          { scope: 'session', sessionId }
        );
      }
    }

    return res.status(202).json({
      success: true,
      data: {
        logId: logEntry.id,
        jobId: jobInfo.jobId,
        queueMode: jobInfo.mode,
        session_id: sessionId,
        routed: sessionRes.routed,
        routingStrategy: sessionRes.routingStrategy,
        to: recipient,
        mediaCount: mediaItems.length,
        status: 'queued',
      },
    });
  } catch (err) {
    if (createdLogId) {
      try {
        const failedLog = db.updateMessageLogStatus(createdLogId, { status: 'failed', error_message: err.message });
        if (failedLog) {
          RealtimeBus.emitRealtime('message:status', failedLog, { scope: 'session', sessionId: failedLog.session_id });
        }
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
  let targetSessionId = null;
  try {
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
      ignoreOptOut,
      idempotency_key,
      location,
      poll,
      contact,
      event,
      template,
      interactive,
    } = req.body || {};

    const bulkRichCheck = validateRichPayloads({ location, poll, contact, event, template, interactive });
    if (!bulkRichCheck.ok) {
      return res.status(400).json({ success: false, error: bulkRichCheck.error });
    }

    const sessionRes = resolveTargetSessionForSend(req, {
      minPermission: 'operator',
      allowDisconnected: db.parseStrictBoolean(req.body?.forceQueue, false) === true,
      requestedCount: Array.isArray(recipients) ? Math.max(1, recipients.length) : 1,
      requirements: {
        isGroup:
          Array.isArray(recipients) &&
          recipients.some((r) => String(typeof r === 'string' ? r : r?.to || '').trim().endsWith('@g.us')),
        hasPoll: Boolean(bulkRichCheck.poll),
        hasEvent: Boolean(bulkRichCheck.event),
        hasTemplate: Boolean(bulkRichCheck.template),
        hasInteractive: Boolean(bulkRichCheck.interactive),
        rich: bulkRichCheck,
      },
    });
    if (!sessionRes.ok) {
      return res.status(sessionRes.code).json({ success: false, error: sessionRes.error });
    }
    const session = sessionRes.session;
    const sessionId = session.session_id;
    targetSessionId = sessionId;
    res.locals.apiSendMeta = {
      session_id: sessionId,
      message_type: 'bulk',
    };

    const cleanBulkIdempotency = String(idempotency_key || req.get('Idempotency-Key') || '').trim();
    if (cleanBulkIdempotency) {
      const existingFirst = db.findMessageLogByIdempotencyKey(sessionId, `${cleanBulkIdempotency}:0`);
      if (existingFirst) {
        res.locals.apiSendMeta = {
          session_id: sessionId,
          target_number: existingFirst.target_number,
          recipient_count: 0,
          message_type: 'bulk',
          content_preview: existingFirst.content || null,
          log_id: existingFirst.id,
          job_id: existingFirst.job_id || null,
          outcome: 'deduplicated',
        };
        return res.status(200).json({
          success: true,
          deduplicated: true,
          data: {
            session_id: sessionId,
            queueMode: QueueService.getMode(),
            queuedCount: 0,
            deduplicatedFromLogId: existingFirst.id,
          },
        });
      }
    }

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

    const bulkValidLocation = bulkRichCheck.location;
    const bulkValidPoll = bulkRichCheck.poll;
    const bulkValidContact = bulkRichCheck.contact;
    const bulkValidEvent = bulkRichCheck.event;
    const bulkValidTemplate = bulkRichCheck.template;
    const bulkValidInteractive = bulkRichCheck.interactive;
    const hasRichObject = Boolean(
      bulkValidLocation ||
        bulkValidPoll ||
        bulkValidContact ||
        bulkValidEvent ||
        bulkValidTemplate ||
        bulkValidInteractive
    );

    const candidatePhones = [];
    for (const item of resolvedList) {
      const rawTarget = typeof item === 'string' ? item.trim() : String(item?.to || '').trim();
      const digits = extractPersonalDigitsForOptOut(rawTarget);
      if (digits) candidatePhones.push(digits);
    }
    const skipOptOutFilter = db.parseStrictBoolean(ignoreOptOut, false) === true;
    const contactsByPhone = db.getSessionContactsMapByPhones(sessionId, candidatePhones);
    const blockedPhonesSet =
      !skipOptOutFilter && typeof db.getBlockedPhonesSet === 'function'
        ? db.getBlockedPhonesSet(sessionId, candidatePhones)
        : new Set();
    const groupsByJid = new Map(db.listSessionGroups(sessionId).map((g) => [g.id, g]));

    const shouldCompose = db.parseStrictBoolean(compose, true) !== false;
    const pendingItems = [];
    let skippedOptOut = 0;

    for (let idx = 0; idx < resolvedList.length; idx += 1) {
      const item = resolvedList[idx];
      const rawTarget = typeof item === 'string' ? item.trim() : String(item?.to || '').trim();
      if (!rawTarget) continue;

      const normalizedDigits = extractPersonalDigitsForOptOut(rawTarget);
      const storedContact = normalizedDigits ? contactsByPhone.get(normalizedDigits) : null;
      if (!skipOptOutFilter && (storedContact?.is_opted_out || (normalizedDigits && blockedPhonesSet.has(normalizedDigits)))) {
        skippedOptOut += 1;
        continue;
      }

      const rawTemplate =
        typeof item === 'string'
          ? baseBody
          : String(item?.message ?? baseBody).trim();

      if (!rawTemplate && !hasMedia && !hasRichObject) continue;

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
    const bulkSummary = formatRichContentSummary({
      hasMedia,
      location: bulkValidLocation,
      poll: bulkValidPoll,
      contact: bulkValidContact,
      event: bulkValidEvent,
      template: bulkValidTemplate,
      interactive: bulkValidInteractive,
    });
    const bulkRichPreview = hasMedia ? null : bulkSummary.preview || null;
    const bulkMsgType = bulkSummary.messageType;
    const bulkMediaFlags = extractMediaFlagOptions(req.body || {});
    const bulkSendOptions = buildStoredSendOptions({
      rich: {
        location: bulkValidLocation,
        poll: bulkValidPoll,
        contact: bulkValidContact,
        event: bulkValidEvent,
        template: bulkValidTemplate,
        interactive: bulkValidInteractive,
      },
      mediaFlags: bulkMediaFlags,
    });
    const bulkSourceMeta = resolveOutboundSourceMeta(req.auth);
    const logEntries = pendingItems.map((it, idx) => ({
      session_id: sessionId,
      direction: 'outbound',
      target_number: it.rawTarget,
      message_type: bulkMsgType,
      content: hasMedia ? it.effectiveCaption || mediaBulkLabel : bulkRichPreview || it.bodyText,
      media_url: primaryMedia?.url || null,
      media_mime: hasMedia ? primaryMedia?.mimetype || null : null,
      media_filename: hasMedia ? primaryMedia?.filename || null : null,
      media_items: mediaItems,
      ...(bulkValidPoll ? { poll_options: bulkValidPoll.options } : {}),
      ...(bulkSendOptions ? { send_options: bulkSendOptions } : {}),
      ...(bulkMediaFlags.quotedMessageId ? { quoted_message_id: bulkMediaFlags.quotedMessageId } : {}),
      ...(cleanBulkIdempotency ? { idempotency_key: `${cleanBulkIdempotency}:${idx}` } : {}),
      status: 'queued',
      triggered_by: req.auth.actor || null,
      ...bulkSourceMeta,
    }));

    const quotaReserve = reserveQuotaOrError(session, logEntries);
    if (!quotaReserve.ok) {
      mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
      return res.status(quotaReserve.code).json({ success: false, error: quotaReserve.error });
    }

    const insertedLogs = quotaReserve.inserted;
    insertedLogIds = insertedLogs.map((row) => row.id);
    const bulkSimTyping = simulateTyping === undefined ? undefined : db.parseStrictBoolean(simulateTyping, false);
    const jobPayloads = insertedLogs.map((logRow, i) => ({
      logId: logRow.id,
      to: pendingItems[i].rawTarget,
      message: pendingItems[i].bodyText,
      ...buildQueueMediaFields(mediaItems, pendingItems[i].effectiveCaption),
      ...(bulkValidLocation ? { location: bulkValidLocation } : {}),
      ...(bulkValidPoll ? { poll: bulkValidPoll } : {}),
      ...(bulkValidContact ? { contact: bulkValidContact } : {}),
      ...(bulkValidEvent ? { event: bulkValidEvent } : {}),
      ...(bulkValidTemplate ? { template: bulkValidTemplate } : {}),
      ...(bulkValidInteractive ? { interactive: bulkValidInteractive } : {}),
      ...bulkMediaFlags,
      simulateTyping: bulkSimTyping,
      respectQuietHours: db.parseStrictBoolean(respectQuietHours, false) === true,
      bypassQuietHours: db.parseStrictBoolean(bypassQuietHours, false) === true,
      delayMs: delayParsed.value,
    }));

    const jobInfos = await QueueService.enqueueBulk(sessionId, jobPayloads);
    emitQueuedBatchOrItems(sessionId, insertedLogs, jobInfos);
    if (shouldEnableHumanHandoff(req) && typeof db.setConversationHumanHandoff === 'function') {
      const handoffMins = resolveHumanHandoffMinutes(req);
      const emittedHandoffPeers = new Set();
      for (const it of pendingItems) {
        if (!String(it.rawTarget || '').endsWith('@g.us')) {
          const handoffMeta = db.setConversationHumanHandoff(sessionId, it.rawTarget, { minutes: handoffMins });
          const pKey = handoffMeta?.peer_key || it.rawTarget;
          if (handoffMeta && emittedHandoffPeers.size < BATCH_INDIVIDUAL_EMIT_LIMIT && !emittedHandoffPeers.has(pKey)) {
            emittedHandoffPeers.add(pKey);
            RealtimeBus.emitRealtime('inbox:meta_updated', handoffMeta, { scope: 'session', sessionId });
          }
        }
      }
    }
    const queuedJobs = insertedLogs.map((logRow, i) => ({
      logId: logRow.id,
      jobId: jobInfos[i]?.jobId || null,
      to: pendingItems[i].rawTarget,
    }));

    res.locals.apiSendMeta = {
      session_id: sessionId,
      target_number: pendingItems.length === 1 ? pendingItems[0].rawTarget : `${pendingItems.length} penerima`,
      recipient_count: queuedJobs.length,
      message_type: bulkMsgType,
      content_preview: bulkRichPreview || pendingItems[0]?.effectiveCaption || pendingItems[0]?.bodyText || null,
      log_id: insertedLogs[0]?.id || null,
      job_id: queuedJobs[0]?.jobId || null,
      log_ids: insertedLogIds,
      outcome: 'accepted',
    };

    return res.status(202).json({
      success: true,
      data: {
        session_id: sessionId,
        routed: sessionRes.routed,
        routingStrategy: sessionRes.routingStrategy,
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
        emitFailedBatchOrItems(targetSessionId, insertedLogIds, err.message);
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

function resolveMessageLogReadScope(req) {
  let sessionId = req.query.session_id ? String(req.query.session_id).trim() : undefined;
  let sessionIds;

  if (req.auth.type === 'apikey' && req.auth.sessionId) {
    sessionId = req.auth.sessionId;
  } else if (sessionId) {
    const deny = assertLogSessionAccess(req.auth, sessionId);
    if (deny) return { deny };
  } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
    sessionIds = db.getUserSessionIds(req.auth.userId);
  }

  return { sessionId, sessionIds };
}

function resolveMessageLogOperatorScope(req, rawSessionId = null) {
  const cleanSessionId = rawSessionId ? String(rawSessionId).trim() : '';
  if (isAdminOrMaster(req.auth)) {
    return { sessionId: cleanSessionId || undefined, sessionIds: undefined };
  }
  if (req.auth.type === 'apikey' && req.auth.sessionId) {
    if (cleanSessionId && cleanSessionId !== req.auth.sessionId) {
      return { deny: { status: 403, error: 'Session API key tidak memiliki akses ke sesi lain' } };
    }
    return { sessionId: req.auth.sessionId, sessionIds: undefined };
  }
  if (cleanSessionId) {
    const deny = assertLogSessionAccess(req.auth, cleanSessionId, { minPermission: 'operator' });
    if (deny) return { deny };
    return { sessionId: cleanSessionId, sessionIds: undefined };
  }
  if (req.auth.userId) {
    const sessions = db.getSessionsForUser(req.auth.userId);
    const operatorSids = sessions
      .filter((s) => hasMinSessionPermission(s.my_permission || s.permission, 'operator'))
      .map((s) => s.session_id);
    if (operatorSids.length === 0) {
      return {
        deny: {
          status: 403,
          error: 'Peran akses Anda tidak memiliki izin operator atau owner untuk menghapus riwayat pesan',
        },
      };
    }
    return { sessionId: undefined, sessionIds: operatorSids };
  }
  return { deny: { status: 403, error: 'Akses penghapusan riwayat ditolak' } };
}

function parseAuditLogFilters(query = {}) {
  return {
    status: query.status ? String(query.status).trim() : undefined,
    direction: query.direction ? String(query.direction).trim() : undefined,
    source: query.source ? String(query.source).trim() : undefined,
    triggered_by: query.triggered_by ? String(query.triggered_by).trim() : undefined,
    q: query.q ? String(query.q).trim() : undefined,
    dateFrom: query.dateFrom ? String(query.dateFrom).trim() : undefined,
    dateTo: query.dateTo ? String(query.dateTo).trim() : undefined,
  };
}

function parseApiSendLogFilters(query = {}) {
  return {
    key_type: query.key_type ? String(query.key_type).trim() : undefined,
    outcome: query.outcome ? String(query.outcome).trim() : undefined,
    http_status: query.http_status ? String(query.http_status).trim() : undefined,
    wa_status: query.wa_status ? String(query.wa_status).trim() : undefined,
    key_fingerprint: query.key_fingerprint ? String(query.key_fingerprint).trim() : undefined,
    q: query.q ? String(query.q).trim() : undefined,
    dateFrom: query.dateFrom ? String(query.dateFrom).trim() : undefined,
    dateTo: query.dateTo ? String(query.dateTo).trim() : undefined,
  };
}

async function getApiSendLogs(req, res) {
  try {
    const scope = resolveMessageLogReadScope(req);
    if (scope.deny) return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });

    const requestedLimit = req.query.limit ? Number(req.query.limit) : 25;
    const clampedLimit = Math.min(Math.max(Math.floor(requestedLimit) || 25, 1), 200);
    const filters = parseApiSendLogFilters(req.query);
    const queryOpts = {
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      ...filters,
    };

    const result = db.queryApiSendLogs({
      ...queryOpts,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: clampedLimit,
    });
    const summary = db.getApiSendLogSummary(queryOpts);

    return res.json({
      success: true,
      data: result.rows,
      summary,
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

async function getApiSendLogDetail(req, res) {
  try {
    const logId = Number(req.params.logId);
    if (!Number.isInteger(logId) || logId <= 0) {
      return res.status(400).json({ success: false, error: 'ID log API tidak valid' });
    }
    const row = db.getApiSendLogById(logId);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Log pengiriman API tidak ditemukan' });
    }
    if (row.session_id) {
      const deny = assertLogSessionAccess(req.auth, row.session_id);
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    } else if (!isAdminOrMaster(req.auth)) {
      return res.status(403).json({ success: false, error: 'Akses log API tanpa sesi khusus admin' });
    }
    return res.json({ success: true, data: row });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function exportApiSendLogsCsv(req, res) {
  try {
    const scope = resolveMessageLogReadScope(req);
    if (scope.deny) return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });

    const maxExportRows = Number(process.env.EXPORT_MAX_ROWS || 50000);
    const { total, maxRows, iterator } = db.iterateApiSendLogsForExport({
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      ...parseApiSendLogFilters(req.query),
      maxRows: maxExportRows,
    });

    const headers = [
      'id',
      'created_at',
      'request_id',
      'method',
      'endpoint',
      'session_id',
      'key_type',
      'api_key_name',
      'key_prefix',
      'auth_channel',
      'actor',
      'ip_address',
      'target_number',
      'recipient_count',
      'message_type',
      'content_preview',
      'http_status',
      'outcome',
      'wa_status',
      'log_id',
      'job_id',
      'error_message',
      'duration_ms',
    ];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="api-send-logs.csv"');
    res.setHeader('X-Export-Total', String(total));
    res.setHeader('X-Export-Truncated', total > maxRows ? 'true' : 'false');

    await streamCsvExport(res, {
      iterator,
      headerLine: `\uFEFF${headers.map(csvEscape).join(',')}\r\n`,
      formatBatch: (batch) => batch.map((row) => headers.map((h) => csvEscape(row[h])).join(',')),
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'messages.api_logs_export_csv',
      target: scope.sessionId || 'all_accessible',
      detail: `Ekspor log pengiriman API (${total} baris tersedia)`,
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

async function getMessageLogs(req, res) {
  try {
    const scope = resolveMessageLogReadScope(req);
    if (scope.deny) return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });

    const requestedLimit = req.query.limit ? Number(req.query.limit) : 25;
    const clampedLimit = Math.min(Math.max(Math.floor(requestedLimit) || 25, 1), 200);
    const result = db.queryMessageLogs({
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      ...parseAuditLogFilters(req.query),
      page: req.query.page ? Number(req.query.page) : 1,
      limit: clampedLimit,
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

async function getGroupedMessageLogs(req, res) {
  try {
    const scope = resolveMessageLogReadScope(req);
    if (scope.deny) return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });

    const requestedLimit = req.query.limit ? Number(req.query.limit) : 25;
    const clampedLimit = Math.min(Math.max(Math.floor(requestedLimit) || 25, 1), 200);
    const groupScope = String(req.query.groupScope || '').trim().toLowerCase() === 'peer' ? 'peer' : 'session_peer';
    const result = db.queryGroupedMessageLogs({
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      ...parseAuditLogFilters(req.query),
      groupScope,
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
      meta: {
        groupScope: result.groupScope,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getGroupedPeerThread(req, res) {
  try {
    const scope = resolveMessageLogReadScope(req);
    if (scope.deny) return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });

    const peer = String(req.query.peer || '').trim();
    const groupScope = String(req.query.groupScope || '').trim().toLowerCase() === 'peer' ? 'peer' : 'session_peer';
    if (!peer) {
      return res.status(400).json({ success: false, error: 'Parameter peer/nomor HP wajib diisi' });
    }
    if (groupScope === 'session_peer' && !scope.sessionId) {
      return res.status(400).json({ success: false, error: 'session_id wajib diisi untuk mode per nomor & akun WA' });
    }

    const applyFilters = !(req.query.applyFilters === 'false' || req.query.applyFilters === '0');
    const requestedLimit = req.query.limit ? Number(req.query.limit) : 60;
    const clampedLimit = Math.min(Math.max(Math.floor(requestedLimit) || 60, 1), 200);
    const result = db.queryGroupedPeerThread({
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      peerKey: peer,
      groupScope,
      ...parseAuditLogFilters(req.query),
      applyFilters,
      limit: clampedLimit,
      beforeId: req.query.beforeId ? Number(req.query.beforeId) : null,
    });

    return res.json({
      success: true,
      data: mediaStore.annotateMediaAvailabilityList(result.rows),
      peerInfo: result.peerInfo,
      summary: result.summary,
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
      source: req.query.source ? String(req.query.source).trim() : undefined,
      triggered_by: req.query.triggered_by ? String(req.query.triggered_by).trim() : undefined,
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
      'source_channel',
      'api_key_prefix',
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

    const deny = assertLogSessionAccess(req.auth, oldLog.session_id, { minPermission: 'agent' });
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
    const retryDigits = extractPersonalDigitsForOptOut(oldLog.target_number);
    if (
      retryDigits &&
      typeof db.isNumberOptedOutOrBlocked === 'function' &&
      db.isNumberOptedOutOrBlocked(oldLog.session_id, retryDigits) &&
      db.parseStrictBoolean(req.body?.ignoreOptOut, false) !== true
    ) {
      return res.status(409).json({
        success: false,
        error: 'Kontak tujuan sedang dalam status Opt-Out / Blocklist',
      });
    }

    const retryMeta = extractRetryMediaAndOptions(oldLog);
    if (retryMeta.isMedia) {
      for (const item of retryMeta.mediaItems) {
        if (item.url && String(item.url).startsWith('local://') && !mediaStore.resolveLocalMediaPath(item.url)) {
          return res.status(410).json({
            success: false,
            error: 'File media lampiran sudah kedaluwarsa atau dihapus dari server',
          });
        }
      }
    }
    const mediaJobPatch = retryMeta.isMedia ? buildQueueMediaFields(retryMeta.mediaItems, oldLog.content || '') : {};
    const restoredSendOptions = buildStoredSendOptions({ rich: retryMeta.preservedRich, mediaFlags: retryMeta.mediaFlags });

    const quotaReserve = reserveQuotaOrError(session, [
      {
        session_id: oldLog.session_id,
        direction: 'outbound',
        target_number: oldLog.target_number,
        message_type: retryMeta.preservedType,
        content: oldLog.content || '',
        media_url: retryMeta.isMedia ? retryMeta.primaryMedia?.url || oldLog.media_url : null,
        media_mime: retryMeta.isMedia ? retryMeta.primaryMedia?.mimetype || oldLog.media_mime : null,
        media_filename: retryMeta.isMedia ? retryMeta.primaryMedia?.filename || oldLog.media_filename : null,
        media_items: retryMeta.isMedia ? retryMeta.mediaItems : [],
        poll_options: retryMeta.pollOptions,
        quoted_message_id: oldLog.quoted_message_id || retryMeta.mediaFlags.quotedMessageId || null,
        send_options: restoredSendOptions,
        status: 'queued',
        triggered_by: `${req.auth.actor || 'system'}:retry`,
        ...resolveOutboundSourceMeta(req.auth),
      },
    ]);
    if (!quotaReserve.ok) {
      return res.status(quotaReserve.code).json({ success: false, error: quotaReserve.error });
    }

    const newLog = quotaReserve.inserted[0];
    newLogId = newLog.id;
    RealtimeBus.emitRealtime('message:status', newLog, { scope: 'session', sessionId: oldLog.session_id });

    const jobInfo = await QueueService.enqueue(oldLog.session_id, {
      logId: newLog.id,
      to: oldLog.target_number,
      message: oldLog.content || '',
      respectQuietHours: db.parseStrictBoolean(req.body?.respectQuietHours, false),
      ...retryMeta.preservedRich,
      ...retryMeta.mediaFlags,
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
        const failedRetry = db.updateMessageLogStatus(newLogId, { status: 'failed', error_message: err.message });
        if (failedRetry) {
          RealtimeBus.emitRealtime('message:status', failedRetry, { scope: 'session', sessionId: failedRetry.session_id });
        }
      } catch {}
    }
    return sendServerError(res, err);
  }
}

async function executeBatchRetryLogs(req, candidateLogs, { triggerSuffix = 'retry_bulk', auditAction = 'message.retry_bulk' } = {}) {
  const bySession = new Map();
  const skipped = [];
  const skipOptOut = db.parseStrictBoolean(req.body?.ignoreOptOut, false) === true;
  const forceQueue = Boolean(req.body?.forceQueue);
  const respectQuietHours = db.parseStrictBoolean(req.body?.respectQuietHours, false);

  for (const item of candidateLogs) {
    if (!item || !item.oldLog) {
      skipped.push({ id: item?.id, reason: 'Log tidak ditemukan' });
      continue;
    }
    const oldLog = item.oldLog;
    const deny = assertLogSessionAccess(req.auth, oldLog.session_id, { minPermission: 'agent' });
    if (deny) {
      skipped.push({ id: oldLog.id, reason: deny.error });
      continue;
    }
    if (oldLog.direction !== 'outbound' || oldLog.status !== 'failed') {
      skipped.push({ id: oldLog.id, reason: 'Bukan pesan keluar berstatus failed' });
      continue;
    }
    if (!bySession.has(oldLog.session_id)) bySession.set(oldLog.session_id, []);
    bySession.get(oldLog.session_id).push(oldLog);
  }

  const queued = [];
  for (const [sessionId, rows] of bySession.entries()) {
    const session = db.getSessionById(sessionId);
    const check = validateSessionReadyForQueue(session, forceQueue);
    if (!check.ok) {
      rows.forEach((r) => skipped.push({ id: r.id, reason: check.error }));
      continue;
    }

    const validRows = [];
    for (const oldLog of rows) {
      const retryDigits = extractPersonalDigitsForOptOut(oldLog.target_number);
      if (
        !skipOptOut &&
        retryDigits &&
        typeof db.isNumberOptedOutOrBlocked === 'function' &&
        db.isNumberOptedOutOrBlocked(sessionId, retryDigits)
      ) {
        skipped.push({ id: oldLog.id, reason: 'Kontak tujuan sedang dalam status Opt-Out / Blocklist' });
        continue;
      }
      const retryMeta = extractRetryMediaAndOptions(oldLog);
      const missingLocal =
        retryMeta.isMedia &&
        retryMeta.mediaItems.some((m) => m.url && String(m.url).startsWith('local://') && !mediaStore.resolveLocalMediaPath(m.url));
      if (missingLocal) {
        skipped.push({ id: oldLog.id, reason: 'File media lokal sudah kedaluwarsa' });
        continue;
      }
      validRows.push({ oldLog, retryMeta });
    }
    if (validRows.length === 0) continue;

    const entries = validRows.map(({ oldLog, retryMeta }) => ({
      session_id: sessionId,
      direction: 'outbound',
      target_number: oldLog.target_number,
      message_type: retryMeta.preservedType,
      content: oldLog.content || '',
      media_url: retryMeta.isMedia ? retryMeta.primaryMedia?.url || oldLog.media_url : null,
      media_mime: retryMeta.isMedia ? retryMeta.primaryMedia?.mimetype || oldLog.media_mime : null,
      media_filename: retryMeta.isMedia ? retryMeta.primaryMedia?.filename || oldLog.media_filename : null,
      media_items: retryMeta.isMedia ? retryMeta.mediaItems : [],
      poll_options: retryMeta.pollOptions,
      quoted_message_id: oldLog.quoted_message_id || retryMeta.mediaFlags.quotedMessageId || null,
      send_options: buildStoredSendOptions({ rich: retryMeta.preservedRich, mediaFlags: retryMeta.mediaFlags }),
      status: 'queued',
      triggered_by: `${req.auth.actor || 'system'}:${triggerSuffix}`,
      ...resolveOutboundSourceMeta(req.auth),
    }));

    const quotaReserve = reserveQuotaOrError(session, entries);
    if (!quotaReserve.ok) {
      validRows.forEach(({ oldLog }) => skipped.push({ id: oldLog.id, reason: quotaReserve.error }));
      continue;
    }

    const inserted = quotaReserve.inserted;
    const payloads = inserted.map((newLog, i) => {
      const { oldLog, retryMeta } = validRows[i];
      return {
        logId: newLog.id,
        to: oldLog.target_number,
        message: oldLog.content || '',
        respectQuietHours,
        ...retryMeta.preservedRich,
        ...retryMeta.mediaFlags,
        ...(retryMeta.isMedia ? buildQueueMediaFields(retryMeta.mediaItems, oldLog.content || '') : {}),
      };
    });
    try {
      const infos = await QueueService.enqueueBulk(sessionId, payloads);
      emitQueuedBatchOrItems(sessionId, inserted, infos);
      inserted.forEach((newLog, i) => {
        queued.push({
          oldLogId: validRows[i].oldLog.id,
          logId: newLog.id,
          jobId: infos[i]?.jobId || null,
          session_id: sessionId,
        });
      });
    } catch (qErr) {
      const failedIds = inserted.map((r) => r.id);
      db.markLogListFailed(failedIds, qErr.message);
      emitFailedBatchOrItems(sessionId, failedIds, qErr.message);
      validRows.forEach(({ oldLog }) => skipped.push({ id: oldLog.id, reason: qErr.message }));
    }
  }

  if (queued.length > 0) {
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: auditAction,
      target: `${queued.length} pesan`,
      detail: `Queued ${queued.length}, skipped ${skipped.length}`,
      ip_address: req.ip || null,
    });
  }

  return { queued, skipped };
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

    const logsById = new Map(db.getMessageLogsByIds(uniqueIds).map((row) => [row.id, row]));
    const candidates = uniqueIds.map((id) => ({ id, oldLog: logsById.get(id) || null }));
    const { queued, skipped } = await executeBatchRetryLogs(req, candidates, {
      triggerSuffix: 'retry_bulk',
      auditAction: 'message.retry_bulk',
    });

    return res.status(queued.length > 0 ? 202 : 400).json({
      success: queued.length > 0,
      data: { queuedCount: queued.length, skippedCount: skipped.length, queued, skipped },
      error: queued.length === 0 ? skipped[0]?.reason || 'Tidak ada pesan gagal yang dapat dikirim ulang' : undefined,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function retryFilteredMessages(req, res) {
  try {
    let sessionId = req.body?.session_id ? String(req.body.session_id).trim() : undefined;
    let sessionIds;
    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      sessionId = req.auth.sessionId;
    } else if (sessionId) {
      const deny = assertLogSessionAccess(req.auth, sessionId, { minPermission: 'agent' });
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
      sessionIds = db.getUserSessionIds(req.auth.userId);
    }

    const maxLimit = Math.min(Math.max(Math.floor(Number(req.body?.limit) || 200), 1), 500);
    const matchingRows = [];
    for (let page = 1; matchingRows.length < maxLimit; page += 1) {
      const pageSize = Math.min(200, maxLimit - matchingRows.length);
      const resPage = db.queryMessageLogs({
        session_id: sessionId,
        session_ids: sessionIds,
        status: 'failed',
        direction: 'outbound',
        source: req.body?.source ? String(req.body.source).trim() : undefined,
        triggered_by: req.body?.triggered_by ? String(req.body.triggered_by).trim() : undefined,
        q: req.body?.q ? String(req.body.q).trim() : undefined,
        dateFrom: req.body?.dateFrom ? String(req.body.dateFrom).trim() : undefined,
        dateTo: req.body?.dateTo ? String(req.body.dateTo).trim() : undefined,
        page,
        limit: pageSize,
      });
      if (!resPage.rows || resPage.rows.length === 0) break;
      matchingRows.push(...resPage.rows);
      if (page >= resPage.totalPages) break;
    }

    if (matchingRows.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Tidak ditemukan pesan keluar berstatus failed yang cocok dengan filter',
      });
    }

    const candidates = matchingRows.map((oldLog) => ({ id: oldLog.id, oldLog }));
    const { queued, skipped } = await executeBatchRetryLogs(req, candidates, {
      triggerSuffix: 'retry_filtered',
      auditAction: 'message.retry_filtered',
    });

    return res.status(queued.length > 0 ? 202 : 400).json({
      success: queued.length > 0,
      data: {
        matchedCount: matchingRows.length,
        queuedCount: queued.length,
        skippedCount: skipped.length,
        queued,
        skipped,
      },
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
      assignedFilter: req.query.assigned || req.query.assignedFilter || 'all',
      currentUserId: req.auth?.userId || null,
      ticketStatus: req.query.ticketStatus ? String(req.query.ticketStatus).trim() : '',
      archived: req.query.archived ? String(req.query.archived).trim() : 'exclude',
      slaFilter: req.query.sla || req.query.slaFilter || 'all',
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
      const actorKey = getActorKey(req.auth);
      const data = db.markAllInboxPeersRead({ actorKey, sessionId });
      const readPayload = {
        session_id: sessionId,
        peer: null,
        all: true,
        lastReadLogId: null,
        actorKey,
        userId: req.auth.userId || null,
        ts: Date.now(),
      };
      RealtimeBus.emitRealtime(
        'inbox:read_updated',
        readPayload,
        req.auth.userId ? { scope: 'user', userId: req.auth.userId } : { scope: 'session', sessionId }
      );
      return res.json({ success: true, data });
    }
    const actorKey = getActorKey(req.auth);
    const data = db.markInboxPeerRead({
      actorKey,
      sessionId,
      rawPeer: peer,
      lastReadLogId,
    });
    const readPayload = {
      session_id: sessionId,
      peer: data?.peer || peer,
      all: false,
      lastReadLogId: data?.lastReadLogId || lastReadLogId || null,
      actorKey,
      userId: req.auth.userId || null,
      ts: Date.now(),
    };
    RealtimeBus.emitRealtime(
      'inbox:read_updated',
      readPayload,
      req.auth.userId ? { scope: 'user', userId: req.auth.userId } : { scope: 'session', sessionId }
    );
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
    const totalMessages = db.getTotalMessageCount(sessionIds);
    return res.json({ success: true, data: summary, totalMessages });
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
      q: req.query.q ? String(req.query.q).trim() : '',
      starredOnly: req.query.starredOnly,
    });
    const meta = db.getConversationMeta(sessionId, peer);
    return res.json({
      success: true,
      data: mediaStore.annotateMediaAvailabilityList(result.rows),
      meta,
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

    if (!targetItem || !targetItem.url) {
      return res.status(404).json({ success: false, error: 'Lampiran media tidak tersedia' });
    }

    const targetUrl = String(targetItem.url).trim();
    const inlineRequested = String(req.query.download || '') !== '1';

    if (targetUrl.startsWith('local://')) {
      const resolvedPath = mediaStore.resolveLocalMediaPath(targetUrl);
      if (!resolvedPath) {
        return res.status(404).json({ success: false, error: 'File lampiran sudah tidak ada di disk' });
      }

      const rawName =
        targetItem.filename ||
        logRow.media_filename ||
        mediaStore.extractFilenameFromUrl(targetItem.sourceUrl) ||
        `media-${logId}-${idx + 1}`;
      const rawMime = targetItem.mimetype || logRow.media_mime || '';
      const inferredMime = mediaStore.inferMimeFromFilename(rawName, '');
      const mime =
        rawMime && rawMime !== 'application/octet-stream'
          ? rawMime
          : inferredMime || rawMime || 'application/octet-stream';
      const safeName = mediaStore.ensureFilenameExtension(rawName, mime, `media-${logId}-${idx + 1}`);

      res.setHeader('Content-Type', mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        mediaStore.buildContentDisposition(inlineRequested ? 'inline' : 'attachment', safeName)
      );
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      return res.sendFile(resolvedPath);
    }

    if (/^https?:\/\//i.test(targetUrl)) {
      const urlCheck = await WebhookService.validateResolvedUrl(targetUrl);
      if (!urlCheck.ok) {
        return res.status(400).json({
          success: false,
          error: urlCheck.reason || 'URL media tidak valid atau ditolak kebijakan SSRF',
        });
      }

      let fetched;
      try {
        fetched = await WebhookService._fetchBufferWithSsrfGuard(targetUrl, {
          maxBytes: 25 * 1024 * 1024,
          timeoutMs: 20000,
        });
      } catch (fetchErr) {
        const msg = String(fetchErr?.message || '');
        if (/HTTP\s*(?:404|410)\b/i.test(msg)) {
          return res.status(404).json({
            success: false,
            error: 'File media di server asal sudah tidak tersedia atau kedaluwarsa (404)',
          });
        }
        return res.status(502).json({
          success: false,
          error: sanitizeClientErrorMessage(fetchErr) || 'Gagal mengambil file media dari server asal',
        });
      }

      const fetchedMime = mediaStore.sanitizeMimeType(fetched.mimetype || '', '');
      if (
        fetchedMime &&
        fetchedMime !== 'application/octet-stream' &&
        !mediaStore.isAllowedMediaMime(fetchedMime)
      ) {
        return res.status(400).json({
          success: false,
          error: `Tipe media "${fetchedMime}" dari server asal tidak diizinkan`,
        });
      }

      const urlExtracted = mediaStore.extractFilenameFromUrl(fetched.url || targetUrl);
      const rawExplicit =
        targetItem.filename || (idx === 0 ? logRow.media_filename : '') || '';
      const cleanExplicit = rawExplicit ? mediaStore.sanitizeFilename(rawExplicit, '') : '';
      const resolvedBase =
        cleanExplicit && cleanExplicit !== 'attachment' && cleanExplicit !== urlExtracted
          ? cleanExplicit
          : fetched.filename || cleanExplicit || urlExtracted || '';
      const itemMime = targetItem.mimetype || (idx === 0 ? logRow.media_mime : '') || '';
      const cleanItemMime = itemMime ? mediaStore.sanitizeMimeType(itemMime, '') : '';
      const effectiveMime =
        (cleanItemMime && cleanItemMime !== 'application/octet-stream' ? cleanItemMime : '') ||
        (fetchedMime && fetchedMime !== 'application/octet-stream' ? fetchedMime : '') ||
        mediaStore.inferMimeFromFilename(resolvedBase || fetched.url || targetUrl, '') ||
        cleanItemMime ||
        fetchedMime ||
        'application/octet-stream';
      const magicCheckMime = effectiveMime === 'application/octet-stream' ? 'application/pdf' : effectiveMime;
      if (!mediaStore.verifyMagicBytes(fetched.buffer, magicCheckMime, false)) {
        return res.status(400).json({
          success: false,
          error: 'Konten file dari server asal tidak valid atau berupa halaman HTML/eksekutabel',
        });
      }

      const effectiveFilename = mediaStore.ensureFilenameExtension(
        resolvedBase,
        effectiveMime,
        `media-${logId}-${idx + 1}`
      );

      try {
        const stored = await mediaStore.storeBufferMediaAsync({
          buffer: fetched.buffer,
          mimetype: effectiveMime,
          filename: effectiveFilename,
          subdir: 'outbound',
          skipMagicCheck: true,
        });
        if (stored && typeof db.updateMessageLogMedia === 'function') {
          const nextItems = mediaList.map((it, mIdx) =>
            mIdx === idx
              ? {
                  ...it,
                  url: stored.mediaRef,
                  sourceUrl: it.sourceUrl || targetUrl,
                  mimetype: stored.mimetype,
                  filename: stored.filename,
                }
              : it
          );
          const primaryItem = nextItems[0] || {};
          const shouldRefreshContent =
            logRow.content &&
            /^\[(?:\d+\s+)?Media:\s*https?:\/\/[^\]]+\]$/i.test(String(logRow.content).trim());
          const refreshedContent = shouldRefreshContent
            ? nextItems.length > 1
              ? `[${nextItems.length} Media: ${primaryItem.filename || primaryItem.url || 'lampiran'}]`
              : `[Media: ${primaryItem.filename || primaryItem.url}]`
            : undefined;
          const updatedLog = db.updateMessageLogMedia(logRow.id, {
            media_url: primaryItem.url || stored.mediaRef,
            media_mime: primaryItem.mimetype || stored.mimetype,
            media_filename: primaryItem.filename || stored.filename,
            media_items: nextItems,
            ...(refreshedContent !== undefined ? { content: refreshedContent } : {}),
          });
          if (updatedLog) {
            RealtimeBus.emitRealtime('message:status', updatedLog, { scope: 'session', sessionId: logRow.session_id });
          }
        }
      } catch {
        // Non-fatal: continue streaming fetched buffer even if disk cache write fails
      }

      res.setHeader('Content-Type', effectiveMime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader(
        'Content-Disposition',
        mediaStore.buildContentDisposition(inlineRequested ? 'inline' : 'attachment', effectiveFilename)
      );
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      return res.send(fetched.buffer);
    }

    return res.status(404).json({ success: false, error: 'Lampiran media lokal tidak tersedia' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function reactMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const rawEmoji = req.body?.emoji !== undefined ? req.body.emoji : req.body?.reaction;
    const emoji = rawEmoji === undefined ? '👍' : rawEmoji === null ? '' : String(rawEmoji);
    res.locals.apiSendMeta = {
      session_id: sessionId || null,
      target_number: waMessageId || null,
      recipient_count: waMessageId ? 1 : 0,
      message_type: 'react',
      content_preview: emoji || '(hapus reaksi)',
    };
    if (!sessionId || !waMessageId) {
      return res.status(400).json({ success: false, error: 'session_id dan waMessageId wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = await SessionManager.reactToMessage(sessionId, waMessageId, emoji);
    if (typeof db.updateMessageLogReaction === 'function') {
      const ownJid = SessionManager.clients?.get(sessionId)?.info?.wid?._serialized || null;
      const updated = db.updateMessageLogReaction({
        waMessageId,
        sessionId,
        reactorJid: ownJid || req.auth?.actor || 'me',
        emoji,
      });
      if (updated) {
        RealtimeBus.emitRealtime('message:status', updated, { scope: 'session', sessionId });
      }
    }
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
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
    const deny = assertLogSessionAccess(req.auth, row.session_id, { minPermission: 'agent' });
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

async function deleteMessageLog(req, res) {
  try {
    const logId = Number(req.params.logId);
    if (!Number.isInteger(logId) || logId <= 0) {
      return res.status(400).json({ success: false, error: 'logId tidak valid' });
    }
    const row = db.getMessageLogById(logId);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Catatan riwayat pesan tidak ditemukan' });
    }
    const deny = assertLogSessionAccess(req.auth, row.session_id, { minPermission: 'operator' });
    if (deny) return res.status(deny.status).json({ success: false, error: deny.error });

    if (['queued', 'processing'].includes(String(row.status || '').toLowerCase())) {
      return res.status(400).json({
        success: false,
        error: `Pesan berstatus "${row.status}" masih aktif di antrean dan tidak dapat dihapus. Batalkan antrean terlebih dahulu.`,
      });
    }

    const result = db.deleteHistoryLogsByIds([logId]);
    emitDeletedHistoryEvents(result.deletedRowsMeta);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.delete',
      target: `${row.session_id}:${logId}`,
      detail: `Hapus catatan pesan #${logId} ke ${row.target_number} (${result.deletedMediaCount} media yatim dibersihkan)`,
      ip_address: req.ip || null,
    });

    return res.json({
      success: true,
      data: {
        deletedCount: result.deletedCount,
        logId,
        session_id: row.session_id,
        deletedMediaCount: result.deletedMediaCount,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteBulkMessageLogs(req, res) {
  try {
    const rawIds = Array.isArray(req.body?.logIds) ? req.body.logIds : [];
    const cleanIds = Array.from(
      new Set(rawIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))
    );
    if (cleanIds.length === 0) {
      return res.status(400).json({ success: false, error: 'logIds harus berisi minimal 1 ID catatan yang valid' });
    }
    if (cleanIds.length > 500) {
      return res.status(400).json({ success: false, error: 'Maksimal 500 catatan riwayat per penghapusan massal' });
    }

    const scope = resolveMessageLogOperatorScope(req);
    if (scope.deny) {
      return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });
    }

    const allowedSessionIds = scope.sessionId ? [scope.sessionId] : scope.sessionIds || null;
    if (Array.isArray(allowedSessionIds)) {
      const existingRows = db.getMessageLogsByIds(cleanIds);
      if (existingRows.length > 0) {
        const allowedSet = new Set(allowedSessionIds);
        const authorizedRows = existingRows.filter((r) => allowedSet.has(r.session_id));
        if (authorizedRows.length === 0) {
          return res.status(403).json({
            success: false,
            error: 'Anda tidak memiliki izin operator/owner pada sesi dari pesan yang dipilih',
          });
        }
      }
    }

    const result = db.deleteHistoryLogsByIds(cleanIds, { allowedSessionIds });
    emitDeletedHistoryEvents(result.deletedRowsMeta);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.delete_bulk',
      target: scope.sessionId || 'multi_session',
      detail: `Hapus massal ${result.deletedCount} log (antre dilewati: ${result.skippedQueuedCount}, media: ${result.deletedMediaCount})`,
      ip_address: req.ip || null,
    });

    return res.json({
      success: true,
      data: {
        requestedCount: cleanIds.length,
        deletedCount: result.deletedCount,
        skippedQueuedCount: result.skippedQueuedCount,
        skippedUnauthorizedCount: result.skippedUnauthorizedCount,
        skippedIds: result.skippedQueuedIds,
        deletedMediaCount: result.deletedMediaCount,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deletePeerHistory(req, res) {
  try {
    const peer = String(req.body?.peer || '').trim();
    if (!peer) {
      return res.status(400).json({ success: false, error: 'Parameter peer/nomor tujuan wajib diisi' });
    }
    const groupScope = String(req.body?.groupScope || '').trim().toLowerCase() === 'peer' ? 'peer' : 'session_peer';
    const rawSessionId = req.body?.session_id ? String(req.body.session_id).trim() : null;
    if (groupScope === 'session_peer' && !rawSessionId && !(req.auth.type === 'apikey' && req.auth.sessionId)) {
      return res.status(400).json({ success: false, error: 'session_id wajib diisi untuk hapus per nomor & akun WA' });
    }

    const scope = resolveMessageLogOperatorScope(req, rawSessionId);
    if (scope.deny) {
      return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });
    }

    const applyFilters = db.parseStrictBoolean(req.body?.applyFilters, false) === true;
    const filters = parseAuditLogFilters(req.body || {});
    const result = db.deleteHistoryByPeer({
      peerKey: peer,
      groupScope,
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      ...filters,
      applyFilters,
    });
    emitDeletedHistoryEvents(result.deletedRowsMeta);

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.delete_peer',
      target: `${scope.sessionId || 'all_accessible'}:${peer}`,
      detail: `Hapus ${result.deletedCount} riwayat peer ${peer} (scope: ${groupScope}, antre dilewati: ${result.skippedQueuedCount}, media: ${result.deletedMediaCount})`,
      ip_address: req.ip || null,
    });

    return res.json({
      success: true,
      data: {
        peer,
        groupScope,
        deletedCount: result.deletedCount,
        skippedQueuedCount: result.skippedQueuedCount,
        skippedIds: result.skippedQueuedIds,
        deletedMediaCount: result.deletedMediaCount,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteFilteredHistory(req, res) {
  try {
    const rawSessionId = req.body?.session_id ? String(req.body.session_id).trim() : null;
    const scope = resolveMessageLogOperatorScope(req, rawSessionId);
    if (scope.deny) {
      return res.status(scope.deny.status).json({ success: false, error: scope.deny.error });
    }

    const filters = parseAuditLogFilters(req.body || {});
    const result = db.deleteHistoryByFilter({
      session_id: scope.sessionId,
      session_ids: scope.sessionIds,
      ...filters,
    });
    emitDeletedHistoryEvents(result.deletedRowsMeta);

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.delete_filtered',
      target: scope.sessionId || 'all_accessible',
      detail: `Hapus sesuai filter: ${result.deletedCount} log (antre dilewati: ${result.skippedQueuedCount}, media: ${result.deletedMediaCount})`,
      ip_address: req.ip || null,
    });

    return res.json({
      success: true,
      data: {
        deletedCount: result.deletedCount,
        skippedQueuedCount: result.skippedQueuedCount,
        skippedIds: result.skippedQueuedIds,
        deletedMediaCount: result.deletedMediaCount,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function revokeMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const everyone = req.body?.everyone !== false;
    res.locals.apiSendMeta = {
      session_id: sessionId || null,
      target_number: waMessageId || null,
      recipient_count: waMessageId ? 1 : 0,
      message_type: 'revoke',
      content_preview: waMessageId ? `Tarik pesan ${waMessageId}` : null,
    };
    if (!sessionId || !waMessageId) {
      return res.status(400).json({ success: false, error: 'session_id dan waMessageId wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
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
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function editMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const newContent = String(req.body?.content ?? req.body?.newContent ?? req.body?.message ?? '').trim();
    res.locals.apiSendMeta = {
      session_id: sessionId || null,
      target_number: waMessageId || null,
      recipient_count: waMessageId ? 1 : 0,
      message_type: 'edit',
      content_preview: newContent || null,
    };
    if (!sessionId || !waMessageId || !newContent) {
      return res.status(400).json({
        success: false,
        error: 'session_id, waMessageId, dan isi pesan baru wajib diisi',
      });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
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
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function forwardMessage(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim();
    const targetNumber = String(req.body?.to ?? req.body?.target_number ?? req.body?.targetNumber ?? '').trim();
    res.locals.apiSendMeta = {
      session_id: sessionId || null,
      target_number: targetNumber || waMessageId || null,
      recipient_count: targetNumber ? 1 : 0,
      message_type: 'forward',
      content_preview: waMessageId ? `Teruskan ${waMessageId}` : null,
    };
    if (!sessionId || !waMessageId || !targetNumber) {
      return res.status(400).json({
        success: false,
        error: 'session_id, waMessageId, dan nomor/JID tujuan (to) wajib diisi',
      });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const sourceMeta = resolveOutboundSourceMeta(req.auth);
    const result = await SessionManager.forwardMessage(sessionId, waMessageId, targetNumber, {
      sourceChannel: sourceMeta.source_channel || 'dashboard',
      apiKeyPrefix: sourceMeta.api_key_prefix || null,
      triggeredBy: sourceMeta.source_channel === 'api' ? getActorKey(req.auth) : 'forward',
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'message.forward',
      target: sessionId,
      detail: `${waMessageId} -> ${result.forwardedTo}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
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
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function getInboxAgents(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'session_id wajib dipilih' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const agents = db.getAssignableUsersForSession(sessionId);
    return res.json({ success: true, data: agents });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getConversationMeta(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const meta = db.getConversationMeta(sessionId, peer);
    const notes = db.listInternalNotes(sessionId, peer);
    return res.json({ success: true, data: { meta, notes } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateConversationMeta(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const patch = {};
    if ('assigned_user_id' in (req.body || {})) {
      const rawUid = req.body.assigned_user_id;
      if (rawUid === null || rawUid === '' || rawUid === 0) {
        patch.assigned_user_id = null;
      } else {
        const uid = Number(rawUid);
        if (!Number.isInteger(uid) || uid <= 0) {
          return res.status(400).json({ success: false, error: 'assigned_user_id tidak valid' });
        }
        const targetUser = db.getUserById(uid);
        if (!targetUser || !targetUser.is_active) {
          return res.status(404).json({ success: false, error: 'Operator tujuan tidak ditemukan atau nonaktif' });
        }
        if (targetUser.role !== 'admin' && !db.getUserSessionPermission(uid, sessionId)) {
          return res.status(403).json({
            success: false,
            error: 'Pengguna tujuan tidak memiliki akses ke sesi WhatsApp ini',
          });
        }
        patch.assigned_user_id = uid;
      }
    }

    if (req.body?.claim === true) {
      if (!req.auth?.userId) {
        return res.status(400).json({ success: false, error: 'Klaim percakapan memerlukan akun operator login' });
      }
      patch.assigned_user_id = Number(req.auth.userId);
    }

    if (req.body?.ticket_status !== undefined) {
      const st = String(req.body.ticket_status || '').trim().toLowerCase();
      if (!['open', 'pending', 'resolved'].includes(st)) {
        return res.status(400).json({ success: false, error: 'ticket_status harus open, pending, atau resolved' });
      }
      patch.ticket_status = st;
    }

    if (req.body?.is_archived !== undefined) {
      patch.is_archived = db.parseStrictBoolean(req.body.is_archived, false) === true;
    }
    if (req.body?.is_muted !== undefined) {
      patch.is_muted = db.parseStrictBoolean(req.body.is_muted, false) === true;
    }

    const meta = db.upsertConversationMeta(sessionId, peer, patch);
    if (meta) RealtimeBus.emitRealtime('inbox:meta_updated', meta, { scope: 'session', sessionId });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'inbox.meta_update',
      target: `${sessionId}:${meta.peer_key}`,
      detail: `status=${meta.ticket_status}, assigned=${meta.assigned_user_id ?? 'none'}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: meta });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getConversationNotes(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const notes = db.listInternalNotes(sessionId, peer);
    return res.json({ success: true, data: notes });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function addConversationNote(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    const content = String(req.body?.content || req.body?.note || '').trim();
    if (!sessionId || !peer || !content) {
      return res.status(400).json({ success: false, error: 'session_id, peer, dan isi catatan wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if (content.length > 2000) {
      return res.status(400).json({ success: false, error: 'Catatan internal maksimal 2000 karakter' });
    }
    const authorName =
      req.auth?.fullName || req.auth?.username || req.auth?.actor || 'Operator';
    const note = db.addInternalNote({
      session_id: sessionId,
      peer,
      author_user_id: req.auth?.userId || null,
      author_name: authorName,
      content,
    });
    if (note) RealtimeBus.emitRealtime('inbox:note_added', note, { scope: 'session', sessionId });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'inbox.note_add',
      target: `${sessionId}:${note.peer_key}`,
      detail: content.slice(0, 80),
      ip_address: req.ip || null,
    });
    return res.status(201).json({ success: true, data: note });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteConversationNote(req, res) {
  try {
    const noteId = Number(req.params.noteId);
    if (!Number.isInteger(noteId) || noteId <= 0) {
      return res.status(400).json({ success: false, error: 'noteId tidak valid' });
    }
    const existing = db.getInternalNoteById(noteId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Catatan internal tidak ditemukan' });
    }
    const deny = assertLogSessionAccess(req.auth, existing.session_id, { minPermission: 'agent' });
    if (deny) return res.status(deny.status).json({ success: false, error: deny.error });

    if (!isAdminOrMaster(req.auth) && req.auth?.userId) {
      const perm = db.getUserSessionPermission(req.auth.userId, existing.session_id);
      const isAuthor =
        existing.author_user_id === null ||
        existing.author_user_id === undefined ||
        Number(existing.author_user_id) === Number(req.auth.userId);
      if (perm !== 'owner' && !isAuthor) {
        return res.status(403).json({
          success: false,
          error: 'Anda hanya dapat menghapus catatan internal milik Anda sendiri',
        });
      }
    }

    const deleted = db.deleteInternalNote(noteId, existing.session_id);
    if (deleted) {
      RealtimeBus.emitRealtime(
        'inbox:note_deleted',
        {
          id: noteId,
          session_id: existing.session_id,
          peer_key: existing.peer_key,
        },
        { scope: 'session', sessionId: existing.session_id }
      );
    }
    return res.json({ success: true, data: { deleted } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function starMessage(req, res) {
  try {
    const explicitSessionId = resolveSessionId(req);
    const logId = req.body?.logId ? Number(req.body.logId) : null;
    const waMessageId = String(req.body?.waMessageId || req.body?.wa_message_id || '').trim() || null;
    const starred =
      req.body?.starred !== undefined
        ? db.parseStrictBoolean(req.body.starred, true) === true
        : true;

    let targetLog = null;
    if (logId && Number.isInteger(logId) && logId > 0) {
      targetLog = db.getMessageLogById(logId);
    } else if (waMessageId) {
      targetLog = db.getMessageLogByWaId(waMessageId, explicitSessionId || null);
    }
    if (!targetLog) {
      return res.status(404).json({ success: false, error: 'Log pesan tidak ditemukan' });
    }
    const sessionId = explicitSessionId || targetLog.session_id;
    if (String(targetLog.session_id) !== String(sessionId)) {
      return res.status(404).json({ success: false, error: 'Pesan tidak ditemukan pada sesi ini' });
    }
    const deny = assertLogSessionAccess(req.auth, sessionId, { minPermission: 'agent' });
    if (deny) return res.status(deny.status).json({ success: false, error: deny.error });

    const result = await SessionManager.starMessage(sessionId, {
      logId: targetLog.id,
      waMessageId: targetLog.wa_message_id || waMessageId,
      starred,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: starred ? 'message.star' : 'message.unstar',
      target: `${sessionId}:${targetLog.id}`,
      detail: `Peer ${targetLog.peer_key || targetLog.target_number}`,
      ip_address: req.ip || null,
    });
    const annotatedResult =
      result && typeof result === 'object' && result.log
        ? { ...result, log: mediaStore.annotateMediaAvailability(result.log) }
        : result;
    return res.json({ success: true, data: annotatedResult });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function archiveConversation(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const isArchived =
      req.body?.archived !== undefined
        ? db.parseStrictBoolean(req.body.archived, true) === true
        : true;
    const waResult = await SessionManager.setChatArchive(sessionId, peer, isArchived);
    const meta = db.upsertConversationMeta(sessionId, peer, { is_archived: isArchived });
    if (meta) RealtimeBus.emitRealtime('inbox:meta_updated', meta, { scope: 'session', sessionId });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: isArchived ? 'inbox.archive' : 'inbox.unarchive',
      target: `${sessionId}:${meta?.peer_key || peer}`,
      detail: `WA synced: ${Boolean(waResult?.waSynced)}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: { meta, waSynced: waResult.waSynced } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function muteConversation(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const isMuted =
      req.body?.muted !== undefined ? db.parseStrictBoolean(req.body.muted, true) === true : true;
    const durationSeconds = req.body?.durationSeconds ? Number(req.body.durationSeconds) : 8 * 3600;
    const waResult = await SessionManager.setChatMute(sessionId, peer, isMuted, durationSeconds);
    const meta = db.upsertConversationMeta(sessionId, peer, { is_muted: isMuted });
    if (meta) RealtimeBus.emitRealtime('inbox:meta_updated', meta, { scope: 'session', sessionId });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: isMuted ? 'inbox.mute' : 'inbox.unmute',
      target: `${sessionId}:${meta?.peer_key || peer}`,
      detail: `Durasi ${durationSeconds}s, WA synced: ${Boolean(waResult?.waSynced)}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: { meta, waSynced: waResult.waSynced } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function toggleConversationHandoff(req, res) {
  try {
    const sessionId = resolveSessionId(req);
    const peer = String(req.params.peer || '').trim();
    if (!sessionId || !peer) {
      return res.status(400).json({ success: false, error: 'session_id dan peer wajib diisi' });
    }
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const active = req.body?.active !== false && req.body?.active !== 'false';
    const defaultMins = Number(db.getGatewaySetting('human_handoff_minutes', '60')) || 60;
    const minutes = active
      ? Math.max(1, Math.min(10080, Math.floor(Number(req.body?.minutes || defaultMins) || defaultMins)))
      : 0;
    const meta = db.setConversationHumanHandoff(sessionId, peer, { active, minutes });
    const until = meta?.human_handled_until || null;
    if (meta) RealtimeBus.emitRealtime('inbox:meta_updated', meta, { scope: 'session', sessionId });
    RealtimeBus.emitRealtime(
      'inbox:handoff',
      {
        session_id: sessionId,
        peer: meta?.peer_key || peer,
        peer_key: meta?.peer_key || peer,
        active: Boolean(active),
        human_handled_until: until,
        humanHandledUntil: until,
      },
      { scope: 'session', sessionId }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: active ? 'inbox.handoff_enable' : 'inbox.handoff_clear',
      target: `${sessionId}:${meta?.peer_key || peer}`,
      detail: active ? `Pause bot ${minutes} menit hingga ${until}` : 'Mode bot diaktifkan kembali',
      ip_address: req.ip || null,
    });
    return res.json({
      success: true,
      data: {
        session_id: sessionId,
        peer: meta?.peer_key || peer,
        active,
        human_handled_until: until,
        meta,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getAnalytics(req, res) {
  try {
    let sessionId = req.query.session_id ? String(req.query.session_id).trim() : null;
    let sessionIds = null;
    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      sessionId = req.auth.sessionId;
    } else if (sessionId) {
      const deny = assertLogSessionAccess(req.auth, sessionId);
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
      sessionIds = db.getUserSessionIds(req.auth.userId);
    }
    const days = req.query.days ? Number(req.query.days) : 7;
    const data = db.getMessageAnalytics({ sessionId, sessionIds, days });
    return res.json({ success: true, data });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function exportAnalyticsCsvJson(req, res) {
  try {
    let sessionId = req.query.session_id ? String(req.query.session_id).trim() : null;
    let sessionIds = null;
    if (req.auth.type === 'apikey' && req.auth.sessionId) {
      sessionId = req.auth.sessionId;
    } else if (sessionId) {
      const deny = assertLogSessionAccess(req.auth, sessionId);
      if (deny) return res.status(deny.status).json({ success: false, error: deny.error });
    } else if (req.auth.userId && !isAdminOrMaster(req.auth)) {
      sessionIds = db.getUserSessionIds(req.auth.userId);
    }

    const days = req.query.days ? Number(req.query.days) : 7;
    const data = db.getMessageAnalytics({ sessionId, sessionIds, days });
    const format = String(req.query.format || 'csv').trim().toLowerCase();
    const fileTag = sessionId ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') : 'all';

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'analytics.export',
      target: `${fileTag}:${data.days}d`,
      detail: `Format ${format}`,
      ip_address: req.ip || null,
    });

    if (format === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="analytics-${fileTag}-${data.days}d.json"`);
      return res.json({ success: true, exportedAt: new Date().toISOString(), data });
    }

    const headers = ['bagian', 'kunci', 'nilai_1', 'nilai_2', 'nilai_3', 'nilai_4', 'catatan'];
    const stampHeader = `\uFEFF${headers.map(csvEscape).join(',')}\r\n`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="analytics-${fileTag}-${data.days}d.csv"`);

    function* analyticsRows() {
      const f = data.funnel || {};
      yield ['funnel', 'ringkasan', f.totalOutbound || 0, f.delivered || 0, f.readOrPlayed || 0, f.failed || 0, `inbound=${f.totalInbound || 0}, auto_reply=${f.autoRepliesTriggered || 0}`];
      const sla = data.operatorSla || {};
      yield ['sla', 'operator_summary', sla.avgFirstResponseSec ?? '-', sla.answeredCount || 0, sla.unansweredCount || 0, sla.overdueOpenCount || 0, 'avgFirstResponseSec,answered,unanswered,overdue15m'];
      for (const op of sla.operators || []) {
        yield ['sla_operator', op.username, op.assignedTotal, op.openCount, op.resolvedCount, op.overdueCount, `manualSent=${op.manualSentCount}`];
      }
      for (const d of data.dailyChart || []) {
        yield ['harian', d.day, d.sent, d.inbound, d.failed, d.total, 'WIB'];
      }
      for (const q of data.sessionQuotas || []) {
        yield ['kuota_sesi', q.session_id, q.sentToday, q.effectiveDailyLimit, q.sentThisHour, q.hourlyLimit, q.status];
      }
    }

    await streamCsvExport(res, {
      iterator: analyticsRows(),
      headerLine: stampHeader,
      formatBatch: (batch) => batch.map((cols) => cols.map(csvEscape).join(',')),
    });
    return undefined;
  } catch (err) {
    if (!res.headersSent) {
      return sendServerError(res, err);
    }
    return res.end();
  }
}

function classifyProbedMimeKind(rawMime = '') {
  const mime = String(rawMime || '').split(';')[0].trim().toLowerCase();
  if (!mime) return 'unknown';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime.includes('text/html') || mime.includes('application/xhtml')) return 'webpage';
  return 'document';
}

async function probeMediaUrl(req, res) {
  try {
    const rawUrl = String(req.body?.url || '').trim();
    if (!rawUrl) {
      return res.status(400).json({ success: false, error: 'Parameter url wajib diisi' });
    }
    const ssrf = await WebhookService.validateResolvedUrl(rawUrl);
    if (!ssrf.ok) {
      return res.status(400).json({ success: false, error: ssrf.reason || 'URL media tidak valid atau ditolak SSRF guard' });
    }

    let currentUrl = rawUrl;
    let currentResolved = ssrf.resolvedRecord || null;
    let finalRes = null;
    const doPinnedProbe = (target, opts, rec) =>
      typeof WebhookService._performHttpRequest === 'function'
        ? WebhookService._performHttpRequest(target, opts, rec)
        : fetch(target, opts);
    const probeBaseHeaders = {
      'User-Agent': 'wa-multi-gateway/1.0',
      Accept: '*/*',
    };
    const probeSingleUrl = async (target, rec) => {
      let errObj = null;
      let usedGet = false;
      let resp = await doPinnedProbe(
        target,
        {
          method: 'HEAD',
          headers: probeBaseHeaders,
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
          maxBytes: 128 * 1024,
          truncateOnLimit: true,
        },
        rec
      ).catch((err) => {
        errObj = err;
        return null;
      });

      if (resp && (resp.status === 405 || resp.status === 501 || resp.status === 404)) {
        errObj = null;
        usedGet = true;
        try {
          await resp?.body?.cancel?.();
        } catch {}
        resp = await doPinnedProbe(
          target,
          {
            method: 'GET',
            headers: { ...probeBaseHeaders, Range: 'bytes=0-0' },
            redirect: 'manual',
            signal: AbortSignal.timeout(5000),
            maxBytes: 128 * 1024,
            truncateOnLimit: true,
          },
          rec
        ).catch((err) => {
          errObj = err;
          return null;
        });
      }
      return { resp, errObj, usedGet };
    };

    let lastProbeError = null;
    for (let hop = 0; hop < 3; hop += 1) {
      const probed = await probeSingleUrl(currentUrl, currentResolved);
      lastProbeError = probed.errObj;
      const resp = probed.resp;

      if (!resp) {
        return res.json({
          success: true,
          data: {
            url: rawUrl,
            finalUrl: currentUrl,
            reachable: false,
            status: 0,
            contentType: '',
            contentLength: null,
            mediaKind: 'unknown',
            ...(lastProbeError?.message
              ? {
                  error: lastProbeError.message,
                  errorCode: lastProbeError.code || null,
                }
              : {}),
          },
        });
      }

      if (resp.status >= 300 && resp.status < 400) {
        try {
          await resp?.body?.cancel?.();
        } catch {}
        const locHeader = resp.headers.get('location');
        if (!locHeader) {
          finalRes = resp;
          break;
        }
        let nextUrl;
        try {
          nextUrl = new URL(locHeader, currentUrl).toString();
        } catch {
          return res.status(400).json({ success: false, error: 'Header Location redirect media tidak valid' });
        }
        const hopCheck = await WebhookService.validateResolvedUrl(nextUrl);
        if (!hopCheck.ok) {
          return res.status(400).json({ success: false, error: hopCheck.reason || 'Redirect URL ditolak SSRF guard' });
        }
        currentUrl = nextUrl;
        currentResolved = hopCheck.resolvedRecord || null;
        continue;
      }

      finalRes = resp;
      break;
    }

    let redirectedFromHttpPathLoss = false;
    let recoveredFromHttpRedirect = false;
    if (
      finalRes &&
      !finalRes.ok &&
      (finalRes.status === 404 || finalRes.status === 400 || finalRes.status === 405) &&
      currentUrl !== rawUrl &&
      typeof WebhookService._buildHttpsPathRecoveryUrl === 'function'
    ) {
      const recoveryUrl = WebhookService._buildHttpsPathRecoveryUrl(rawUrl, currentUrl, currentResolved);
      if (recoveryUrl) {
        redirectedFromHttpPathLoss = true;
        const recovCheck = await WebhookService.validateResolvedUrl(recoveryUrl);
        if (recovCheck.ok) {
          const recovProbe = await probeSingleUrl(recoveryUrl, recovCheck.resolvedRecord || null);
          if (recovProbe.resp) {
            try {
              await finalRes?.body?.cancel?.();
            } catch {}
            finalRes = recovProbe.resp;
            currentUrl = recoveryUrl;
            if (finalRes.ok || finalRes.status === 206) {
              recoveredFromHttpRedirect = true;
            }
          } else if (recovProbe.errObj?.message) {
            return res.json({
              success: true,
              data: {
                url: rawUrl,
                finalUrl: recoveryUrl,
                reachable: false,
                status: 0,
                contentType: '',
                contentLength: null,
                mediaKind: 'unknown',
                redirectedFromHttpPathLoss: true,
                error: recovProbe.errObj.message,
                errorCode: recovProbe.errObj.code || null,
              },
            });
          }
        }
      }
    }

    let probeErrorMessage = lastProbeError?.message || null;
    if (finalRes && !finalRes.ok && finalRes.status !== 206) {
      const detail =
        typeof WebhookService._extractMediaHttpErrorDetail === 'function'
          ? await WebhookService._extractMediaHttpErrorDetail(finalRes)
          : '';
      const baseMsg = `HTTP ${finalRes.status}${detail ? `: ${detail}` : ''}`;
      probeErrorMessage = redirectedFromHttpPathLoss
        ? `${baseMsg} (redirect HTTP->HTTPS di host asal memotong path URL; dicoba langsung ke ${currentUrl})`
        : baseMsg;
    }
    try {
      await finalRes?.body?.cancel?.();
    } catch {}

    const ctype = String(finalRes?.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    const clenRaw = finalRes?.headers?.get?.('content-length');
    const contentLength = clenRaw !== null && clenRaw !== undefined && Number.isFinite(Number(clenRaw)) ? Number(clenRaw) : null;
    return res.json({
      success: true,
      data: {
        url: rawUrl,
        finalUrl: currentUrl,
        reachable: Boolean(finalRes?.ok || finalRes?.status === 206),
        status: finalRes?.status || 0,
        contentType: ctype,
        contentLength,
        mediaKind: classifyProbedMimeKind(ctype),
        ...(redirectedFromHttpPathLoss ? { redirectedFromHttpPathLoss: true } : {}),
        ...(recoveredFromHttpRedirect ? { recoveredFromHttpRedirect: true } : {}),
        ...(probeErrorMessage ? { error: probeErrorMessage } : {}),
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  sendMessage,
  sendBulkMessages,
  probeMediaUrl,
  getMessageLogs,
  getGroupedMessageLogs,
  getGroupedPeerThread,
  exportMessageLogsCsv,
  getApiSendLogs,
  getApiSendLogDetail,
  exportApiSendLogsCsv,
  retryMessage,
  retryBulkMessages,
  retryFilteredMessages,
  pauseQueue,
  resumeQueue,
  drainQueue,
  getQueueStats,
  getSessionQueueJobs,
  cancelQueuedLog,
  deleteMessageLog,
  deleteBulkMessageLogs,
  deletePeerHistory,
  deleteFilteredHistory,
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
  getInboxAgents,
  getConversationMeta,
  updateConversationMeta,
  getConversationNotes,
  addConversationNote,
  deleteConversationNote,
  starMessage,
  archiveConversation,
  muteConversation,
  toggleConversationHandoff,
  getAnalytics,
  exportAnalyticsCsvJson,
};
