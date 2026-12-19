const crypto = require('crypto');
const db = require('../config/db');
const SessionManager = require('../services/SessionManager');
const QueueService = require('../services/QueueService');
const WebhookService = require('../services/WebhookService');
const RealtimeBus = require('../services/RealtimeBus');
const mediaStore = require('../utils/mediaStore');

function isApiOnlyRole() {
  return String(process.env.GATEWAY_ROLE || 'all').trim().toLowerCase() === 'api';
}
const { isAdminOrMaster, redactSessionForAuth, timingSafeEqualStr } = require('../middlewares/authMiddleware');
const { syncUserSocketRooms } = require('./userController');
const { sendServerError, sanitizeClientErrorMessage } = require('../utils/errorSanitizer');
const {
  normalizeDriverType,
  validateDriverConfig,
  redactDriverConfig,
} = require('../services/drivers/WaTransportAdapter');

function generateSessionApiKey() {
  return `wa_sk_${crypto.randomBytes(24).toString('hex')}`;
}

function isMasterKeyCollision(candidateKey) {
  const masterKey = process.env.MASTER_API_KEY;
  return Boolean(masterKey && candidateKey && timingSafeEqualStr(String(candidateKey), String(masterKey)));
}

async function listSessions(req, res) {
  try {
    const category = req.query.category ? String(req.query.category).trim() : '';
    const status = req.query.status ? String(req.query.status).trim() : '';
    const q = req.query.search ? String(req.query.search).trim() : '';

    const isAdmin = isAdminOrMaster(req.auth);
    const isUserScoped = Boolean(req.auth.userId && !req.auth.sessionId && !isAdmin);
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const reqPage = hasPagination ? req.query.page || 1 : 1;
    const reqLimit = hasPagination ? req.query.limit || 25 : 1000;
    const maxLimit = hasPagination ? 200 : 1000;

    let queryResult;
    if (isAdmin) {
      queryResult = db.querySessions({
        isAdmin: true,
        category,
        status,
        q,
        page: reqPage,
        limit: reqLimit,
        maxLimit,
      });
    } else if (isUserScoped) {
      queryResult = db.querySessions({
        isAdmin: false,
        userId: req.auth.userId,
        category,
        status,
        q,
        page: reqPage,
        limit: reqLimit,
        maxLimit,
      });
    } else if (req.auth.sessionId) {
      queryResult = db.querySessions({
        isAdmin: false,
        session_ids: [req.auth.sessionId],
        category,
        status,
        q,
        page: reqPage,
        limit: reqLimit,
        maxLimit,
      });
    } else {
      queryResult = { rows: [], total: 0, page: 1, limit: 25, totalPages: 1 };
    }

    const total = queryResult.total;
    const safeLimit = hasPagination ? queryResult.limit : Math.max(total, 1);
    const totalPages = hasPagination ? queryResult.totalPages : 1;
    const safePage = hasPagination ? queryResult.page : 1;
    const pagedRows = queryResult.rows;

    const queueStats = await QueueService.getStats(
      req.auth.role === 'session' ? req.auth.sessionId : null
    );

    const includeQr = String(req.query.includeQr || '') === 'true';
    const pagedSessionIds = pagedRows.map((r) => r.session_id);
    const usersBySession = isAdmin
      ? db.getSessionUsersMap(pagedSessionIds)
      : null;
    const todayCountsMap = db.getTodayOutboundCountsMap(pagedSessionIds);

    const sessions = pagedRows.map((row) => {
      const view = SessionManager.getSessionView(row, queueStats.queues);
      view.hasQr = Boolean(view.qrDataUrl);
      view.today_messages_sent = todayCountsMap.get(row.session_id) || 0;
      if (!includeQr) {
        view.qrDataUrl = null;
      }
      if (isAdmin) {
        view.assignedUsers = usersBySession.get(row.session_id) || [];
        view.my_permission = 'admin';
      } else if (isUserScoped) {
        view.my_permission = row.my_permission || 'operator';
      }
      return redactSessionForAuth(view, req.auth);
    });

    let summary;
    if (isAdmin) {
      summary = db.getGatewaySummaryStats();
    } else if (isUserScoped) {
      summary = db.getGatewaySummaryStats(db.getUserSessionIds(req.auth.userId));
    } else if (req.auth.sessionId) {
      summary = db.getGatewaySummaryStats([req.auth.sessionId]);
    } else {
      summary = {
        totalSessions: 0,
        connectedSessions: 0,
        totalMessagesSent: 0,
      };
    }

    const quota =
      req.auth.userId
        ? {
            canCreateSessions: isAdmin ? true : req.auth.canCreateSessions,
            maxSessions: isAdmin ? 0 : req.auth.maxSessions,
            ownedCount: db.countOwnedSessions(req.auth.userId),
          }
        : null;

    return res.json({
      success: true,
      queueMode: queueStats.mode,
      summary,
      quota,
      data: sessions,
      pagination: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createSession(req, res) {
  try {
    if (req.auth.type === 'apikey' && req.auth.role === 'session') {
      return res.status(403).json({
        success: false,
        error: 'Session API key tidak diizinkan membuat akun baru',
      });
    }

    if (req.auth.userId && req.auth.role === 'user') {
      if (!req.auth.canCreateSessions) {
        return res.status(403).json({
          success: false,
          error: 'Akun Anda hanya diizinkan memakai sesi yang ditugaskan oleh admin',
        });
      }
      if (req.auth.maxSessions > 0) {
        const owned = db.countOwnedSessions(req.auth.userId);
        if (owned >= req.auth.maxSessions) {
          return res.status(403).json({
            success: false,
            error: `Batas maksimal ${req.auth.maxSessions} sesi pribadi telah tercapai`,
          });
        }
      }
    }

    const {
      session_id,
      account_name,
      category = 'general',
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
      api_key,
      autoStart = true,
      assigned_user_ids,
    } = req.body || {};

    const autoStartEnabled = db.parseStrictBoolean(autoStart, true) === true;
    const cleanId = String(session_id || '').trim();
    const cleanName = String(account_name || '').trim();
    const cleanCategory = String(category || 'general').trim() || 'general';
    const cleanWebhook = webhook_url ? String(webhook_url).trim() : null;

    if (!SessionManager.isValidSessionId(cleanId)) {
      return res.status(400).json({
        success: false,
        error: 'session_id wajib 2-64 karakter (huruf, angka, _ atau -)',
      });
    }

    if (!cleanName) {
      return res.status(400).json({
        success: false,
        error: 'account_name wajib diisi',
      });
    }

    if (cleanWebhook) {
      const urlCheck = await WebhookService.validateResolvedUrl(cleanWebhook);
      if (!urlCheck.ok) {
        return res.status(400).json({
          success: false,
          error: `webhook_url tidak valid: ${urlCheck.reason}`,
        });
      }
    }

    if (db.getSessionById(cleanId)) {
      return res.status(409).json({
        success: false,
        error: `Session "${cleanId}" sudah terdaftar`,
      });
    }

    const parsedDailyLimit = Number(daily_limit ?? 0);
    if (!Number.isFinite(parsedDailyLimit) || parsedDailyLimit < 0) {
      return res.status(400).json({
        success: false,
        error: 'daily_limit harus berupa angka >= 0',
      });
    }

    const cleanDriverType = normalizeDriverType(driver_type);
    if (!cleanDriverType) {
      return res.status(400).json({
        success: false,
        error: 'driver_type harus wwebjs atau cloud_api',
      });
    }
    const driverCfgCheck = validateDriverConfig(cleanDriverType, driver_config || {});
    if (!driverCfgCheck.ok) {
      return res.status(400).json({
        success: false,
        error: driverCfgCheck.error,
      });
    }
    const parsedIdleHibernate = Number(idle_hibernate_minutes ?? 0);
    if (!Number.isFinite(parsedIdleHibernate) || parsedIdleHibernate < 0 || parsedIdleHibernate > 10080) {
      return res.status(400).json({
        success: false,
        error: 'idle_hibernate_minutes harus berupa angka 0 hingga 10080 menit',
      });
    }

    const finalApiKey = api_key ? String(api_key).trim() : generateSessionApiKey();
    if (finalApiKey.length < 8) {
      return res.status(400).json({
        success: false,
        error: 'api_key minimal 8 karakter',
      });
    }
    if (isMasterKeyCollision(finalApiKey)) {
      return res.status(409).json({
        success: false,
        error: 'api_key tidak boleh sama dengan MASTER_API_KEY',
      });
    }

    if (db.getSessionByApiKey(finalApiKey)) {
      return res.status(409).json({
        success: false,
        error: 'api_key sudah digunakan oleh sesi lain',
      });
    }

    let parsedMinDelay = null;
    if (queue_min_delay_ms !== null && queue_min_delay_ms !== undefined && queue_min_delay_ms !== '') {
      const numMin = Number(queue_min_delay_ms);
      if (!Number.isFinite(numMin) || numMin < 500) {
        return res.status(400).json({ success: false, error: 'queue_min_delay_ms minimal 500 ms' });
      }
      parsedMinDelay = Math.floor(numMin);
    }
    if (queue_max_delay_ms !== null && queue_max_delay_ms !== undefined && queue_max_delay_ms !== '') {
      const numMax = Number(queue_max_delay_ms);
      const minBound = parsedMinDelay !== null ? parsedMinDelay : 500;
      if (!Number.isFinite(numMax) || numMax < minBound) {
        return res.status(400).json({
          success: false,
          error:
            parsedMinDelay !== null
              ? 'queue_max_delay_ms harus lebih besar atau sama dengan queue_min_delay_ms'
              : 'queue_max_delay_ms minimal 500 ms',
        });
      }
    }

    const assignUserIds = [];
    if (isAdminOrMaster(req.auth) && Array.isArray(assigned_user_ids)) {
      for (const rawUid of assigned_user_ids) {
        const uid = Number(rawUid);
        if (db.getUserById(uid)) assignUserIds.push(uid);
      }
    }

    let created;
    try {
      const createAtomic = db.getDb().transaction(() => {
        if (req.auth.type === 'user' && req.auth.role === 'user' && req.auth.maxSessions > 0) {
          const owned = db.countOwnedSessions(req.auth.userId);
          if (owned >= req.auth.maxSessions) {
            const quotaErr = new Error(`Batas maksimal ${req.auth.maxSessions} sesi pribadi telah tercapai`);
            quotaErr.statusCode = 403;
            throw quotaErr;
          }
        }
        const parsedHourlyLimit = Number(hourly_limit || 0);
        if (!Number.isFinite(parsedHourlyLimit) || parsedHourlyLimit < 0) {
          const limErr = new Error('hourly_limit harus berupa angka >= 0');
          limErr.statusCode = 400;
          throw limErr;
        }
        const row = db.createSession({
          session_id: cleanId,
          account_name: cleanName,
          category: cleanCategory,
          webhook_url: cleanWebhook,
          webhook_secret,
          webhook_events,
          daily_limit: Math.floor(parsedDailyLimit),
          hourly_limit: Math.floor(parsedHourlyLimit),
          queue_min_delay_ms,
          queue_max_delay_ms,
          quiet_hours_respect_override,
          auto_reject_calls: db.parseStrictBoolean(auto_reject_calls, false) === true,
          call_reject_message: call_reject_message ? String(call_reject_message).trim() : null,
          warmup_enabled: db.parseStrictBoolean(warmup_enabled, false) === true,
          warmup_start_date: warmup_start_date || null,
          warmup_initial_limit,
          warmup_daily_increment,
          warmup_max_limit,
          driver_type: cleanDriverType,
          driver_config: driverCfgCheck.config,
          idle_hibernate_minutes: Math.floor(parsedIdleHibernate),
          api_key: finalApiKey,
          status: autoStartEnabled ? 'connecting' : 'disconnected',
          created_by_user_id: req.auth.userId || null,
        });
        if (req.auth.userId && !req.auth.sessionId) {
          db.assignUserToSession({
            user_id: req.auth.userId,
            session_id: cleanId,
            permission: 'owner',
          });
        }
        for (const uid of assignUserIds) {
          db.assignUserToSession({ user_id: uid, session_id: cleanId, permission: 'operator' });
        }
        return row;
      });
      created = createAtomic();
    } catch (txErr) {
      if (txErr.statusCode) {
        return res.status(txErr.statusCode).json({ success: false, error: txErr.message });
      }
      if (String(txErr.message || '').includes('UNIQUE constraint')) {
        return res.status(409).json({ success: false, error: `Session "${cleanId}" sudah terdaftar` });
      }
      throw txErr;
    }

    if (req.auth.userId && !req.auth.sessionId) {
      syncUserSocketRooms(req.auth.userId);
    }
    for (const uid of assignUserIds) {
      syncUserSocketRooms(uid);
    }

    if (autoStartEnabled) {
      if (isApiOnlyRole()) {
        const pubCmd = req.app?.get?.('publishWorkerCommand');
        if (typeof pubCmd === 'function') {
          pubCmd('session:start_request', { sessionId: cleanId });
        }
      } else {
        try {
          await SessionManager.startSession(cleanId);
        } catch (startErr) {
          db.deleteSessionById(cleanId);
          if (req.auth.userId && !req.auth.sessionId) syncUserSocketRooms(req.auth.userId);
          for (const uid of assignUserIds) syncUserSocketRooms(uid);
          const statusCode = /batas maksimum/i.test(startErr.message || '') ? 409 : 500;
          return res.status(statusCode).json({ success: false, error: startErr.message });
        }
      }
    }

    const queueStats = await QueueService.getStats(cleanId);
    const rawSocketView = SessionManager.getSessionView(db.getSessionById(cleanId) || created, queueStats.queues);
    let view = { ...rawSocketView };
    if (isAdminOrMaster(req.auth)) {
      view.assignedUsers = db.getSessionUsers(cleanId);
      view.my_permission = 'admin';
    } else if (req.auth.type === 'user') {
      view.my_permission = 'owner';
    }
    view = redactSessionForAuth(view, req.auth);

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.create',
      target: cleanId,
      detail: cleanName,
      ip_address: req.ip || null,
    });

    RealtimeBus.emitRealtime('session:created', RealtimeBus.buildSafeSessionPayload(rawSocketView), {
      scope: 'session',
      sessionId: cleanId,
    });

    return res.status(201).json({
      success: true,
      data: view,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getSession(req, res) {
  try {
    const { sessionId } = req.params;
    const row = db.getSessionById(sessionId);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const queueStats = await QueueService.getStats(sessionId);
    const recentLogs = db.getRecentMessageLogs({ session_id: sessionId, limit: 25 });

    const rawView = SessionManager.getSessionView(row, queueStats.queues);
    if (isAdminOrMaster(req.auth)) rawView.my_permission = 'admin';
    else if (req.auth.type === 'user') rawView.my_permission = db.getUserSessionPermission(req.auth.userId, sessionId);
    return res.json({
      success: true,
      data: {
        ...redactSessionForAuth(rawView, req.auth),
        recentLogs,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateSession(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const {
      account_name,
      category,
      webhook_url,
      webhook_secret,
      clear_webhook_secret,
      webhook_events,
      regenerateApiKey,
      daily_limit,
      hourly_limit,
      queue_min_delay_ms,
      queue_max_delay_ms,
      quiet_hours_respect_override,
      auto_reject_calls,
      call_reject_message,
      warmup_enabled,
      warmup_start_date,
      warmup_initial_limit,
      warmup_daily_increment,
      warmup_max_limit,
      driver_type,
      driver_config,
      idle_hibernate_minutes,
    } = req.body || {};
    if (webhook_url !== undefined && webhook_url !== null && String(webhook_url).trim() !== '') {
      const urlCheck = await WebhookService.validateResolvedUrl(String(webhook_url).trim());
      if (!urlCheck.ok) {
        return res.status(400).json({
          success: false,
          error: `webhook_url tidak valid: ${urlCheck.reason}`,
        });
      }
    }

    const patch = {};
    if (account_name !== undefined) {
      const trimmed = String(account_name).trim();
      if (!trimmed) {
        return res.status(400).json({ success: false, error: 'account_name tidak boleh kosong' });
      }
      patch.account_name = trimmed;
    }
    if (category !== undefined) {
      patch.category = String(category).trim() || 'general';
    }
    if (webhook_url !== undefined) {
      patch.webhook_url = webhook_url ? String(webhook_url).trim() : null;
    }
    if (clear_webhook_secret === true || clear_webhook_secret === 'true') {
      patch.webhook_secret = null;
    } else if (webhook_secret !== undefined) {
      patch.webhook_secret = webhook_secret ? String(webhook_secret).trim() : null;
    }
    if (webhook_events !== undefined) {
      patch.webhook_events = webhook_events;
    }
    if (daily_limit !== undefined) {
      const lim = Number(daily_limit);
      if (!Number.isFinite(lim) || lim < 0) {
        return res.status(400).json({ success: false, error: 'daily_limit minimal 0' });
      }
      patch.daily_limit = Math.floor(lim);
    }
    if (hourly_limit !== undefined) {
      const hLim = Number(hourly_limit);
      if (!Number.isFinite(hLim) || hLim < 0) {
        return res.status(400).json({ success: false, error: 'hourly_limit minimal 0' });
      }
      patch.hourly_limit = Math.floor(hLim);
    }
    if (queue_min_delay_ms !== undefined) {
      if (queue_min_delay_ms === null || queue_min_delay_ms === '') {
        patch.queue_min_delay_ms = null;
      } else {
        const minD = Number(queue_min_delay_ms);
        if (!Number.isFinite(minD) || minD < 500) {
          return res.status(400).json({ success: false, error: 'queue_min_delay_ms minimal 500 ms' });
        }
        patch.queue_min_delay_ms = Math.floor(minD);
      }
    }
    if (queue_max_delay_ms !== undefined) {
      if (queue_max_delay_ms === null || queue_max_delay_ms === '') {
        patch.queue_max_delay_ms = null;
      } else {
        const maxD = Number(queue_max_delay_ms);
        const effMin = patch.queue_min_delay_ms ?? existing.queue_min_delay_ms ?? 500;
        if (!Number.isFinite(maxD) || maxD < effMin) {
          return res.status(400).json({
            success: false,
            error: `queue_max_delay_ms harus lebih besar atau sama dengan ${effMin} ms`,
          });
        }
        patch.queue_max_delay_ms = Math.floor(maxD);
      }
    } else if (
      patch.queue_min_delay_ms !== undefined &&
      patch.queue_min_delay_ms !== null &&
      existing.queue_max_delay_ms !== null &&
      existing.queue_max_delay_ms !== undefined &&
      patch.queue_min_delay_ms > Number(existing.queue_max_delay_ms)
    ) {
      return res.status(400).json({
        success: false,
        error: `queue_min_delay_ms tidak boleh melebihi queue_max_delay_ms (${existing.queue_max_delay_ms} ms)`,
      });
    }
    if (quiet_hours_respect_override !== undefined) {
      patch.quiet_hours_respect_override = quiet_hours_respect_override;
    }
    if (auto_reject_calls !== undefined) {
      patch.auto_reject_calls = db.parseStrictBoolean(auto_reject_calls, false) === true;
    }
    if (call_reject_message !== undefined) {
      patch.call_reject_message = call_reject_message ? String(call_reject_message).trim() : null;
    }
    if (warmup_enabled !== undefined) {
      patch.warmup_enabled = db.parseStrictBoolean(warmup_enabled, false) === true;
    }
    if (warmup_start_date !== undefined) {
      patch.warmup_start_date = warmup_start_date ? String(warmup_start_date).trim().slice(0, 10) : null;
    }
    if (warmup_initial_limit !== undefined) {
      patch.warmup_initial_limit = Math.max(1, Math.floor(Number(warmup_initial_limit) || 20));
    }
    if (warmup_daily_increment !== undefined) {
      patch.warmup_daily_increment = Math.max(0, Math.floor(Number(warmup_daily_increment) || 0));
    }
    if (warmup_max_limit !== undefined) {
      patch.warmup_max_limit = Math.max(0, Math.floor(Number(warmup_max_limit) || 0));
    }
    const targetDriverType =
      driver_type !== undefined ? normalizeDriverType(driver_type, { defaultType: '' }) : existing.driver_type || 'wwebjs';
    if (driver_type !== undefined && !targetDriverType) {
      return res.status(400).json({ success: false, error: 'driver_type harus wwebjs atau cloud_api' });
    }
    if (driver_type !== undefined) {
      patch.driver_type = targetDriverType;
    }
    if (driver_config !== undefined || (driver_type !== undefined && targetDriverType !== existing.driver_type)) {
      const cfgRes = validateDriverConfig(targetDriverType, driver_config, {
        existingConfig: existing.driver_config || {},
      });
      if (!cfgRes.ok) {
        return res.status(400).json({ success: false, error: cfgRes.error });
      }
      patch.driver_config = cfgRes.config;
    }
    if (idle_hibernate_minutes !== undefined) {
      const parsedIdle = Number(idle_hibernate_minutes);
      if (!Number.isFinite(parsedIdle) || parsedIdle < 0 || parsedIdle > 10080) {
        return res.status(400).json({
          success: false,
          error: 'idle_hibernate_minutes harus berupa angka 0 hingga 10080 menit',
        });
      }
      patch.idle_hibernate_minutes = Math.floor(parsedIdle);
    }
    if (regenerateApiKey === true) {
      patch.api_key = generateSessionApiKey();
    }

    const updated = db.updateSessionMeta(sessionId, patch);
    if (regenerateApiKey === true) {
      const disconnectSessionKeySockets = req.app?.get?.('disconnectSessionKeySockets');
      if (typeof disconnectSessionKeySockets === 'function') {
        disconnectSessionKeySockets(sessionId);
      }
    }
    const queueStats = await QueueService.getStats(sessionId);
    const baseView = SessionManager.getSessionView(updated, queueStats.queues);
    const rawView = { ...baseView };
    if (isAdminOrMaster(req.auth)) rawView.my_permission = 'admin';
    else if (req.auth.type === 'user') rawView.my_permission = db.getUserSessionPermission(req.auth.userId, sessionId);
    const view = redactSessionForAuth(rawView, req.auth);

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: regenerateApiKey === true ? 'session.rotate_api_key' : 'session.update',
      target: sessionId,
      detail: Object.keys(patch).join(', '),
      ip_address: req.ip || null,
    });

    RealtimeBus.emitRealtime('session:updated', RealtimeBus.buildSafeSessionPayload(baseView), {
      scope: 'session',
      sessionId,
    });
    if (regenerateApiKey === true) {
      RealtimeBus.emitRealtime(
        'apikeys:changed',
        { action: 'session_rotated', session_id: sessionId },
        { scope: 'session', sessionId }
      );
    }

    return res.json({ success: true, data: view });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function startSession(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const isApiOnlyRole = String(process.env.GATEWAY_ROLE || 'all').trim().toLowerCase() === 'api';
    if (isApiOnlyRole) {
      const pubCmd = req.app?.get?.('publishWorkerCommand');
      if (typeof pubCmd === 'function') {
        pubCmd('session:start_request', { sessionId });
      }
      db.createAuditLog({
        actor: req.auth.actor || 'system',
        action: 'session.start_requested',
        target: sessionId,
        detail: 'Diteruskan dari node API ke proses worker',
        ip_address: req.ip || null,
      });
      const queueStats = await QueueService.getStats(sessionId);
      const view = SessionManager.getSessionView(db.getSessionById(sessionId), queueStats.queues);
      if (req.sessionPermission) view.my_permission = req.sessionPermission;
      return res.json({
        success: true,
        data: redactSessionForAuth(view, req.auth),
      });
    }

    await SessionManager.startSession(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.start',
      target: sessionId,
      ip_address: req.ip || null,
    });
    const queueStats = await QueueService.getStats(sessionId);
    const view = SessionManager.getSessionView(db.getSessionById(sessionId), queueStats.queues);
    if (req.sessionPermission) view.my_permission = req.sessionPermission;
    return res.json({
      success: true,
      data: redactSessionForAuth(view, req.auth),
    });
  } catch (err) {
    if (/batas maksimum/i.test(err?.message || '')) {
      return res.status(409).json({ success: false, error: err.message });
    }
    return sendServerError(res, err);
  }
}

async function stopSession(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    if (isApiOnlyRole()) {
      const pubCmd = req.app?.get?.('publishWorkerCommand');
      if (typeof pubCmd === 'function') {
        pubCmd('session:stop_request', { sessionId });
      }
      const updated = db.updateSessionStatus(sessionId, 'stopped');
      SessionManager._setState(sessionId, {
        status: 'stopped',
        qrDataUrl: null,
        qrExpiresAt: null,
        manualStop: true,
        lastError: null,
      });
      const queueStats = await QueueService.getStats(sessionId);
      db.createAuditLog({
        actor: req.auth.actor || 'system',
        action: 'session.stop_requested',
        target: sessionId,
        detail: 'Diteruskan dari node API ke proses worker',
        ip_address: req.ip || null,
      });
      RealtimeBus.emitRealtime(
        'session:status',
        {
          session_id: sessionId,
          status: 'stopped',
          phone_number: updated?.phone_number || existing.phone_number || null,
          account_name: updated?.account_name || existing.account_name || null,
          category: updated?.category || existing.category || null,
          messages_sent: updated?.messages_sent || existing.messages_sent || 0,
          last_active: updated?.last_active || existing.last_active || null,
          loadingPercent: 0,
          lastError: null,
          hasQr: false,
        },
        { scope: 'session', sessionId }
      );
      const view = SessionManager.getSessionView(updated || existing, queueStats.queues);
      if (req.sessionPermission) view.my_permission = req.sessionPermission;
      return res.json({
        success: true,
        data: redactSessionForAuth(view, req.auth),
      });
    }

    const updated = await SessionManager.stopSession(sessionId);
    const queueStats = await QueueService.getStats(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.stop',
      target: sessionId,
      ip_address: req.ip || null,
    });
    const view = SessionManager.getSessionView(updated, queueStats.queues);
    if (req.sessionPermission) view.my_permission = req.sessionPermission;
    return res.json({
      success: true,
      data: redactSessionForAuth(view, req.auth),
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function logoutSession(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    let updated;
    if (isApiOnlyRole()) {
      const pubCmd = req.app?.get?.('publishWorkerCommand');
      if (typeof pubCmd === 'function') {
        pubCmd('session:logout_request', { sessionId });
      }
      SessionManager._setState(sessionId, {
        status: 'logged_out',
        qrDataUrl: null,
        qrExpiresAt: null,
        manualStop: true,
        lastError: null,
      });
      updated = db.updateSessionStatus(sessionId, 'logged_out', { phone_number: null });
      RealtimeBus.emitRealtime(
        'session:status',
        {
          session_id: sessionId,
          status: 'logged_out',
          phone_number: null,
          account_name: updated?.account_name || existing.account_name || null,
          category: updated?.category || existing.category || null,
          messages_sent: updated?.messages_sent || existing.messages_sent || 0,
          last_active: updated?.last_active || existing.last_active || null,
          loadingPercent: 0,
          lastError: null,
          hasQr: false,
        },
        { scope: 'session', sessionId }
      );
    } else {
      updated = await SessionManager.logoutSession(sessionId);
    }

    const queueStats = await QueueService.getStats(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: isApiOnlyRole() ? 'session.logout_requested' : 'session.logout',
      target: sessionId,
      ...(isApiOnlyRole() ? { detail: 'Diteruskan dari node API ke proses worker' } : {}),
      ip_address: req.ip || null,
    });
    const baseView = SessionManager.getSessionView(updated || existing, queueStats.queues);
    RealtimeBus.emitRealtime('session:updated', RealtimeBus.buildSafeSessionPayload(baseView), {
      scope: 'session',
      sessionId,
    });
    const view = { ...baseView };
    if (req.sessionPermission) view.my_permission = req.sessionPermission;
    return res.json({
      success: true,
      data: redactSessionForAuth(view, req.auth),
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteSession(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    if (isApiOnlyRole()) {
      const pubCmd = req.app?.get?.('publishWorkerCommand');
      if (typeof pubCmd === 'function') {
        pubCmd('session:delete_request', { sessionId });
      }
      await QueueService.removeSessionQueue(sessionId, { obliterate: true }).catch(() => {});
      const sessionMediaRefs =
        typeof db.getSessionLocalMediaRefs === 'function' ? db.getSessionLocalMediaRefs(sessionId) : [];
      const deleted = db.deleteSessionById(sessionId);
      if (deleted && sessionMediaRefs.length > 0) {
        const orphanRefs = sessionMediaRefs.filter(
          (ref) => typeof db.isLocalMediaRefReferencedAnywhere !== 'function' || !db.isLocalMediaRefReferencedAnywhere(ref)
        );
        if (orphanRefs.length > 0) {
          mediaStore.deleteLocalMediaFiles(orphanRefs, null, { allowSubdirs: ['outbound', 'inbound'] });
        }
      }
      SessionManager.states?.delete?.(sessionId);
      RealtimeBus.emitRealtime('session:deleted', { session_id: sessionId }, { scope: 'session', sessionId });
    } else {
      await SessionManager.deleteSession(sessionId);
    }

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: isApiOnlyRole() ? 'session.delete_requested' : 'session.delete',
      target: sessionId,
      detail: existing.account_name,
      ip_address: req.ip || null,
    });
    return res.json({
      success: true,
      message: `Session "${sessionId}" berhasil dihapus`,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getSessionQr(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const runtimeBefore = SessionManager.getState(sessionId);
    const effectiveBefore = runtimeBefore?.status || existing.status;
    const isApiOnlyRole = String(process.env.GATEWAY_ROLE || 'all').trim().toLowerCase() === 'api';
    const hasActiveRuntime =
      Boolean(SessionManager.clients?.has?.(sessionId)) ||
      Boolean(SessionManager.initLocks?.has?.(sessionId)) ||
      Boolean(SessionManager.launchingClients?.has?.(sessionId));
    const inactiveStatuses = [
      'disconnected',
      'stopped',
      'qr_timeout',
      'logged_out',
      'error',
      'auth_failed',
      'hibernated',
    ];
    const isStaleTransitional =
      !isApiOnlyRole &&
      ['connecting', 'qr_ready', 'authenticated'].includes(effectiveBefore) &&
      !hasActiveRuntime;

    if (
      String(req.query.autoStart || '') === 'true' &&
      (existing.driver_type || 'wwebjs') !== 'cloud_api' &&
      (inactiveStatuses.includes(existing.status) ||
        inactiveStatuses.includes(effectiveBefore) ||
        isStaleTransitional)
    ) {
      if (isApiOnlyRole) {
        const pubCmd = req.app?.get?.('publishWorkerCommand');
        if (typeof pubCmd === 'function') {
          pubCmd('session:start_request', { sessionId });
        }
      } else {
        await SessionManager.startSession(sessionId);
      }
    }

    const state = SessionManager.getState(sessionId);
    const currentStatus = state.status || existing.status;
    const isQrReady = currentStatus === 'qr_ready' && Boolean(state.qrDataUrl);
    return res.json({
      success: true,
      data: {
        session_id: sessionId,
        status: currentStatus,
        qrDataUrl: isQrReady ? state.qrDataUrl : null,
        qrAttempt: isQrReady ? Number(state.qrRetries || 0) : 0,
        qrMaxAttempts: Number(state.qrMaxAttempts || process.env.MAX_QR_RETRIES || 8),
        qrExpiresAt: isQrReady ? state.qrExpiresAt || null : null,
        qrIntervalSeconds: 20,
        loadingPercent: state.loadingPercent || 0,
        lastError: state.lastError || null,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getSessionAccess(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    return res.json({
      success: true,
      data: db.getSessionUsers(sessionId),
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function upsertSessionAccess(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const userId = Number(req.body?.user_id);
    const permission = db.normalizeSessionPermission
      ? db.normalizeSessionPermission(req.body?.permission, 'operator')
      : req.body?.permission === 'owner'
        ? 'owner'
        : 'operator';
    const user = db.getUserById(userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Pengguna tidak ditemukan' });
    }

    db.assignUserToSession({ user_id: userId, session_id: sessionId, permission });
    syncUserSocketRooms(userId);
    const freshRow = db.getSessionById(sessionId);
    if (freshRow) {
      const qStats = await QueueService.getStats(sessionId).catch(() => ({ queues: {} }));
      const safeSess = RealtimeBus.buildSafeSessionPayload(SessionManager.getSessionView(freshRow, qStats.queues));
      RealtimeBus.emitRealtime('session:created', safeSess, { scope: 'user', userId });
    }
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'session_access_updated', session_id: sessionId, user_id: userId },
      { scope: 'master' }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.access_grant',
      target: sessionId,
      detail: `user=${user.username}, permission=${permission}`,
      ip_address: req.ip || null,
    });

    return res.json({
      success: true,
      data: db.getSessionUsers(sessionId),
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function removeSessionAccess(req, res) {
  try {
    const { sessionId, userId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const uid = Number(userId);
    const targetUser = db.getUserById(uid);
    db.removeUserFromSession(uid, sessionId);
    syncUserSocketRooms(uid);
    RealtimeBus.emitRealtime(
      'users:changed',
      { action: 'session_access_updated', session_id: sessionId, user_id: uid },
      { scope: 'master' }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.access_revoke',
      target: sessionId,
      detail: `user=${targetUser?.username || uid}`,
      ip_address: req.ip || null,
    });

    return res.json({
      success: true,
      data: db.getSessionUsers(sessionId),
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getSessionGroups(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const forceSync = req.query?.sync === 'true' || req.query?.refresh === 'true';
    const runtimeStatus = SessionManager.getState(sessionId).status || existing.status;

    if (forceSync || !existing.groups_synced_at) {
      if (runtimeStatus === 'connected') {
        await SessionManager.syncSessionGroups(sessionId);
      } else if (forceSync) {
        return res.status(409).json({
          success: false,
          error: `Session "${sessionId}" belum terhubung`,
        });
      }
    }

    const updatedSession = db.getSessionById(sessionId);
    const hasPagination = req.query?.page !== undefined || req.query?.limit !== undefined;
    const qVal = req.query?.q ? String(req.query.q).trim() : '';
    const result = hasPagination
      ? db.querySessionGroups(sessionId, {
          q: qVal,
          page: Number(req.query.page) || 1,
          limit: Number(req.query.limit) || 50,
        })
      : (() => {
          const allGroups = db.listSessionGroups(sessionId, { q: qVal });
          return {
            rows: allGroups,
            total: allGroups.length,
            page: 1,
            limit: Math.max(allGroups.length, 1),
            totalPages: 1,
          };
        })();

    return res.json({
      success: true,
      synced: Boolean(updatedSession?.groups_synced_at),
      syncedAt: updatedSession?.groups_synced_at || null,
      data: result.rows,
      pagination: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      },
    });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function syncSessionGroups(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = await SessionManager.syncSessionGroups(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'groups.sync_wa',
      target: sessionId,
      detail: `Sinkron ${result.syncedCount} grup WhatsApp`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'group', action: 'synced', count: Number(result.syncedCount || 0) },
      { scope: 'session', sessionId }
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function deleteSessionGroup(req, res) {
  try {
    const { sessionId, groupId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const groupTarget = String(groupId || '').trim();
    const result = db.deleteSessionGroup(sessionId, groupTarget);
    if (result.deletedCount === 0) {
      return res.status(404).json({ success: false, error: 'Grup tidak ditemukan pada sesi ini' });
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'group.delete',
      target: sessionId,
      detail: `Hapus grup tersinkron ${groupTarget}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'group', action: 'deleted', count: result.deletedCount || 1 },
      { scope: 'session', sessionId }
    );
    return res.json({ success: true, message: 'Grup dihapus dari daftar tersinkron' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function bulkDeleteSessionGroups(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const all = req.body?.all === true || req.query?.all === 'true';
    const groupIds = Array.isArray(req.body?.groupIds) ? req.body.groupIds : [];
    const groupJids = Array.isArray(req.body?.groupJids) ? req.body.groupJids : [];

    if (!all && groupIds.length === 0 && groupJids.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Pilih minimal 1 grup untuk dihapus atau tentukan all: true',
      });
    }

    const result = db.deleteSessionGroupsBulk(sessionId, {
      all,
      groupIds,
      groupJids,
      q: req.body?.q ?? req.query?.q ?? '',
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: all ? 'groups.delete_all' : 'groups.bulk_delete',
      target: sessionId,
      detail: `Hapus ${result.deletedCount} grup tersinkron`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'group', action: 'deleted', count: Number(result.deletedCount || 0) },
      { scope: 'session', sessionId }
    );
    return res.json({
      success: true,
      data: result,
      message: `${result.deletedCount} grup berhasil dihapus`,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function testSessionWebhook(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }

    const customUrl = req.body?.webhook_url ? String(req.body.webhook_url).trim() : null;
    const targetUrl = customUrl || existing.webhook_url;
    const urlCheck = targetUrl ? await WebhookService.validateResolvedUrl(targetUrl) : { ok: false, reason: 'Webhook URL belum diatur' };
    if (!urlCheck.ok) {
      return res.status(400).json({
        success: false,
        error: `Webhook URL tidak valid: ${urlCheck.reason}`,
      });
    }

    const result = await WebhookService.testWebhook(existing, customUrl);
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getSessionWebhookLogs(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = db.queryWebhookLogs({
      session_id: sessionId,
      success: req.query.success,
      status: req.query.status ? String(req.query.status).trim() : '',
      endpoint_id: req.query.endpoint_id ? Number(req.query.endpoint_id) : undefined,
      event: req.query.event ? String(req.query.event).trim() : '',
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 25,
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

async function replayStoredWebhookLog(session, logRow) {
  const endpoint =
    logRow.endpoint_id && typeof db.getWebhookEndpointById === 'function'
      ? db.getWebhookEndpointById(logRow.endpoint_id, session.session_id)
      : null;
  const targetUrl = endpoint?.url || logRow.target_url || session.webhook_url;
  const urlCheck = targetUrl
    ? await WebhookService.validateResolvedUrl(targetUrl)
    : { ok: false, reason: 'Webhook URL belum diatur' };
  if (!urlCheck.ok) {
    return { ok: false, code: 400, error: `Webhook URL tidak valid: ${urlCheck.reason}` };
  }

  let parsedPayload = {};
  let rawJsonText = logRow.full_payload_json || logRow.payload_json || '';
  if (rawJsonText) {
    try {
      const parsed = JSON.parse(rawJsonText);
      parsedPayload = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    } catch {
      rawJsonText = '';
    }
  }

  const secret =
    endpoint?.secret || session.webhook_secret || process.env.WEBHOOK_SECRET || session.api_key || '';
  const result = await WebhookService.dispatch(
    { ...session, webhook_url: targetUrl, webhook_secret: secret },
    logRow.event || 'webhook.retry',
    parsedPayload,
    {
      overrideUrl: targetUrl,
      singleEndpointOnly: true,
      skipExtraEndpoints: true,
      ...(rawJsonText ? { prebuiltRawBody: rawJsonText } : {}),
      retries: 0,
      bypassCircuitBreaker: true,
      bypassQueueLimit: true,
      enableDurableRetry: false,
      endpointId: logRow.endpoint_id || null,
      existingLogId: logRow.id,
      deliveryId: logRow.delivery_id || undefined,
      startingAttempt: Number(logRow.attempt || 0),
      maxAttempts: Math.max(Number(logRow.max_attempts || 4), Number(logRow.attempt || 0) + 1),
    }
  );

  const deliveredOk = Boolean(result && (result.delivered || result.success));
  const nextAttempt = Number(logRow.attempt || 0) + 1;
  if (typeof db.updateWebhookLogDelivery === 'function') {
    db.updateWebhookLogDelivery(logRow.id, {
      success: deliveredOk,
      status: deliveredOk ? 'delivered' : 'dead_letter',
      status_reason: deliveredOk ? 'manual_replay' : result?.reason || 'replay_failed',
      http_status: result?.status || result?.http_status || null,
      response_snippet: result?.responseSnippet || null,
      attempt: nextAttempt,
      error_message: deliveredOk ? null : result?.error || result?.reason || 'Replay gagal',
      next_retry_at: null,
    });
  }

  return { ok: true, data: result };
}

async function retrySessionWebhookLog(req, res) {
  try {
    const { sessionId, logId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const logRow = db.getWebhookLogById(Number(logId));
    if (!logRow || logRow.session_id !== sessionId) {
      return res.status(404).json({ success: false, error: 'Log webhook tidak ditemukan pada sesi ini' });
    }
    const replay = await replayStoredWebhookLog(existing, logRow);
    if (!replay.ok) {
      return res.status(replay.code || 400).json({ success: false, error: replay.error });
    }
    RealtimeBus.emitRealtime(
      'webhook:delivery_updated',
      {
        session_id: sessionId,
        logId: logRow.id,
        endpointId: logRow.endpoint_id || null,
        event: logRow.event || 'webhook.retry',
        status: replay.data?.delivered ? 'delivered' : 'dead_letter',
        http_status: replay.data?.status || null,
        attempt: Number(logRow.attempt || 0) + 1,
        action: 'replay',
      },
      { scope: 'session', sessionId }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'webhook.log_retry',
      target: `${sessionId}:${logRow.id}`,
      detail: `Event ${logRow.event} -> delivered=${Boolean(replay.data?.delivered)} (HTTP ${replay.data?.status || '-'})`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: replay.data });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function retryBulkSessionWebhookLogs(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const rawIds = Array.isArray(req.body?.logIds) ? req.body.logIds : [];
    const uniqueIds = Array.from(
      new Set(rawIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))
    ).slice(0, 100);

    let targets = [];
    if (uniqueIds.length > 0) {
      const logsMap = new Map(db.getWebhookLogsByIds(uniqueIds).map((row) => [row.id, row]));
      targets = uniqueIds
        .map((id) => logsMap.get(id))
        .filter((row) => row && row.session_id === sessionId);
    } else {
      const targetStatus = req.body?.status ? String(req.body.status).trim() : 'dead_letter';
      const queryRes = db.queryWebhookLogs({
        session_id: sessionId,
        status: targetStatus,
        success: targetStatus === 'dead_letter' ? false : req.body?.success,
        page: 1,
        limit: 50,
      });
      const rowIds = (queryRes.rows || []).map((r) => r.id);
      const logsMap = new Map(db.getWebhookLogsByIds(rowIds).map((row) => [row.id, row]));
      targets = rowIds.map((id) => logsMap.get(id)).filter(Boolean);
    }

    if (targets.length === 0) {
      return res.status(400).json({ success: false, error: 'Tidak ada log webhook yang cocok untuk di-replay' });
    }

    let deliveredCount = 0;
    let failedCount = 0;
    const results = [];
    for (const row of targets) {
      const replay = await replayStoredWebhookLog(existing, row);
      if (replay.ok && replay.data?.delivered) {
        deliveredCount += 1;
      } else {
        failedCount += 1;
      }
      results.push({
        logId: row.id,
        delivered: Boolean(replay.ok && replay.data?.delivered),
        status: replay.data?.status || null,
        error: replay.error || replay.data?.error || null,
      });
    }

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'webhook.logs_retry_bulk',
      target: sessionId,
      detail: `Replay ${targets.length} webhook logs: ${deliveredCount} delivered, ${failedCount} failed`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'webhook:delivery_updated',
      {
        session_id: sessionId,
        action: 'retry_bulk',
        total: targets.length,
        deliveredCount,
        failedCount,
      },
      { scope: 'session', sessionId }
    );

    return res.json({
      success: true,
      data: { total: targets.length, deliveredCount, failedCount, results },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function verifyCloudSession(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if ((existing.driver_type || 'wwebjs') !== 'cloud_api') {
      return res.status(400).json({ success: false, error: 'Endpoint ini khusus sesi dengan driver Cloud API' });
    }
    const profile = await SessionManager.cloudApiDriver.verifyCredentials(existing);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.cloud_verify',
      target: sessionId,
      detail: `Verified ${profile?.display_phone_number || existing.driver_config?.cloudPhoneNumberId || ''}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: profile });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
}

async function listCloudWabaTemplates(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    if ((existing.driver_type || 'wwebjs') !== 'cloud_api') {
      return res.status(400).json({ success: false, error: 'Endpoint ini khusus sesi dengan driver Cloud API' });
    }
    const templates = await SessionManager.cloudApiDriver.listMessageTemplates(existing, {
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    return res.json({ success: true, data: templates });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
}

async function requestSessionPairingCode(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const phoneNumber = String(
      req.body?.phone_number || req.body?.phone || req.body?.phoneNumber || ''
    ).trim();
    if (!phoneNumber) {
      return res.status(400).json({ success: false, error: 'Nomor HP WhatsApp wajib diisi untuk pairing code' });
    }
    const result = await SessionManager.requestPairingCode(sessionId, phoneNumber);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.pairing_code',
      target: sessionId,
      detail: result.phone_number,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
}

async function syncSessionHistory(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    return res.status(410).json({
      success: false,
      error: 'Sinkronisasi riwayat chat WhatsApp dinonaktifkan demi menjaga privasi pengguna. Riwayat hanya mencatat pesan keluar dari aplikasi dan API terintegrasi.',
    });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function getSessionDeviceInfo(req, res) {
  try {
    const { sessionId } = req.params;
    const existing = db.getSessionById(sessionId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const info = await SessionManager.getDeviceInfo(sessionId);
    return res.json({ success: true, data: info });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listSessionStatuses(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const list = await SessionManager.listWhatsAppStatuses(sessionId);
    return res.json({ success: true, data: list });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function postSessionStatus(req, res) {
  let newlyCreatedRefs = [];
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const body = req.body || {};
    const mediaResolution = await mediaStore.resolveOutboundMediaItems(body, {
      validateUrlFn: (u) => WebhookService.validateResolvedUrl(u),
      onCheckExistingRef: (ref) => !db.isMediaRefUsedByOtherSession(ref, sessionId),
    });
    if (!mediaResolution.ok) {
      return res.status(mediaResolution.code || 400).json({ success: false, error: mediaResolution.error });
    }
    newlyCreatedRefs = mediaResolution.newlyCreatedRefs || [];
    const result = await SessionManager.postWhatsAppStatus(sessionId, {
      text: body.text || body.message || body.content,
      caption: body.caption,
      backgroundColor: body.backgroundColor,
      font: body.font,
      mediaItems: mediaResolution.items,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.status_post',
      target: sessionId,
      detail: `Publikasi Status WhatsApp (${result.waMessageId || '-'})`,
      ip_address: req.ip || null,
    });
    return res.status(201).json({ success: true, data: result });
  } catch (err) {
    mediaStore.deleteLocalMediaFiles(newlyCreatedRefs);
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function revokeSessionStatus(req, res) {
  try {
    const { sessionId, messageId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const result = await SessionManager.revokeWhatsAppStatus(sessionId, messageId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.status_revoke',
      target: sessionId,
      detail: `Hapus Status WhatsApp ${messageId}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function updateSessionWaProfile(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const body = req.body || {};
    const result = await SessionManager.updateWhatsAppProfile(sessionId, {
      displayName: body.displayName,
      aboutStatus: body.aboutStatus !== undefined ? body.aboutStatus : body.status,
      pictureBase64: body.pictureBase64,
      pictureMime: body.pictureMime,
      deletePicture: db.parseStrictBoolean(body.deletePicture, false) === true,
    });
    const fresh = db.getSessionById(sessionId);
    if (fresh) {
      const qStats = await QueueService.getStats(sessionId).catch(() => ({ queues: {} }));
      const safeSess = RealtimeBus.buildSafeSessionPayload(SessionManager.getSessionView(fresh, qStats.queues));
      RealtimeBus.emitRealtime('session:updated', safeSess, { scope: 'session', sessionId });
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'session.wa_profile_update',
      target: sessionId,
      detail: 'Update profil akun WhatsApp',
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function listSessionWebhookEndpoints(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const list = db.listWebhookEndpoints(sessionId).map((ep) => {
      const { secret: _sec, ...safe } = ep;
      return safe;
    });
    return res.json({ success: true, data: list });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createSessionWebhookEndpoint(req, res) {
  try {
    const { sessionId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const url = String(req.body?.url || '').trim();
    const urlCheck = url ? await WebhookService.validateResolvedUrl(url) : { ok: false, reason: 'URL wajib diisi' };
    if (!urlCheck.ok) {
      return res.status(400).json({ success: false, error: `Webhook URL tidak valid: ${urlCheck.reason}` });
    }
    const created = db.createWebhookEndpoint({
      session_id: sessionId,
      name: req.body?.name || 'Endpoint Webhook',
      url,
      secret: req.body?.secret || null,
      events: Array.isArray(req.body?.events) ? req.body.events : null,
      is_active: db.parseStrictBoolean(req.body?.is_active, true) !== false,
      max_retries: req.body?.max_retries ?? 3,
      timeout_ms: req.body?.timeout_ms ?? 5000,
    });
    const { secret: _sec, ...safe } = created;
    RealtimeBus.emitRealtime(
      'webhook:delivery_updated',
      { session_id: sessionId, action: 'endpoint_created', endpointId: safe.id },
      { scope: 'session', sessionId }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'webhook_endpoint.create',
      target: sessionId,
      detail: `${safe.name} -> ${safe.url}`,
      ip_address: req.ip || null,
    });
    return res.status(201).json({ success: true, data: safe });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateSessionWebhookEndpoint(req, res) {
  try {
    const { sessionId, endpointId } = req.params;
    if (!db.getSessionById(sessionId)) {
      return res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    }
    const patch = {};
    if (req.body?.name !== undefined) patch.name = req.body.name;
    if (req.body?.url !== undefined) {
      const url = String(req.body.url || '').trim();
      const urlCheck = await WebhookService.validateResolvedUrl(url);
      if (!urlCheck.ok) {
        return res.status(400).json({ success: false, error: `Webhook URL tidak valid: ${urlCheck.reason}` });
      }
      patch.url = url;
    }
    if (req.body?.secret !== undefined) patch.secret = req.body.secret;
    if (req.body?.events !== undefined) patch.events = Array.isArray(req.body.events) ? req.body.events : [];
    if (req.body?.is_active !== undefined) patch.is_active = db.parseStrictBoolean(req.body.is_active, true) === true;
    if (req.body?.max_retries !== undefined) patch.max_retries = req.body.max_retries;
    if (req.body?.timeout_ms !== undefined) patch.timeout_ms = req.body.timeout_ms;

    const updated = db.updateWebhookEndpoint(Number(endpointId), sessionId, patch);
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Endpoint webhook tidak ditemukan' });
    }
    const { secret: _sec, ...safe } = updated;
    RealtimeBus.emitRealtime(
      'webhook:delivery_updated',
      { session_id: sessionId, action: 'endpoint_updated', endpointId: safe.id },
      { scope: 'session', sessionId }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'webhook_endpoint.update',
      target: `${sessionId}:${endpointId}`,
      detail: `${safe.name} (${safe.url}) active=${safe.is_active}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: safe });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function deleteSessionWebhookEndpoint(req, res) {
  try {
    const { sessionId, endpointId } = req.params;
    const deleted = db.deleteWebhookEndpoint(Number(endpointId), sessionId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Endpoint webhook tidak ditemukan' });
    }
    RealtimeBus.emitRealtime(
      'webhook:delivery_updated',
      { session_id: sessionId, action: 'endpoint_deleted', endpointId: Number(endpointId) },
      { scope: 'session', sessionId }
    );
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'webhook_endpoint.delete',
      target: `${sessionId}:${endpointId}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  listSessions,
  createSession,
  getSession,
  updateSession,
  startSession,
  stopSession,
  logoutSession,
  deleteSession,
  getSessionQr,
  requestSessionPairingCode,
  syncSessionHistory,
  getSessionDeviceInfo,
  getSessionAccess,
  upsertSessionAccess,
  removeSessionAccess,
  getSessionGroups,
  syncSessionGroups,
  deleteSessionGroup,
  bulkDeleteSessionGroups,
  testSessionWebhook,
  getSessionWebhookLogs,
  retrySessionWebhookLog,
  retryBulkSessionWebhookLogs,
  verifyCloudSession,
  listCloudWabaTemplates,
  listSessionWebhookEndpoints,
  createSessionWebhookEndpoint,
  updateSessionWebhookEndpoint,
  deleteSessionWebhookEndpoint,
  listSessionStatuses,
  postSessionStatus,
  revokeSessionStatus,
  updateSessionWaProfile,
};
