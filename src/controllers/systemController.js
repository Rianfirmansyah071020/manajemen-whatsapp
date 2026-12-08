const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/db');
const { getRedisStatus } = require('../config/redis');
const QueueService = require('../services/QueueService');
const SessionManager = require('../services/SessionManager');
const WebhookService = require('../services/WebhookService');
const BackupService = require('../services/BackupService');
const mediaStore = require('../utils/mediaStore');
const { streamCsvExport } = require('../utils/csvStream');
const { buildOpenApiSpec, buildPostmanCollection } = require('../utils/openapiSpec');
const { sendServerError } = require('../utils/errorSanitizer');

async function getMetrics(req, res) {
  try {
    const mem = process.memoryUsage();
    const summary = db.getGatewaySummaryStats();
    const queueStats = await QueueService.getStats();
    const dbMeta = db.getDbStatsMeta();
    const dailyChart = db.getDailyMessageMetrics(7);
    const diskUsage = mediaStore.getGatewayDiskMetrics();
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

    const updated = db.setGatewaySettings(patch);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.settings_update',
      target: 'gateway_settings',
      detail: JSON.stringify(patch),
      ip_address: req.ip || null,
    });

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
  const uniqueId = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpFile = path.join(os.tmpdir(), `wa-gateway-backup-${uniqueId}.db`);
  try {
    await db.backupDatabase(tmpFile);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_download',
      target: 'gateway.db',
      ip_address: req.ip || null,
    });
    const stamp = new Date().toISOString().slice(0, 10);
    return res.download(tmpFile, `wa-gateway-backup-${stamp}.db`, (err) => {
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
    const rows = db.listBackupHistory(limit);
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
    const record = await BackupService.runBackup({
      triggerType: 'manual',
      createdBy: req.auth?.actor || 'admin',
      encrypt,
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'system.backup_run',
      target: record.filename,
      detail: `Backup tersimpan (${record.size_bytes} bytes, encrypted=${record.encrypted})`,
      ip_address: req.ip || null,
    });
    return res.status(201).json({ success: true, data: record });
  } catch (err) {
    return sendServerError(res, err);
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
    return res.json({ success: true, data: result });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    return res.status(400).json({ success: false, error: err.message });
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
  restoreBackup,
  getOpenApiSpec,
  getPostmanCollection,
  listGlobalBlocklist,
  addGlobalBlocklistEntry,
  removeGlobalBlocklistEntry,
};
