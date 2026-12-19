'use strict';

const { redactDriverConfig } = require('./drivers/WaTransportAdapter');
const mediaStore = require('../utils/mediaStore');

const SENSITIVE_KEYS = new Set([
  'api_key',
  'api_key_hash',
  'webhook_secret',
  'driver_config_enc',
  'password_hash',
  'totp_secret_enc',
  'totp_recovery_codes_json',
  'totp_last_step',
  'token_version',
  'key_hash',
  'secret',
  'secret_enc',
  'decryption_key',
  'prepare_token',
  'prepareToken',
  'password',
  'cloudAccessToken',
  'cloudVerifyToken',
  'cloudAppSecret',
  'admin_alert_webhook_secret',
  'admin_alert_webhook_url',
  'ai_fallback_webhook_url',
  'admin_alert_wa_number',
]);

const MAX_SANITIZE_DEPTH = 5;

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  if (val instanceof Date || Buffer.isBuffer(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function sanitizePayload(value, depth = 0) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_SANITIZE_DEPTH) return value;
    return value.map((item) => sanitizePayload(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const out = {};
  for (const [key, rawVal] of Object.entries(value)) {
    if (key === 'webhook_secret') {
      if (value.webhook_secret_configured === undefined && out.webhook_secret_configured === undefined) {
        out.webhook_secret_configured = Boolean(rawVal);
      }
      continue;
    }
    if (key === 'secret' && value.secret_configured === undefined && out.secret_configured === undefined) {
      out.secret_configured = Boolean(rawVal);
      continue;
    }
    if (SENSITIVE_KEYS.has(key)) {
      continue;
    }
    if (key === 'driver_config') {
      if (rawVal !== undefined) {
        out.driver_config = redactDriverConfig(rawVal || {});
      }
      continue;
    }
    if (key === 'http' && isPlainObject(rawVal) && 'headers' in rawVal) {
      const { headers: _droppedHeaders, ...safeHttp } = rawVal;
      out.http = depth < MAX_SANITIZE_DEPTH ? sanitizePayload(safeHttp, depth + 1) : safeHttp;
      continue;
    }
    out[key] = depth < MAX_SANITIZE_DEPTH ? sanitizePayload(rawVal, depth + 1) : rawVal;
  }
  return out;
}

function redactSettingsForSocket(settingsObj = {}) {
  if (!settingsObj || typeof settingsObj !== 'object') return {};
  const secretSettingKeys = new Set([
    'admin_alert_webhook_secret',
    'admin_alert_webhook_url',
    'ai_fallback_webhook_url',
    'admin_alert_wa_number',
  ]);
  const safe = {};
  for (const [k, v] of Object.entries(settingsObj)) {
    if (secretSettingKeys.has(k)) {
      safe[`${k}_configured`] = Boolean(String(v || '').trim());
      continue;
    }
    safe[k] = v;
  }
  return safe;
}

function buildSafeSessionPayload(sessionView) {
  if (!sessionView || typeof sessionView !== 'object') return sessionView;
  const {
    my_permission: _actorPerm,
    assignedUsers: _assignedUsers,
    ...rest
  } = sessionView;
  return sanitizePayload(rest);
}

function buildSafeCampaignPayload(campaign, extra = {}) {
  if (!campaign || typeof campaign !== 'object') return sanitizePayload(extra);
  const dispatched = Number(campaign.dispatched_count || 0);
  const delivered = Number(campaign.delivered_count || 0);
  const readCount = Number(campaign.read_count || 0);
  const failedCount = Number(campaign.failed_count || 0);
  const totalTargets = Number(campaign.total_targets || 0);
  const lastRunId =
    extra.last_run_id !== undefined
      ? extra.last_run_id
      : campaign.last_run_id !== undefined
        ? campaign.last_run_id
        : campaign.active_batch_id || null;

  return sanitizePayload({
    id: campaign.id,
    session_id: campaign.session_id,
    title: campaign.title,
    target_mode: campaign.target_mode,
    tag_id: campaign.tag_id || null,
    tag_name: campaign.tag_name || null,
    recurrence: campaign.recurrence,
    cron_expression: campaign.cron_expression || null,
    status: campaign.status,
    delivery_state: campaign.delivery_state || null,
    total_targets: totalTargets,
    dispatched_count: dispatched,
    sent_count: dispatched,
    delivered_count: delivered,
    read_count: readCount,
    failed_count: failedCount,
    active_batch_id: campaign.active_batch_id || null,
    last_run_id: lastRunId,
    next_run_at: campaign.next_run_at || null,
    last_run_at: campaign.last_run_at || null,
    has_media: Boolean(campaign.has_media || campaign.media_url || (Array.isArray(campaign.media_items) && campaign.media_items.length > 0)),
    media_available: campaign.media_available,
    error_message: campaign.error_message || null,
    updated_at: campaign.updated_at || new Date().toISOString(),
    ...extra,
  });
}

function buildSafeSchedulePayload(schedule, extra = {}) {
  if (!schedule || typeof schedule !== 'object') return sanitizePayload(extra);
  return sanitizePayload({
    id: schedule.id,
    session_id: schedule.session_id,
    target_number: schedule.target_number || null,
    scheduled_at: schedule.scheduled_at || null,
    recurrence: schedule.recurrence || 'once',
    status: schedule.status,
    error_message: schedule.error_message || null,
    updated_at: schedule.updated_at || new Date().toISOString(),
    ...extra,
  });
}

function normalizeRoomList(rawRooms) {
  const list = Array.isArray(rawRooms) ? rawRooms : rawRooms ? [rawRooms] : [];
  const seen = new Set();
  for (const r of list) {
    const clean = String(r || '').trim();
    if (clean) seen.add(clean);
  }
  return Array.from(seen);
}

function resolveEmitTargets(eventName, payload, options = {}) {
  if (options.broadcastAll === true) {
    return { rooms: [], broadcastAll: true };
  }
  const explicitRooms = normalizeRoomList(options.rooms);
  if (explicitRooms.length > 0) {
    return { rooms: explicitRooms, broadcastAll: false };
  }

  const scope = String(options.scope || '').trim().toLowerCase();
  if (scope === 'all') {
    return { rooms: [], broadcastAll: true };
  }
  if (scope === 'master') {
    return { rooms: ['master'], broadcastAll: false };
  }
  if (scope === 'user') {
    const uid = options.userId ?? payload?.userId ?? payload?.user_id;
    if (uid !== undefined && uid !== null && String(uid).trim() !== '') {
      const rooms = [`user:${String(uid).trim()}`];
      if (options.includeMaster) rooms.unshift('master');
      return { rooms, broadcastAll: false };
    }
    return { rooms: ['master'], broadcastAll: false };
  }
  if (scope === 'session') {
    const sid = options.sessionId ?? payload?.session_id ?? payload?.sessionId;
    if (sid && String(sid).trim() && String(sid).trim() !== 'system') {
      return { rooms: ['master', `session:${String(sid).trim()}`], broadcastAll: false };
    }
    return { rooms: ['master'], broadcastAll: false };
  }

  const sid = options.sessionId ?? payload?.session_id ?? payload?.sessionId;
  if (sid && String(sid).trim() && String(sid).trim() !== 'system') {
    return { rooms: ['master', `session:${String(sid).trim()}`], broadcastAll: false };
  }
  return { rooms: ['master'], broadcastAll: false };
}

let activePublisher = null;
let roleResolver = () => String(process.env.GATEWAY_ROLE || 'all').trim().toLowerCase() || 'all';
let metricsTimer = null;
let lastMetricsEmitAt = 0;
let metricsIntervalMs = 2500;
let auditTimer = null;
let lastAuditEmitAt = 0;
let auditPendingLatest = null;
let auditPendingCount = 0;
const campaignEmitTimers = new Map();

function getFallbackSessionManagerIo() {
  try {
    const SessionManager = require('./SessionManager');
    return SessionManager?.io || null;
  } catch {
    return null;
  }
}

function setPublisher(fn, { roleFn = null } = {}) {
  activePublisher = typeof fn === 'function' ? fn : null;
  if (typeof roleFn === 'function') {
    roleResolver = roleFn;
  }
}

function getPublisher() {
  return activePublisher;
}

function clearPublisherIfMatch(fn) {
  if (activePublisher === fn) {
    activePublisher = null;
  }
}

function resetTimers() {
  if (metricsTimer) {
    clearTimeout(metricsTimer);
    metricsTimer = null;
  }
  if (auditTimer) {
    clearTimeout(auditTimer);
    auditTimer = null;
  }
  for (const timer of campaignEmitTimers.values()) {
    clearTimeout(timer);
  }
  campaignEmitTimers.clear();
  auditPendingLatest = null;
  auditPendingCount = 0;
}

function emitRealtime(eventName, rawPayload = {}, options = {}) {
  if (!eventName) return false;
  let prepared = rawPayload;
  if (
    (eventName === 'message:status' || eventName === 'message:received') &&
    prepared &&
    typeof prepared === 'object' &&
    !Array.isArray(prepared)
  ) {
    try {
      prepared = mediaStore.annotateMediaAvailability(prepared);
    } catch {}
  }

  const safePayload = sanitizePayload(prepared);
  const targets = resolveEmitTargets(eventName, safePayload, options);
  const emitMeta = {
    ...options,
    rooms: targets.rooms,
    broadcastAll: targets.broadcastAll,
  };

  if (typeof activePublisher === 'function') {
    try {
      activePublisher(eventName, safePayload, emitMeta);
      return true;
    } catch {
      return false;
    }
  }

  const fallbackIo = getFallbackSessionManagerIo();
  if (!fallbackIo) return false;

  try {
    if (targets.broadcastAll || typeof fallbackIo.to !== 'function') {
      fallbackIo.emit(eventName, safePayload);
      return true;
    }
    if (targets.rooms.length > 0) {
      let target = fallbackIo.to(targets.rooms[0]);
      for (let i = 1; i < targets.rooms.length; i += 1) {
        if (target && typeof target.to === 'function') {
          target = target.to(targets.rooms[i]);
        }
      }
      if (target && typeof target.emit === 'function') {
        target.emit(eventName, safePayload);
        return true;
      }
    }
    fallbackIo.emit(eventName, safePayload);
    return true;
  } catch {
    return false;
  }
}

function collectGatewayMetricsSnapshot() {
  try {
    const db = require('../config/db');
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return null;
    const summary = typeof db.getGatewaySummaryStats === 'function' ? db.getGatewaySummaryStats() : {};
    const mem = process.memoryUsage();
    let queueMode = 'memory';
    try {
      const QueueService = require('./QueueService');
      queueMode = QueueService.getMode();
    } catch {}
    let sessionMetrics = { activeBrowsers: 0 };
    try {
      const SessionManager = require('./SessionManager');
      if (typeof SessionManager.getMetrics === 'function') {
        sessionMetrics = SessionManager.getMetrics();
      }
    } catch {}
    let webhookMetrics = { dispatchedTotal: 0, deliveredTotal: 0, failedTotal: 0, openCircuits: 0, inFlightCount: 0 };
    try {
      const WebhookService = require('./WebhookService');
      if (typeof WebhookService.getMetrics === 'function') {
        webhookMetrics = WebhookService.getMetrics();
      }
    } catch {}
    return {
      uptimeSeconds: Math.floor(process.uptime()),
      queueMode,
      memoryUsageMB: {
        rss: Math.round(mem.rss / 1024 / 1024),
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
      },
      summary,
      activeBrowsers: Number(sessionMetrics?.activeBrowsers || 0),
      webhooks: {
        dispatchedTotal: Number(webhookMetrics?.dispatchedTotal || 0),
        deliveredTotal: Number(webhookMetrics?.deliveredTotal || 0),
        failedTotal: Number(webhookMetrics?.failedTotal || 0),
        openCircuits: Number(webhookMetrics?.openCircuits || 0),
        inFlightCount: Number(webhookMetrics?.inFlightCount || 0),
      },
      ts: Date.now(),
    };
  } catch {
    return null;
  }
}

function emitMetricsNow() {
  lastMetricsEmitAt = Date.now();
  const snapshot = collectGatewayMetricsSnapshot();
  if (!snapshot) return false;
  return emitRealtime('system:metrics_updated', snapshot, { scope: 'master' });
}

function scheduleMetricsEmit({ minIntervalMs = metricsIntervalMs } = {}) {
  const role = roleResolver();
  if (role === 'worker') return;
  if (!activePublisher && !getFallbackSessionManagerIo()) return;
  if (metricsTimer) return;

  const safeInterval = Math.max(250, Number(minIntervalMs) || 2500);
  const elapsed = Date.now() - lastMetricsEmitAt;
  const waitMs = elapsed >= safeInterval ? 60 : Math.max(60, safeInterval - elapsed);
  metricsTimer = setTimeout(() => {
    metricsTimer = null;
    emitMetricsNow();
  }, waitMs);
  if (typeof metricsTimer.unref === 'function') metricsTimer.unref();
}

function flushAuditEmit() {
  lastAuditEmitAt = Date.now();
  const latest = auditPendingLatest;
  const count = auditPendingCount;
  auditPendingLatest = null;
  auditPendingCount = 0;
  if (!latest) return false;
  return emitRealtime(
    'audit:logged',
    {
      latest: sanitizePayload(latest),
      count,
      ts: lastAuditEmitAt,
    },
    { scope: 'master' }
  );
}

function scheduleAuditEmit(auditRow, { minIntervalMs = 1000 } = {}) {
  if (!auditRow) return;
  auditPendingLatest = auditRow;
  auditPendingCount += 1;
  if (auditTimer) return;

  const safeInterval = Math.max(150, Number(minIntervalMs) || 1000);
  const elapsed = Date.now() - lastAuditEmitAt;
  const waitMs = elapsed >= safeInterval ? 50 : Math.max(50, safeInterval - elapsed);
  auditTimer = setTimeout(() => {
    auditTimer = null;
    flushAuditEmit();
  }, waitMs);
  if (typeof auditTimer.unref === 'function') auditTimer.unref();
}

function scheduleCampaignEmit(campaignId, { delayMs = 180, action = 'progress', extra = {} } = {}) {
  const cleanId = Number(campaignId);
  if (!Number.isInteger(cleanId) || cleanId <= 0) return;
  if (campaignEmitTimers.has(cleanId)) return;

  const timer = setTimeout(() => {
    campaignEmitTimers.delete(cleanId);
    try {
      const db = require('../config/db');
      if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return;
      if (typeof db.getScheduledCampaignById !== 'function') return;
      const camp = db.getScheduledCampaignById(cleanId);
      if (!camp) return;
      const payload = buildSafeCampaignPayload(camp, { action, ...extra });
      emitRealtime('campaign:updated', payload, { scope: 'session', sessionId: camp.session_id });
    } catch {}
  }, Math.max(40, Number(delayMs) || 180));
  if (typeof timer.unref === 'function') timer.unref();
  campaignEmitTimers.set(cleanId, timer);
}

const METRICS_TRIGGER_EVENTS = new Set([
  'session:created',
  'session:status',
  'session:ready',
  'session:updated',
  'session:deleted',
  'queue:updated',
  'queue:drained',
  'message:status',
  'message:batch_queued',
  'message:batch_failed',
  'message:deleted',
  'webhook:delivery_updated',
  'settings:changed',
]);

function shouldTriggerMetricsForEvent(eventName) {
  return METRICS_TRIGGER_EVENTS.has(eventName);
}

module.exports = {
  SENSITIVE_KEYS,
  sanitizePayload,
  redactSettingsForSocket,
  buildSafeSessionPayload,
  buildSafeCampaignPayload,
  buildSafeSchedulePayload,
  resolveEmitTargets,
  setPublisher,
  getPublisher,
  clearPublisherIfMatch,
  resetTimers,
  emitRealtime,
  collectGatewayMetricsSnapshot,
  emitMetricsNow,
  scheduleMetricsEmit,
  scheduleAuditEmit,
  scheduleCampaignEmit,
  shouldTriggerMetricsForEvent,
};
