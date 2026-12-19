const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const crypto = require('crypto');
const db = require('../config/db');
const { getRedisStatus } = require('../config/redis');
const QueueService = require('../services/QueueService');
const SessionManager = require('../services/SessionManager');
const WebhookService = require('../services/WebhookService');
const BackupService = require('../services/BackupService');
const RealtimeBus = require('../services/RealtimeBus');
const mediaStore = require('../utils/mediaStore');
const { streamCsvExport } = require('../utils/csvStream');
const { buildOpenApiSpec, buildPostmanCollection } = require('../utils/openapiSpec');
const { sendServerError, sanitizeClientErrorMessage } = require('../utils/errorSanitizer');
const MessageComposer = require('../services/MessageComposerService');
const { resolveLoggerDir } = require('../utils/logger');
const AuthService = require('../services/AuthService');
const { setAuthCookie } = require('./authController');

function parseCanonicalTlsHostList(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw) return { ok: true, hosts: [] };
  const items = raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length > 50) {
    return { ok: false, error: 'Maksimal 50 host/IP pada allow_insecure_tls_hosts' };
  }
  const normalized = [];
  for (const item of items) {
    if (/[*?#/@\\\s]|^https?:\/\//i.test(item)) {
      return {
        ok: false,
        error: `Format host TLS "${item}" tidak valid (gunakan hostname/IP privat tanpa skema URL, path, atau wildcard)`,
      };
    }
    const candidate = net.isIPv6(item.replace(/^\[|\]$/g, '')) && !item.startsWith('[')
      ? `[${item}]`
      : item;
    let parsed;
    try {
      parsed = new URL(`https://${candidate}`);
    } catch {
      return { ok: false, error: `Format host/IP TLS "${item}" tidak valid` };
    }
    if (!parsed.hostname || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return { ok: false, error: `Format host/IP TLS "${item}" tidak valid` };
    }
    const cleanHost = WebhookService._normalizeHostToken(parsed.hostname);
    if (!cleanHost || cleanHost.length > 253) {
      return { ok: false, error: `Hostname TLS "${item}" tidak valid` };
    }
    if (net.isIP(cleanHost) && !WebhookService.isPrivateInternalIp(cleanHost)) {
      return {
        ok: false,
        error: `IP "${cleanHost}" bukan IP LAN privat; bypass verifikasi TLS dilarang untuk IP publik atau metadata`,
      };
    }
    const canonical = net.isIPv6(cleanHost)
      ? parsed.port
        ? `[${cleanHost}]:${parsed.port}`
        : cleanHost
      : parsed.port
        ? `${cleanHost}:${parsed.port}`
        : cleanHost;
    if (!normalized.includes(canonical)) {
      normalized.push(canonical);
    }
  }
  return { ok: true, hosts: normalized };
}

function validateInsecureTlsHostsSetting(rawValue) {
  const parsed = parseCanonicalTlsHostList(rawValue);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, value: parsed.hosts.join(',') };
}

function extractSafeTlsHostTokens(rawValue) {
  const parsed = parseCanonicalTlsHostList(rawValue);
  if (parsed.ok) return parsed.hosts;
  return String(rawValue || '')
    .split(/[;,]/)
    .map((s) => WebhookService._normalizeHostToken(s))
    .filter(Boolean);
}

function formatX509DistinguishedName(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const parts = ['CN', 'O', 'OU', 'C']
    .filter((k) => obj[k])
    .map((k) => `${k}=${Array.isArray(obj[k]) ? obj[k][0] : obj[k]}`);
  return parts.length > 0 ? parts.join(', ') : null;
}

function probeTlsSocket({ host, port, resolvedIp, family, rejectUnauthorized, secureContext }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (!settled) {
        settled = true;
        resolve(payload);
      }
    };
    const sock = tls.connect(
      {
        host: resolvedIp,
        port: Number(port) || 443,
        rejectUnauthorized,
        ...(secureContext ? { secureContext } : {}),
        ...(!net.isIP(host) ? { servername: host } : {}),
        timeout: 5000,
      },
      () => {
        const peer = sock.getPeerCertificate(false);
        const authorized = Boolean(sock.authorized);
        const authErr = sock.authorizationError ? String(sock.authorizationError) : null;
        sock.end();
        finish({
          connected: true,
          authorized,
          authError: authErr,
          subject: formatX509DistinguishedName(peer?.subject),
          issuer: formatX509DistinguishedName(peer?.issuer),
          subjectAltName: peer?.subjectaltname || null,
          validFrom: peer?.valid_from || null,
          validTo: peer?.valid_to || null,
        });
      }
    );
    sock.on('error', (err) => {
      finish({
        connected: false,
        authorized: false,
        errorCode: String(err?.code || 'TLS_ERROR'),
        errorMessage: String(err?.message || 'Koneksi TLS gagal'),
      });
    });
    sock.on('timeout', () => {
      sock.destroy();
      finish({
        connected: false,
        authorized: false,
        errorCode: 'ETIMEDOUT',
        errorMessage: 'Waktu koneksi TLS ke host tujuan habis (timeout)',
      });
    });
  });
}

