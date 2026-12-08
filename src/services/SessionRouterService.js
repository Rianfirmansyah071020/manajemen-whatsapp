'use strict';

const db = require('../config/db');
const SessionManager = require('./SessionManager');
const { isAdminOrMaster, hasMinSessionPermission } = require('../middlewares/authMiddleware');
const { getDriverCapabilities } = require('./drivers/WaTransportAdapter');

const VALID_STRATEGIES = new Set(['round_robin', 'least_used_quota', 'sticky_peer']);

function hashStickyIndex(key, len) {
  if (len <= 1) return 0;
  let hash = 2166136261;
  const str = String(key || '');
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % len;
}

class SessionRouterService {
  constructor() {
    this.cursors = new Map();
  }

  _normalizePoolList(rawPool) {
    if (Array.isArray(rawPool)) {
      return Array.from(new Set(rawPool.map((s) => String(s || '').trim()).filter(Boolean)));
    }
    if (typeof rawPool === 'string' && rawPool.trim()) {
      return Array.from(
        new Set(
          rawPool
            .split(/[,;\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      );
    }
    return [];
  }

  _hasAuthPermissionForSession(auth, session, minPermission = 'agent') {
    if (!auth) return false;
    if (isAdminOrMaster(auth)) return true;
    if (auth.type === 'apikey') {
      if (auth.role === 'session') {
        return String(auth.sessionId || '') === String(session.session_id);
      }
      if (auth.userId) {
        const perm = db.getUserSessionPermission(auth.userId, session.session_id);
        return hasMinSessionPermission(perm, minPermission);
      }
      return false;
    }
    if (auth.userId) {
      const perm = db.getUserSessionPermission(auth.userId, session.session_id);
      return hasMinSessionPermission(perm, minPermission);
    }
    return false;
  }

  _supportsRequestCapabilities(session, { isGroup = false, hasPoll = false, hasEvent = false, hasTemplate = false, hasInteractive = false } = {}) {
    const caps = getDriverCapabilities(session?.driver_type || 'wwebjs');
    if (isGroup && !caps.supportsGroups) return false;
    if (hasPoll && !caps.supportsPoll) return false;
    if (hasEvent && !caps.supportsScheduledEvent) return false;
    if ((hasTemplate || hasInteractive) && !caps.supportsTemplatesHsm && !caps.supportsInteractive) {
      return false;
    }
    return true;
  }

  _evaluateSessionHealthAndQuota(session, { allowDisconnected = false, allowHibernated = true, requestedCount = 1 } = {}) {
    const runtime = SessionManager.getState(session.session_id);
    const status = runtime.status || session.status;
    const isConnectedLike = ['connected', 'connecting', 'authenticated'].includes(status);
    const canWakeHibernated = allowHibernated && status === 'hibernated' && (session.driver_type || 'wwebjs') !== 'cloud_api';

    if (!allowDisconnected && !isConnectedLike && !canWakeHibernated) {
      return { eligible: false, reason: `status=${status}`, priorityRank: 9 };
    }

    const dailyLimit =
      typeof db.getSessionEffectiveDailyLimit === 'function' ? db.getSessionEffectiveDailyLimit(session) : 0;
    const usedToday =
      typeof db.countTodayOutboundMessages === 'function' ? db.countTodayOutboundMessages(session.session_id) : 0;
    if (dailyLimit > 0 && usedToday + requestedCount > dailyLimit) {
      return { eligible: false, reason: `daily_quota=${usedToday}/${dailyLimit}`, priorityRank: 8 };
    }

    const hourlyLimit = Number(session.hourly_limit || 0);
    let usedHour = 0;
    if (hourlyLimit > 0 && typeof db.countThisHourOutboundMessages === 'function') {
      const hourStat = db.countThisHourOutboundMessages(session.session_id);
      usedHour = Number(hourStat?.count || 0);
      if (usedHour >= hourlyLimit) {
        return { eligible: false, reason: `hourly_quota=${usedHour}/${hourlyLimit}`, priorityRank: 7 };
      }
    }

    const statusScore = status === 'connected' ? 0 : isConnectedLike ? 1 : canWakeHibernated ? 2 : 3;
    const utilization = dailyLimit > 0 ? usedToday / dailyLimit : usedToday / 100000;
    return {
      eligible: true,
      status,
      statusScore,
      usedToday,
      dailyLimit,
      usedHour,
      hourlyLimit,
      utilization,
    };
  }

  selectCandidateSessions({
    auth,
    sessionPool = null,
    sessionCategory = null,
    strategy = 'round_robin',
    peer = '',
    minPermission = 'agent',
    requestedCount = 1,
    allowDisconnected = false,
    requirements = {},
  } = {}) {
    const poolIds = this._normalizePoolList(sessionPool);
    const cleanCategory = sessionCategory ? String(sessionCategory).trim().toLowerCase() : '';
    const normStrategy = VALID_STRATEGIES.has(String(strategy || '').toLowerCase())
      ? String(strategy).toLowerCase()
      : 'round_robin';

    const allSessions = typeof db.getAllSessions === 'function' ? db.getAllSessions() : [];
    const matched = allSessions.filter((s) => {
      if (poolIds.length > 0 && !poolIds.includes(s.session_id)) return false;
      if (cleanCategory && String(s.category || '').trim().toLowerCase() !== cleanCategory) return false;
      return this._hasAuthPermissionForSession(auth, s, minPermission);
    });

    if (matched.length === 0) {
      return {
        ok: false,
        code: 404,
        error: 'Tidak ada akun WhatsApp yang cocok dalam pool/kategori dengan hak akses Anda',
        candidates: [],
      };
    }

    const capable = matched.filter((s) => this._supportsRequestCapabilities(s, requirements));
    if (capable.length === 0) {
      return {
        ok: false,
        code: 400,
        error: 'Akun dalam pool/kategori tidak mendukung tipe konten pesan ini',
        candidates: [],
      };
    }

    const scored = [];
    const rejectedReasons = [];
    for (const s of capable) {
      const check = this._evaluateSessionHealthAndQuota(s, {
        allowDisconnected,
        allowHibernated: true,
        requestedCount,
      });
      if (check.eligible) {
        scored.push({ session: s, ...check });
      } else {
        rejectedReasons.push(`${s.session_id}(${check.reason})`);
      }
    }

    if (scored.length === 0) {
      return {
        ok: false,
        code: 409,
        error: `Semua akun dalam pool sedang tidak siap atau kuota penuh (${rejectedReasons.join(', ')})`,
        candidates: [],
      };
    }

    // Prefer already connected sessions over connecting/hibernated/disconnected
    const minStatusScore = Math.min(...scored.map((x) => x.statusScore));
    const primaryTier = scored.filter((x) => x.statusScore === minStatusScore);
    const secondaryTier = scored.filter((x) => x.statusScore !== minStatusScore);

    let orderedPrimary = [...primaryTier];
    if (normStrategy === 'least_used_quota') {
      orderedPrimary.sort((a, b) => a.utilization - b.utilization || a.usedToday - b.usedToday);
    } else if (normStrategy === 'sticky_peer' && peer) {
      const cursorKey = `${cleanCategory || poolIds.join(',')}:${peer}`;
      const startIdx = hashStickyIndex(cursorKey, orderedPrimary.length);
      orderedPrimary = orderedPrimary.slice(startIdx).concat(orderedPrimary.slice(0, startIdx));
    } else {
      const cursorKey = cleanCategory || poolIds.join(',') || 'default';
      const cur = (this.cursors.get(cursorKey) || 0) % orderedPrimary.length;
      this.cursors.set(cursorKey, (cur + 1) % orderedPrimary.length);
      orderedPrimary = orderedPrimary.slice(cur).concat(orderedPrimary.slice(0, cur));
    }

    const orderedAll = orderedPrimary.concat(secondaryTier).map((x) => x.session);
    return {
      ok: true,
      strategy: normStrategy,
      session: orderedAll[0],
      candidates: orderedAll,
    };
  }
}

module.exports = new SessionRouterService();
module.exports.SessionRouterService = SessionRouterService;