async function getMetrics(req, res) {
  try {
    const mem = process.memoryUsage();
    const summary = db.getGatewaySummaryStats();
    const queueStats = await QueueService.getStats();
    const dbMeta = db.getDbStatsMeta();
    const dailyChart = db.getDailyMessageMetrics(7);
    const diskUsage = await mediaStore.getGatewayDiskMetricsAsync();
    const totalDiskBytes = (dbMeta.sizeBytes || 0) + (diskUsage.totalNonDbBytes || 0);
    const toMb = (b) => Number(((b || 0) / (1024 * 1024)).toFixed(2));
    return res.json({
      success: true,
      data: {
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
        queueMode: queueStats.mode,
        redis: getRedisStatus(),
        activeBrowsers: SessionManager.clients.size,
        webhooks: WebhookService.getMetrics(),
        database: {
          sizeBytes: dbMeta.sizeBytes || 0,
          sizeMB: toMb(dbMeta.sizeBytes || 0),
        },
        disk: {
          mediaBytes: diskUsage.mediaBytes,
          mediaMB: toMb(diskUsage.mediaBytes),
          mediaFileCount: diskUsage.mediaFileCount,
          authBytes: diskUsage.authBytes,
          authMB: toMb(diskUsage.authBytes),
          cacheBytes: diskUsage.cacheBytes,
          cacheMB: toMb(diskUsage.cacheBytes),
          logBytes: diskUsage.logBytes,
          logMB: toMb(diskUsage.logBytes),
          backupBytes: diskUsage.backupBytes || 0,
          backupMB: toMb(diskUsage.backupBytes || 0),
          geoCacheBytes: diskUsage.geoCacheBytes || 0,
          geoCacheMB: toMb(diskUsage.geoCacheBytes || 0),
          totalBytes: totalDiskBytes,
          totalMB: toMb(totalDiskBytes),
        },
        memoryUsageMB: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
          heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
        },
        summary,
        dailyChart,
        queues: queueStats,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getSettings(req, res) {
  try {
    return res.json({
      success: true,
      data: db.getAllGatewaySettings(),
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function updateSettings(req, res) {
  try {
    const body = req.body || {};
    const patch = {};

    if (body.queue_min_delay_ms !== undefined) {
      const min = Number(body.queue_min_delay_ms);
      if (!Number.isFinite(min) || min < 0) {
        return res.status(400).json({ success: false, error: 'queue_min_delay_ms tidak valid' });
      }
      if (body.queue_max_delay_ms === undefined) {
        const existingMax = Number(db.getGatewaySetting('queue_max_delay_ms', '5500'));
        if (Number.isFinite(existingMax) && Math.floor(min) > existingMax) {
          return res.status(400).json({
            success: false,
            error: `queue_min_delay_ms tidak boleh lebih besar dari queue_max_delay_ms (${existingMax} ms)`,
          });
        }
      }
      patch.queue_min_delay_ms = String(Math.floor(min));
    }

    if (body.queue_max_delay_ms !== undefined) {
      const max = Number(body.queue_max_delay_ms);
      const minVal = Number(
        patch.queue_min_delay_ms ?? db.getGatewaySetting('queue_min_delay_ms', '2500')
      );
      if (!Number.isFinite(max) || max < minVal) {
        return res.status(400).json({
          success: false,
          error: 'queue_max_delay_ms harus lebih besar atau sama dengan queue_min_delay_ms',
        });
      }
      patch.queue_max_delay_ms = String(Math.floor(max));
    }

    if (body.log_retention_days !== undefined) {
      const days = Number(body.log_retention_days);
      if (!Number.isFinite(days) || days < 1) {
        return res.status(400).json({ success: false, error: 'log_retention_days minimal 1 hari' });
      }
      patch.log_retention_days = String(Math.floor(days));
    }

    if (body.auto_prune_enabled !== undefined) {
      patch.auto_prune_enabled =
        db.parseStrictBoolean(body.auto_prune_enabled, false) === true ? 'true' : 'false';
    }

    if (body.typing_simulation_enabled !== undefined) {
      patch.typing_simulation_enabled =
        db.parseStrictBoolean(body.typing_simulation_enabled, true) === true ? 'true' : 'false';
    }

    if (body.quiet_hours_enabled !== undefined) {
      patch.quiet_hours_enabled =
        db.parseStrictBoolean(body.quiet_hours_enabled, false) === true ? 'true' : 'false';
    }

    const hhmmPattern = /^([01]\d|2[0-3]):([0-5]\d)$/;
    if (body.quiet_hours_start !== undefined) {
      const val = String(body.quiet_hours_start).trim();
      if (!hhmmPattern.test(val)) {
        return res.status(400).json({ success: false, error: 'Format quiet_hours_start wajib HH:MM (mis. 21:00)' });
      }
      patch.quiet_hours_start = val;
    }

    if (body.quiet_hours_end !== undefined) {
      const val = String(body.quiet_hours_end).trim();
      if (!hhmmPattern.test(val)) {
        return res.status(400).json({ success: false, error: 'Format quiet_hours_end wajib HH:MM (mis. 07:00)' });
      }
      patch.quiet_hours_end = val;
    }

    if (body.batch_cooldown_every !== undefined) {
      const n = Number(body.batch_cooldown_every);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(400).json({ success: false, error: 'batch_cooldown_every tidak valid' });
      }
      patch.batch_cooldown_every = String(Math.floor(n));
    }

    if (body.batch_cooldown_ms !== undefined) {
      const ms = Number(body.batch_cooldown_ms);
      if (!Number.isFinite(ms) || ms < 0) {
        return res.status(400).json({ success: false, error: 'batch_cooldown_ms tidak valid' });
      }
      patch.batch_cooldown_ms = String(Math.floor(ms));
    }

    if (body.auto_optout_enabled !== undefined) {
      patch.auto_optout_enabled =
        db.parseStrictBoolean(body.auto_optout_enabled, true) === true ? 'true' : 'false';
    }

    if (body.global_optout_enabled !== undefined) {
      patch.global_optout_enabled =
        db.parseStrictBoolean(body.global_optout_enabled, false) === true ? 'true' : 'false';
    }

    if (body.auto_optout_keywords !== undefined) {
      patch.auto_optout_keywords = String(body.auto_optout_keywords)
        .split(',')
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean)
        .join(',');
    }

    if (body.auto_optout_resubscribe_keywords !== undefined) {
      patch.auto_optout_resubscribe_keywords = String(body.auto_optout_resubscribe_keywords)
        .split(',')
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean)
        .join(',');
    }

    if (body.auto_optout_reply !== undefined) {
      patch.auto_optout_reply = String(body.auto_optout_reply || '').trim().slice(0, 1000);
    }

    if (body.auto_resubscribe_reply !== undefined) {
      patch.auto_resubscribe_reply = String(body.auto_resubscribe_reply || '').trim().slice(0, 1000);
    }

    if (body.human_handoff_minutes !== undefined) {
      const hm = Number(body.human_handoff_minutes);
      if (!Number.isFinite(hm) || hm < 1 || hm > 10080) {
        return res.status(400).json({ success: false, error: 'human_handoff_minutes harus 1 hingga 10080 menit' });
      }
      patch.human_handoff_minutes = String(Math.floor(hm));
    }

    if (body.human_handoff_on_manual_reply !== undefined) {
      patch.human_handoff_on_manual_reply =
        db.parseStrictBoolean(body.human_handoff_on_manual_reply, false) === true ? 'true' : 'false';
    }

    if (body.auto_backup_enabled !== undefined) {
      patch.auto_backup_enabled = db.parseStrictBoolean(body.auto_backup_enabled, false) === true ? 'true' : 'false';
    }

    if (body.auto_backup_interval_hours !== undefined) {
      const bh = Number(body.auto_backup_interval_hours);
      if (!Number.isFinite(bh) || bh < 1 || bh > 720) {
        return res.status(400).json({ success: false, error: 'auto_backup_interval_hours harus 1 hingga 720 jam' });
      }
      patch.auto_backup_interval_hours = String(Math.floor(bh));
    }

    if (body.auto_backup_keep_count !== undefined) {
      const bk = Number(body.auto_backup_keep_count);
      if (!Number.isFinite(bk) || bk < 1 || bk > 365) {
        return res.status(400).json({ success: false, error: 'auto_backup_keep_count harus 1 hingga 365 file' });
      }
      patch.auto_backup_keep_count = String(Math.floor(bk));
    }

    if (body.auto_backup_encrypt !== undefined) {
      patch.auto_backup_encrypt = db.parseStrictBoolean(body.auto_backup_encrypt, false) === true ? 'true' : 'false';
    }

    if (body.ai_fallback_enabled !== undefined) {
      patch.ai_fallback_enabled = db.parseStrictBoolean(body.ai_fallback_enabled, false) === true ? 'true' : 'false';
    }

    if (body.ai_fallback_webhook_url !== undefined) {
      const cleanAiUrl = String(body.ai_fallback_webhook_url || '').trim();
      if (cleanAiUrl) {
        const aiUrlCheck = await WebhookService.validateResolvedUrl(cleanAiUrl);
        if (!aiUrlCheck.ok) {
          return res.status(400).json({
            success: false,
            error: `ai_fallback_webhook_url tidak valid / diblokir: ${aiUrlCheck.reason}`,
          });
        }
      }
      patch.ai_fallback_webhook_url = cleanAiUrl;
    }

    if (body.default_daily_limit !== undefined) {
      const lim = Number(body.default_daily_limit);
      if (!Number.isFinite(lim) || lim < 0) {
        return res.status(400).json({ success: false, error: 'default_daily_limit minimal 0' });
      }
      patch.default_daily_limit = String(Math.floor(lim));
    }

    if (body.max_media_disk_mb !== undefined) {
      const mb = Number(body.max_media_disk_mb);
      if (!Number.isFinite(mb) || mb < 0) {
        return res.status(400).json({ success: false, error: 'max_media_disk_mb minimal 0 MB' });
      }
      patch.max_media_disk_mb = String(Math.floor(mb));
    }

    if (body.admin_alert_disk_mb !== undefined) {
      const amb = Number(body.admin_alert_disk_mb);
      if (!Number.isFinite(amb) || amb < 0) {
        return res.status(400).json({ success: false, error: 'admin_alert_disk_mb minimal 0 MB' });
      }
      patch.admin_alert_disk_mb = String(Math.floor(amb));
    }

    if (body.admin_alert_webhook_url !== undefined) {
      const cleanAlertUrl = String(body.admin_alert_webhook_url || '').trim();
      if (cleanAlertUrl) {
        const urlCheck = await WebhookService.validateResolvedUrl(cleanAlertUrl);
        if (!urlCheck.ok) {
          return res.status(400).json({
            success: false,
            error: `admin_alert_webhook_url tidak valid / diblokir: ${urlCheck.reason}`,
          });
        }
      }
      patch.admin_alert_webhook_url = cleanAlertUrl;
    }

    if (body.strict_media_magic !== undefined) {
      patch.strict_media_magic =
        db.parseStrictBoolean(body.strict_media_magic, false) === true ? 'true' : 'false';
    }

    if (body.allow_public_registration !== undefined) {
      patch.allow_public_registration =
        db.parseStrictBoolean(body.allow_public_registration, true) === true ? 'true' : 'false';
    }

    if (body.registration_default_can_create !== undefined) {
      patch.registration_default_can_create =
        db.parseStrictBoolean(body.registration_default_can_create, true) === true ? 'true' : 'false';
    }

    if (body.registration_default_max_sessions !== undefined) {
      const regQuota = Number(body.registration_default_max_sessions);
      if (!Number.isFinite(regQuota) || regQuota < 0) {
        return res.status(400).json({
          success: false,
          error: 'registration_default_max_sessions minimal 0',
        });
      }
      patch.registration_default_max_sessions = String(Math.floor(regQuota));
    }

    if (body.admin_alert_wa_number !== undefined) {
      const rawWa = String(body.admin_alert_wa_number || '').trim();
      if (!rawWa) {
        patch.admin_alert_wa_number = '';
      } else {
        let digits = rawWa.replace(/\D/g, '');
        if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
        if (digits.length < 8 || digits.length > 16) {
          return res.status(400).json({
            success: false,
            error: 'admin_alert_wa_number harus nomor WhatsApp valid (8-16 digit)',
          });
        }
        patch.admin_alert_wa_number = digits;
      }
    }

    if (body.admin_alert_wa_session_id !== undefined) {
      const waSid = String(body.admin_alert_wa_session_id || '').trim();
      if (waSid && !db.getSessionById(waSid)) {
        return res.status(404).json({
          success: false,
          error: `Sesi pengirim alert WhatsApp "${waSid}" tidak ditemukan`,
        });
      }
      patch.admin_alert_wa_session_id = waSid;
    }

    if (body.auto_backup_cron !== undefined) {
      const cronExpr = String(body.auto_backup_cron || '').trim();
      if (cronExpr) {
        const cronCheck = MessageComposer.validateCronExpression(cronExpr);
        if (!cronCheck.ok) {
          return res.status(400).json({
            success: false,
            error: `auto_backup_cron tidak valid: ${cronCheck.error}`,
          });
        }
      }
      patch.auto_backup_cron = cronExpr;
    }

    if (body.max_browser_rss_mb !== undefined) {
      const rssMb = Number(body.max_browser_rss_mb);
      if (!Number.isFinite(rssMb) || rssMb < 0 || rssMb > 65536) {
        return res.status(400).json({
          success: false,
          error: 'max_browser_rss_mb harus bernilai 0 hingga 65536 MB',
        });
      }
      patch.max_browser_rss_mb = String(Math.floor(rssMb));
    }

    if (body.chromium_cache_prune_enabled !== undefined) {
      patch.chromium_cache_prune_enabled =
        db.parseStrictBoolean(body.chromium_cache_prune_enabled, true) === true ? 'true' : 'false';
    }

    if (body.allow_insecure_tls_hosts !== undefined) {
      const tlsHostsCheck = validateInsecureTlsHostsSetting(body.allow_insecure_tls_hosts);
      if (!tlsHostsCheck.ok) {
        return res.status(400).json({ success: false, error: tlsHostsCheck.error });
      }
      patch.allow_insecure_tls_hosts = tlsHostsCheck.value;
    }

    if (body.allow_insecure_internal_tls !== undefined) {
      patch.allow_insecure_internal_tls =
        db.parseStrictBoolean(body.allow_insecure_internal_tls, false) === true ? 'true' : 'false';
    }

    const updated = db.setGatewaySettings(patch);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.settings_update',
      target: 'gateway_settings',
      detail: JSON.stringify(RealtimeBus.redactSettingsForSocket(patch)),
      ip_address: req.ip || null,
    });
    const safeSettings = RealtimeBus.redactSettingsForSocket(updated);
    const updatedKeys = Object.keys(patch);
    const registrationPolicyChanged = updatedKeys.some((k) =>
      ['allow_public_registration', 'registration_default_can_create', 'registration_default_max_sessions'].includes(k)
    );
    RealtimeBus.emitRealtime(
      'settings:changed',
      {
        updatedKeys: updatedKeys.map((k) =>
          ['admin_alert_webhook_secret', 'admin_alert_webhook_url', 'ai_fallback_webhook_url', 'admin_alert_wa_number'].includes(k)
            ? `${k}_configured`
            : k
        ),
        registrationPolicyChanged,
        settings: safeSettings,
      },
      { scope: 'master' }
    );

    return res.json({ success: true, data: updated });
  } catch (err) {
    return sendServerError(res, err);
  }
}

function auditCsvSafe(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

async function getAuditLogs(req, res) {
  try {
    const result = db.queryAuditLogs({
      q: req.query.q ? String(req.query.q).trim() : '',
      action: req.query.action ? String(req.query.action).trim() : undefined,
      actor: req.query.actor ? String(req.query.actor).trim() : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom).trim() : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo).trim() : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 40,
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

async function exportAuditLogsCsv(req, res) {
  try {
    const maxExportRows = Number(process.env.EXPORT_MAX_ROWS || 50000);
    const { total, maxRows, iterator } = db.iterateAuditLogsForExport({
      q: req.query.q ? String(req.query.q).trim() : '',
      action: req.query.action ? String(req.query.action).trim() : undefined,
      actor: req.query.actor ? String(req.query.actor).trim() : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom).trim() : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo).trim() : undefined,
      maxRows: maxExportRows,
    });
    const headers = ['id', 'created_at', 'actor', 'action', 'target', 'detail', 'ip_address'];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-logs.csv"');
    res.setHeader('X-Export-Total', String(total));
    res.setHeader('X-Export-Truncated', total > maxRows ? 'true' : 'false');
    await streamCsvExport(res, {
      iterator,
      headerLine: `\uFEFF${headers.map(auditCsvSafe).join(',')}\r\n`,
      formatBatch: (batch) => batch.map((row) => headers.map((h) => auditCsvSafe(row[h])).join(',')),
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.audit_export_csv',
      target: 'audit_logs',
      detail: `Ekspor log audit CSV (${total} baris tersedia)`,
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

async function pruneLogs(req, res) {
  try {
    const configuredDays = Number(db.getGatewaySetting('log_retention_days', '90'));
    const days = req.body?.days !== undefined ? Number(req.body.days) : configuredDays;
    if (!Number.isFinite(days) || days < 1) {
      return res.status(400).json({ success: false, error: 'Jumlah hari retensi minimal 1 hari' });
    }

    const result = db.pruneOldLogs(days);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.logs_prune',
      target: `${result.retentionDays} days`,
      detail: `Hapus ${result.messageLogsDeleted} msg, ${result.webhookLogsDeleted} webhook, ${result.auditLogsDeleted} audit`,
      ip_address: req.ip || null,
    });

    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function downloadBackup(req, res) {
  const requestedFormat = req.query?.format ? String(req.query.format).trim() : 'db';
  let targetFormat = 'db';
  try {
    targetFormat = BackupService.normalizeBackupFormat({ format: requestedFormat });
  } catch (fmtErr) {
    return res.status(fmtErr.statusCode || 400).json({
      success: false,
      error: sanitizeClientErrorMessage(fmtErr, 'Format backup tidak valid'),
    });
  }

  const uniqueId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpFile = path.join(os.tmpdir(), `wa-gateway-backup-${uniqueId}.${targetFormat}`);
  try {
    const exported = await BackupService.exportSnapshotToFile({ format: targetFormat, destPath: tmpFile });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_download',
      target: `gateway.${targetFormat}`,
      detail: `Format=${targetFormat}; sha256=${exported.sha256}; bytes=${exported.sizeBytes}`,
      ip_address: req.ip || null,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    if (exported.sha256) {
      res.setHeader('X-Backup-SHA256', exported.sha256);
    }
    return res.download(tmpFile, `wa-gateway-backup-${stamp}.${targetFormat}`, (err) => {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {}
      if (err && !res.headersSent) {
        sendServerError(res, err);
      }
    });
  } catch (err) {
    fs.rmSync(tmpFile, { force: true });
    return sendServerError(res, err);
  }
}

async function listBackups(req, res) {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const rows = db.listBackupHistory(limit).map((row) => ({
      ...row,
      file_available: BackupService.isBackupFileAvailable(row),
    }));
    return res.json({
      success: true,
      data: {
        backupDir: BackupService.resolveBackupDir(),
        backups: rows,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function runBackupNow(req, res) {
  try {
    const encrypt =
      req.body?.encrypt !== undefined ? db.parseStrictBoolean(req.body.encrypt, false) : null;
    const format = req.body?.format !== undefined ? String(req.body.format || '').trim() : null;
    const record = await BackupService.runBackup({
      triggerType: 'manual',
      createdBy: req.auth?.actor || 'admin',
      encrypt,
      format,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_run',
      target: record.filename,
      detail: `Backup tersimpan (${record.size_bytes} bytes, format=${record.format}, encrypted=${record.encrypted}, sha256=${String(record.sha256 || '').slice(0, 12)})`,
      ip_address: req.ip || null,
    });
    return res.status(201).json({ success: true, data: record });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: sanitizeClientErrorMessage(err) });
    }
    return sendServerError(res, err);
  }
}

async function getBackupManifest(req, res) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, error: 'ID backup tidak valid' });
    }
    const row = db.getBackupHistoryById(id);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Riwayat backup tidak ditemukan' });
    }
    return res.json({
      success: true,
      data: {
        id: row.id,
        filename: row.filename,
        format: row.format,
        size_bytes: row.size_bytes,
        encrypted: row.encrypted,
        sha256: row.sha256,
        schema_version: row.schema_version,
        app_version: row.app_version,
        trigger_type: row.trigger_type,
        created_by: row.created_by,
        created_at: row.created_at,
        file_available: BackupService.isBackupFileAvailable(row),
        manifest: row.manifest || null,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function prepareBackupImport(req, res) {
  const upload = req.backupUpload;
  if (!upload || !upload.filePath) {
    return res.status(400).json({ success: false, error: 'File backup tidak ditemukan dalam unggahan' });
  }
  try {
    const decryptionKey = upload.fields?.decryption_key
      ? String(upload.fields.decryption_key).trim()
      : null;
    const preview = await BackupService.prepareImport({
      stagedDir: upload.stagedDir,
      uploadedFilePath: upload.filePath,
      originalFilename: upload.originalFilename,
      uploadSha256: upload.sha256,
      uploadSizeBytes: upload.sizeBytes,
      decryptionKey,
      auth: req.auth,
    });
    db.createAuditLog({
      actor: req.auth?.actor || 'admin',
      action: 'backup.prepare',
      target: preview.originalFilename,
      detail: `Format=${preview.detectedFormat}; sha256=${preview.archiveSha256}; schema=${preview.schema?.candidateVersion || '-'}; bytes=${preview.archiveSizeBytes}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: preview });
  } catch (err) {
    await upload.cleanup?.().catch(() => {});
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: sanitizeClientErrorMessage(err) });
    }
    return res.status(400).json({ success: false, error: sanitizeClientErrorMessage(err, 'Gagal mempersiapkan impor backup') });
  }
}

function preserveAdminCookieSessionAfterDbSwap(req, res) {
  let sessionContinued = true;
  let requiresRelogin = false;
  if (req.auth?.type === 'user' && req.auth?.authChannel === 'cookie_user') {
    const targetAdmin = req.auth.username ? db.getUserByUsername(req.auth.username) : null;
    if (targetAdmin && targetAdmin.is_active && targetAdmin.role === 'admin') {
      const { token, jti, expiresInSeconds, expiresAt } = AuthService.signToken(targetAdmin);
      db.createAuthSession({
        jti,
        user_id: targetAdmin.id,
        ip_address: req.ip || null,
        user_agent: req.get('User-Agent') || null,
        expires_at: expiresAt,
      });
      setAuthCookie(req, res, token, expiresInSeconds);
    } else {
      sessionContinued = false;
      requiresRelogin = true;
    }
  }
  return { sessionContinued, requiresRelogin };
}

async function commitBackupImport(req, res) {
  const prepareToken = String(req.body?.prepare_token || req.body?.prepareToken || '').trim();
  const confirmText = String(req.body?.confirm_text || req.body?.confirmText || '').trim();
  const confirmFilename = String(req.body?.confirm_filename || req.body?.confirmFilename || '').trim();
  try {
    const result = await BackupService.commitPreparedImport({
      prepareToken,
      confirmText,
      confirmFilename,
      actor: req.auth?.actor || 'admin',
      auth: req.auth,
    });
    db.createAuditLog({
      actor: req.auth?.actor || 'admin',
      action: 'backup.import_commit',
      target: result.importedFrom,
      detail: `Format=${result.detectedFormat}; sha256=${result.candidateSha256}; schema=${result.schemaVersionAfter}; safety=${result.safetyBackup?.filename || '-'}`,
      ip_address: req.ip || null,
    });

    const sessionState = preserveAdminCookieSessionAfterDbSwap(req, res);
    RealtimeBus.emitRealtime('settings:changed', { action: 'database_restored', updatedKeys: ['database'] }, { scope: 'master' });
    RealtimeBus.scheduleMetricsEmit({ minIntervalMs: 100 });

    return res.json({
      success: true,
      data: {
        ...result,
        ...sessionState,
      },
    });
  } catch (err) {
    if (err.rollbackPerformed && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
      try {
        db.createAuditLog({
          actor: req.auth?.actor || 'admin',
          action: 'backup.import_rollback',
          target: err.safetyBackupFilename || 'gateway.db',
          detail: sanitizeClientErrorMessage(err, 'Rollback otomatis setelah kegagalan commit'),
          ip_address: req.ip || null,
        });
      } catch {
        // Ignore audit failure during degraded state
      }
    }
    const statusCode = err.statusCode || 400;
    return res.status(statusCode).json({
      success: false,
      error: sanitizeClientErrorMessage(err, 'Commit impor database gagal'),
      ...(err.rollbackPerformed !== undefined
        ? {
            rollbackPerformed: Boolean(err.rollbackPerformed),
            safetyBackupFilename: err.safetyBackupFilename || null,
          }
        : {}),
    });
  }
}

async function cancelBackupImport(req, res) {
  try {
    const result = await BackupService.cancelPreparedImport(req.params.prepareToken, req.auth);
    return res.json({ success: true, data: result });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: sanitizeClientErrorMessage(err) });
    }
    return res.status(400).json({ success: false, error: sanitizeClientErrorMessage(err, 'Gagal membatalkan sesi staging import') });
  }
}

async function restoreBackup(req, res) {
  try {
    const backupId = req.body?.backup_id !== undefined ? Number(req.body.backup_id) : null;
    const filename = req.body?.filename ? String(req.body.filename).trim() : null;
    const result = await BackupService.restoreFromBackup({
      backupId: Number.isInteger(backupId) && backupId > 0 ? backupId : null,
      filename,
      actor: req.auth?.actor || 'admin',
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_restore',
      target: result.restoredFrom,
      detail: `Restore selesai; pre-restore snapshot: ${result.preRestoreFilename || '-'}`,
      ip_address: req.ip || null,
    });
    const sessionState = preserveAdminCookieSessionAfterDbSwap(req, res);
    RealtimeBus.emitRealtime('settings:changed', { action: 'database_restored', updatedKeys: ['database'] }, { scope: 'master' });
    RealtimeBus.scheduleMetricsEmit({ minIntervalMs: 100 });
    return res.json({ success: true, data: { ...result, ...sessionState } });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: sanitizeClientErrorMessage(err) });
    }
    return res.status(400).json({ success: false, error: sanitizeClientErrorMessage(err, 'Restore backup gagal') });
  }
}

async function downloadBackupById(req, res) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, error: 'ID backup tidak valid' });
    }
    const { row, filePath } = await BackupService.getBackupDownloadInfo(id);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_download_by_id',
      target: row.filename,
      detail: `Backup #${id} (${row.size_bytes} bytes)`,
      ip_address: req.ip || null,
    });
    if (row.sha256) {
      res.setHeader('X-Backup-SHA256', row.sha256);
    }
    return res.download(filePath, row.filename);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    return sendServerError(res, err);
  }
}

async function deleteBackupRecord(req, res) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, error: 'ID backup tidak valid' });
    }
    const existing = db.getBackupHistoryById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Riwayat backup tidak ditemukan' });
    }
    const deleted = await BackupService.deleteBackupRecordAndFile(id);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_delete',
      target: existing.filename,
      detail: `Hapus riwayat & file backup #${id}`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: { deleted: Boolean(deleted), id } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function vacuumDatabase(req, res) {
  try {
    const result = db.vacuumDatabase();
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.database_vacuum',
      target: 'gateway.db',
      detail: `Hemat ${result.freedBytes || 0} bytes`,
      ip_address: req.ip || null,
    });
    RealtimeBus.scheduleMetricsEmit({ minIntervalMs: 100 });
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function pruneSystemCaches(req, res) {
  try {
    const result = await mediaStore.pruneChromiumAndGeoCachesAsync({
      wwebjsMaxAgeDays: req.body?.wwebjsMaxAgeDays,
      geoMaxAgeDays: req.body?.geoMaxAgeDays,
    });
    mediaStore.invalidateDiskMetricsCache();
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.cache_prune',
      target: 'chromium_geo_cache',
      detail: `Hapus ${result.removedFiles || 0} file cache (${result.freedBytes || 0} bytes)`,
      ip_address: req.ip || null,
    });
    RealtimeBus.scheduleMetricsEmit({ minIntervalMs: 100 });
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function resetWebhookCircuits(req, res) {
  try {
    const result = WebhookService.resetAllCircuits();
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.webhooks_reset_circuits',
      target: 'circuit_breaker',
      detail: `Reset ${result.cleared || 0} circuit state`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listGatewayLogFiles(req, res) {
  try {
    const logDir = resolveLoggerDir();
    let entries = [];
    try {
      entries = await fs.promises.readdir(logDir, { withFileTypes: true });
    } catch {
      return res.json({ success: true, data: { logDir, files: [] } });
    }
    const files = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^[a-zA-Z0-9._-]+\.(?:log|txt)$/.test(entry.name)) continue;
      const fullPath = path.join(logDir, entry.name);
      try {
        const st = await fs.promises.stat(fullPath);
        files.push({
          filename: entry.name,
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString(),
        });
      } catch {}
    }
    files.sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : -1));
    return res.json({ success: true, data: { logDir, files } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function downloadGatewayLogFile(req, res) {
  try {
    const rawName = String(req.params.filename || '').trim();
    const safeName = path.basename(rawName);
    if (!safeName || safeName !== rawName || !/^[a-zA-Z0-9._-]+\.(?:log|txt)$/.test(safeName)) {
      return res.status(400).json({ success: false, error: 'Nama file log tidak valid' });
    }
    const logDir = path.resolve(resolveLoggerDir());
    const targetPath = path.resolve(logDir, safeName);
    if (!targetPath.startsWith(`${logDir}${path.sep}`)) {
      return res.status(403).json({ success: false, error: 'Akses path log ditolak' });
    }
    try {
      await fs.promises.access(targetPath, fs.constants.R_OK);
    } catch {
      return res.status(404).json({ success: false, error: 'File log tidak ditemukan' });
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.log_file_download',
      target: safeName,
      ip_address: req.ip || null,
    });
    return res.download(targetPath, safeName);
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function listGlobalBlocklist(req, res) {
  try {
    const result = db.listGlobalBlocklist({
      q: req.query.q ? String(req.query.q).trim() : '',
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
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

async function addGlobalBlocklistEntry(req, res) {
  try {
    const phone = String(req.body?.phone_number || req.body?.phone || '').trim();
    if (!phone) {
      return res.status(400).json({ success: false, error: 'phone_number wajib diisi' });
    }
    const row = db.addGlobalBlocklist({
      phone_number: phone,
      reason: req.body?.reason ? String(req.body.reason).trim() : null,
      source: 'manual',
      created_by_user_id: req.auth?.userId || null,
    });
    if (!row) {
      return res.status(400).json({ success: false, error: 'Nomor blocklist tidak valid' });
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.blocklist_add',
      target: row.phone_number,
      detail: row.reason || 'Ditambahkan secara manual',
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { kind: 'global_blocklist', action: 'blocked', count: 1 },
      { scope: 'master' }
    );
    return res.status(201).json({ success: true, data: row });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function removeGlobalBlocklistEntry(req, res) {
  try {
    const target = String(req.params.target || '').trim();
    if (!target) {
      return res.status(400).json({ success: false, error: 'Target blocklist wajib diisi' });
    }
    const deleted = db.removeGlobalBlocklist(target);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Nomor tidak ditemukan di Global Blocklist' });
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.blocklist_remove',
      target,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { kind: 'global_blocklist', action: 'unblocked', count: 1 },
      { scope: 'master' }
    );
    return res.json({ success: true, data: { deleted: true } });
  } catch (err) {
    return sendServerError(res, err);
  }
}

function getOpenApiSpec(req, res) {
  const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
  return res.json(buildOpenApiSpec(origin));
}

function getPostmanCollection(req, res) {
  const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
  return res.json(buildPostmanCollection(origin));
}

async function getTlsHostsOverview(req, res) {
  try {
    const dbHosts = extractSafeTlsHostTokens(db.getGatewaySetting('allow_insecure_tls_hosts', ''));
    const envHosts = extractSafeTlsHostTokens(process.env.ALLOW_INSECURE_TLS_HOSTS || '');
    const effectiveHosts = Array.from(new Set([...envHosts, ...dbHosts]));
    const allowAllInternalEnv = String(process.env.ALLOW_INSECURE_INTERNAL_TLS || '').toLowerCase() === 'true';
    const allowAllInternalDb =
      String(db.getGatewaySetting('allow_insecure_internal_tls', 'false')).toLowerCase() === 'true';
    const trustSystemEnv = String(process.env.TRUST_SYSTEM_CA ?? '').trim().toLowerCase();
    const trustSystemCa = trustSystemEnv !== 'false' && trustSystemEnv !== '0';
    const customCaConfigured = Boolean(String(process.env.CUSTOM_CA_CERT_PATH || '').trim());

    return res.json({
      success: true,
      data: {
        envHosts,
        dbHosts,
        effectiveHosts,
        allowAllInternalEnv,
        allowAllInternalDb,
        trustSystemCa,
        customCaConfigured,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function probeTlsHostCertificate(req, res) {
  try {
    const rawInput = String(req.body?.host || '').trim();
    if (!rawInput) {
      return res.status(400).json({ success: false, error: 'Parameter host/IP wajib diisi' });
    }
    const normalizedInput = rawInput.includes(',') || rawInput.includes(';') ? '' : rawInput;
    const hostCheck = validateInsecureTlsHostsSetting(normalizedInput);
    if (!hostCheck.ok || !hostCheck.value) {
      return res.status(400).json({
        success: false,
        error: hostCheck.error || 'Masukkan satu host/IP LAN privat yang valid (mis. 192.168.25.16)',
      });
    }

    const canonicalHost = hostCheck.value;
    const httpsUrl = `https://${canonicalHost}/`;
    const parsedUrl = new URL(httpsUrl);
    const ssrf = await WebhookService.validateResolvedUrl(httpsUrl, { blockPrivate: false });
    if (!ssrf.ok || !ssrf.resolvedRecord?.address) {
      return res.status(400).json({
        success: false,
        error: ssrf.reason || 'Host/IP tidak dapat di-resolve',
      });
    }

    const resolvedIp = String(ssrf.resolvedRecord.address);
    if (!WebhookService.isPrivateInternalIp(resolvedIp)) {
      return res.status(400).json({
        success: false,
        error: `Uji TLS hanya diizinkan untuk host/IP LAN privat (hasil resolve: ${resolvedIp})`,
      });
    }

    const cleanHostName = WebhookService._normalizeHostToken(parsedUrl.hostname);
    const trustCtx = WebhookService._getTlsTrustContext();
    const strictRes = await probeTlsSocket({
      host: cleanHostName,
      port: parsedUrl.port ? Number(parsedUrl.port) : 443,
      resolvedIp,
      family: ssrf.resolvedRecord.family || 4,
      rejectUnauthorized: true,
      secureContext: trustCtx?.secureContext || null,
    });

    const allowlistedInConfig = WebhookService._isInsecureTlsAllowedForTarget(parsedUrl, ssrf.resolvedRecord);
    if (strictRes.connected && strictRes.authorized) {
      return res.json({
        success: true,
        data: {
          host: canonicalHost,
          resolvedIp,
          reachable: true,
          trustedByCa: true,
          allowlistedInConfig,
          subject: strictRes.subject,
          issuer: strictRes.issuer,
          subjectAltName: strictRes.subjectAltName,
          validFrom: strictRes.validFrom,
          validTo: strictRes.validTo,
          errorCode: null,
          errorMessage: null,
        },
      });
    }

    const errProbe = { code: strictRes.errorCode, message: strictRes.errorMessage };
    const isCertErr = WebhookService.isTlsCertificateError(errProbe);
    let certMeta = null;
    if (isCertErr) {
      certMeta = await probeTlsSocket({
        host: cleanHostName,
        port: parsedUrl.port ? Number(parsedUrl.port) : 443,
        resolvedIp,
        family: ssrf.resolvedRecord.family || 4,
        rejectUnauthorized: false,
        secureContext: null,
      });
    }

    return res.json({
      success: true,
      data: {
        host: canonicalHost,
        resolvedIp,
        reachable: isCertErr,
        trustedByCa: false,
        allowlistedInConfig,
        subject: certMeta?.subject || null,
        issuer: certMeta?.issuer || null,
        subjectAltName: certMeta?.subjectAltName || null,
        validFrom: certMeta?.validFrom || null,
        validTo: certMeta?.validTo || null,
        errorCode: strictRes.errorCode || 'TLS_ERROR',
        errorMessage: strictRes.errorMessage || 'Verifikasi sertifikat TLS gagal',
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  getMetrics,
  getSettings,
  updateSettings,
  getAuditLogs,
  exportAuditLogsCsv,
  pruneLogs,
  downloadBackup,
  listBackups,
  runBackupNow,
  getBackupManifest,
  prepareBackupImport,
  commitBackupImport,
  cancelBackupImport,
  restoreBackup,
  downloadBackupById,
  deleteBackupRecord,
  vacuumDatabase,
  pruneSystemCaches,
  resetWebhookCircuits,
  listGatewayLogFiles,
  downloadGatewayLogFile,
  getOpenApiSpec,
  getPostmanCollection,
  listGlobalBlocklist,
  addGlobalBlocklistEntry,
  removeGlobalBlocklistEntry,
  getTlsHostsOverview,
  probeTlsHostCertificate,
};
