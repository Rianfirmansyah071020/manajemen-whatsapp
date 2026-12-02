const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const db = require('../config/db');
const { getRedisStatus } = require('../config/redis');
const QueueService = require('../services/QueueService');
const SessionManager = require('../services/SessionManager');
const { streamCsvExport } = require('../utils/csvStream');
const { sendServerError } = require('../utils/errorSanitizer');

async function getMetrics(req, res) {
  try {
    const mem = process.memoryUsage();
    const summary = db.getGatewaySummaryStats();
    const queueStats = await QueueService.getStats();
    const dbMeta = db.getDbStatsMeta();
    const dailyChart = db.getDailyMessageMetrics(7);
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
          sizeMB: Number(((dbMeta.sizeBytes || 0) / (1024 * 1024)).toFixed(2)),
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

    if (body.auto_optout_keywords !== undefined) {
      patch.auto_optout_keywords = String(body.auto_optout_keywords)
        .split(',')
        .map((k) => k.trim().toUpperCase())
        .filter(Boolean)
        .join(',');
    }

    if (body.default_daily_limit !== undefined) {
      const lim = Number(body.default_daily_limit);
      if (!Number.isFinite(lim) || lim < 0) {
        return res.status(400).json({ success: false, error: 'default_daily_limit minimal 0' });
      }
      patch.default_daily_limit = String(Math.floor(lim));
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

function getOpenApiSpec(req, res) {
  const origin = `${req.protocol}://${req.get('host') || 'localhost:3000'}`;
  const jsonReq = (schema, required = true) => ({
    required,
    content: { 'application/json': { schema } },
  });
  const statusRes = (code = 200, description = 'Berhasil', extra = {}) => ({
    [code]: {
      description,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              success: { type: 'boolean', example: true },
              data: { type: 'object', additionalProperties: true },
            },
          },
        },
      },
    },
    400: { description: 'Permintaan atau parameter tidak valid' },
    401: { description: 'Autentikasi diperlukan atau tidak valid' },
    403: { description: 'Akses ditolak (RBAC / scope / Origin)' },
    404: { description: 'Resource tidak ditemukan' },
    429: { description: 'Melebihi batas laju permintaan atau kuota harian' },
    ...extra,
  });
  const okRes = (description = 'Berhasil', extra = {}) => statusRes(200, description, extra);
  const createdRes = (description = 'Created', extra = {}) => statusRes(201, description, extra);
  const acceptedRes = (description = 'Queued / Accepted', extra = {}) => statusRes(202, description, extra);
  const csvRes = (description = 'Ekspor CSV UTF-8 BOM') => ({
    200: { description, content: { 'text/csv': { schema: { type: 'string' } } } },
    401: { description: 'Autentikasi diperlukan' },
    403: { description: 'Akses ditolak' },
  });
  const binRes = (description = 'Unduhan binary', contentType = 'application/octet-stream') => ({
    200: {
      description,
      content: { [contentType]: { schema: { type: 'string', format: 'binary' } } },
    },
    401: { description: 'Autentikasi diperlukan' },
    404: { description: 'Berkas tidak ditemukan' },
  });
  const qStr = (name, description) => ({ name, in: 'query', schema: { type: 'string' }, description });
  const qInt = (name, description, defaultVal) => ({
    name,
    in: 'query',
    schema: { type: 'integer', default: defaultVal },
    description,
  });
  const qBool = (name, description) => ({ name, in: 'query', schema: { type: 'boolean' }, description });
  const pagedParams = (extra = []) => [
    ...extra,
    qInt('page', 'Nomor halaman (mulai 1)', 1),
    qInt('limit', 'Jumlah data per halaman', 25),
  ];
  const sidParam = { name: 'sessionId', in: 'path', required: true, schema: { type: 'string' } };
  const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'integer', minimum: 1 } });

  return res.json({
    openapi: '3.0.3',
    info: {
      title: 'wa-multi-gateway REST API',
      version: '1.2.0',
      description:
        'Gateway WhatsApp Multi-Akun terisolasi per sesi dengan antrean anti-ban, Live Inbox, manajemen kontak/segmen, scheduler campaign, scoped API keys, dan webhook HMAC-SHA256.',
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        CookieAuth: { type: 'apiKey', in: 'cookie', name: 'wa_gw_token' },
      },
      schemas: {
        MediaItem: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'URL HTTPS/HTTP publik atau ref local://...' },
            mediaBase64: { type: 'string', description: 'Data base64 (tanpa/dengan prefix data URI)' },
            mimetype: { type: 'string', example: 'image/jpeg' },
            filename: { type: 'string', example: 'lampiran.jpg' },
            caption: { type: 'string' },
          },
        },
        SendMessageRequest: {
          type: 'object',
          required: ['to'],
          properties: {
            session_id: { type: 'string', example: 'cs-utama' },
            to: { type: 'string', example: '6281234567890' },
            message: { type: 'string' },
            mediaUrl: { type: 'string' },
            mediaBase64: { type: 'string' },
            mimetype: { type: 'string' },
            filename: { type: 'string' },
            caption: { type: 'string' },
            mediaItems: { type: 'array', items: { $ref: '#/components/schemas/MediaItem' } },
            template_id: { type: 'integer' },
            variables: { type: 'object', additionalProperties: true },
            compose: { type: 'boolean' },
            forceQueue: { type: 'boolean' },
            simulateTyping: { type: 'boolean' },
            delayMs: { type: 'integer', minimum: 0, maximum: 600000 },
            quotedMessageId: { type: 'string' },
            mentions: { type: 'array', items: { type: 'string' } },
            sendSeen: { type: 'boolean' },
            sendAudioAsVoice: { type: 'boolean' },
            sendMediaAsDocument: { type: 'boolean' },
            sendMediaAsSticker: { type: 'boolean' },
            idempotency_key: { type: 'string' },
            contact: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                phone: { type: 'string' },
                vcard: { type: 'string' },
              },
            },
            location: {
              type: 'object',
              properties: {
                latitude: { type: 'number' },
                longitude: { type: 'number' },
                name: { type: 'string' },
                address: { type: 'string' },
              },
            },
            poll: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 12 },
                allowMultipleAnswers: { type: 'boolean' },
              },
            },
          },
        },
        BulkSendRequest: {
          type: 'object',
          properties: {
            session_id: { type: 'string' },
            recipients: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } },
            tag_id: { type: 'integer' },
            contact_ids: { type: 'array', items: { type: 'integer' } },
            message: { type: 'string' },
            template_id: { type: 'integer' },
            variants: { type: 'array', items: { type: 'string' } },
            mediaItems: { type: 'array', items: { $ref: '#/components/schemas/MediaItem' } },
            forceQueue: { type: 'boolean' },
            simulateTyping: { type: 'boolean' },
            delayMs: { type: 'integer', minimum: 0, maximum: 600000 },
            respectQuietHours: { type: 'boolean' },
          },
        },
        ScheduleRequest: {
          type: 'object',
          required: ['session_id', 'target_number', 'scheduled_at'],
          properties: {
            session_id: { type: 'string' },
            target_number: { type: 'string' },
            content: { type: 'string' },
            scheduled_at: { type: 'string', format: 'date-time' },
            mediaItems: { type: 'array', items: { $ref: '#/components/schemas/MediaItem' } },
          },
        },
      },
    },
    security: [{ ApiKeyAuth: [] }, { BearerAuth: [] }, { CookieAuth: [] }],
    paths: {
      '/livez': {
        get: { summary: 'Liveness probe Kubernetes/container', security: [], responses: okRes('Alive') },
      },
      '/api/livez': {
        get: { summary: 'Liveness probe alias (/api)', security: [], responses: okRes('Alive') },
      },
      '/readyz': {
        get: { summary: 'Readiness probe SQLite & Redis/BullMQ', security: [], responses: okRes('Ready') },
      },
      '/api/readyz': {
        get: { summary: 'Readiness probe alias (/api)', security: [], responses: okRes('Ready') },
      },
      '/metrics': {
        get: { summary: 'Prometheus text metrics endpoint', responses: binRes('Prometheus exposition metrics', 'text/plain') },
      },
      '/api/health': {
        get: { summary: 'Health & readiness check', security: [], responses: okRes('Status gateway') },
      },
      '/api/docs/openapi.json': {
        get: { summary: 'Spesifikasi OpenAPI 3.0.3 (JSON)', security: [], responses: okRes('OpenAPI Spec') },
      },
      '/api/auth/login': {
        post: {
          summary: 'Login user konsol dan terbitkan cookie JWT HttpOnly',
          security: [],
          requestBody: jsonReq({
            type: 'object',
            required: ['username', 'password'],
            properties: { username: { type: 'string' }, password: { type: 'string' } },
          }),
          responses: okRes('Authenticated'),
        },
      },
      '/api/auth/register': {
        post: {
          summary: 'Registrasi akun baru (jika diaktifkan)',
          security: [],
          requestBody: jsonReq({
            type: 'object',
            required: ['full_name', 'username', 'password'],
            properties: {
              full_name: { type: 'string' },
              username: { type: 'string' },
              password: { type: 'string' },
              confirmPassword: { type: 'string' },
            },
          }),
          responses: { 201: { description: 'Registered' }, 400: { description: 'Input tidak valid' }, 403: { description: 'Registrasi ditutup' }, 409: { description: 'Username terdaftar' } },
        },
      },
      '/api/auth/logout': {
        post: { summary: 'Logout sesi perangkat saat ini (atau all=true)', security: [], responses: okRes('Logged out') },
      },
      '/api/auth/logout-all': {
        post: { summary: 'Cabut seluruh sesi perangkat akun aktif saat ini', responses: okRes('Logged out everywhere') },
      },
      '/api/auth/status': {
        get: { summary: 'Cek status autentikasi & registrasi', security: [], responses: okRes('Auth status') },
      },
      '/api/auth/me': {
        get: { summary: 'Profil autentikasi aktif saat ini', responses: okRes('Current auth profile') },
      },
      '/api/auth/profile': {
        patch: {
          summary: 'Perbarui nama lengkap profil pengguna aktif',
          requestBody: jsonReq({
            type: 'object',
            required: ['full_name'],
            properties: { full_name: { type: 'string', minLength: 2, maxLength: 100 } },
          }),
          responses: okRes('Profile updated'),
        },
      },
      '/api/auth/sessions': {
        get: { summary: 'Daftar sesi perangkat aktif pengguna', responses: okRes('Active auth sessions') },
      },
      '/api/auth/sessions/{jti}': {
        delete: {
          summary: 'Cabut sesi perangkat tertentu berdasarkan JTI',
          parameters: [{ name: 'jti', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okRes('Session revoked'),
        },
      },
      '/api/auth/api-keys': {
        get: { summary: 'Daftar scoped API keys milik pengguna', responses: okRes('API keys list') },
        post: {
          summary: 'Buat scoped API key baru (opsional IP allowlist, scope & kadaluwarsa)',
          requestBody: jsonReq({
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string' },
              session_id: { type: 'string' },
              scopes: { type: 'array', items: { type: 'string' } },
              allowed_ips: { type: 'string' },
              expires_in_days: { type: 'integer' },
            },
          }),
          responses: createdRes('Created API key'),
        },
      },
      '/api/auth/api-keys/{keyId}': {
        delete: { summary: 'Cabut scoped API key', parameters: [idParam('keyId')], responses: okRes('Revoked') },
      },
      '/api/auth/change-password': {
        post: {
          summary: 'Ubah password akun sendiri dan cabut sesi perangkat lain',
          requestBody: jsonReq({
            type: 'object',
            required: ['currentPassword', 'newPassword'],
            properties: { currentPassword: { type: 'string' }, newPassword: { type: 'string', minLength: 6 } },
          }),
          responses: okRes('Password diperbarui'),
        },
      },
      '/api/sessions': {
        get: {
          summary: 'Daftar akun/sesi WhatsApp (paginasi)',
          parameters: pagedParams([qStr('category'), qStr('status'), qStr('search'), qBool('includeQr')]),
          responses: okRes('Paged sessions'),
        },
        post: {
          summary: 'Buat sesi WhatsApp baru',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'account_name'],
            properties: {
              session_id: { type: 'string' },
              account_name: { type: 'string' },
              category: { type: 'string' },
              webhook_url: { type: 'string' },
              webhook_secret: { type: 'string' },
              webhook_events: { type: 'array', items: { type: 'string' } },
              daily_limit: { type: 'integer' },
              hourly_limit: { type: 'integer' },
              queue_min_delay_ms: { type: 'integer' },
              queue_max_delay_ms: { type: 'integer' },
              autoStart: { type: 'boolean' },
            },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/sessions/{sessionId}': {
        get: { summary: 'Detail sesi WhatsApp', parameters: [sidParam], responses: okRes('Session detail') },
        patch: {
          summary: 'Perbarui konfigurasi/API key/webhook secret/jeda per sesi',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            properties: {
              account_name: { type: 'string' },
              category: { type: 'string' },
              webhook_url: { type: 'string', nullable: true },
              webhook_secret: { type: 'string', nullable: true },
              clear_webhook_secret: { type: 'boolean' },
              webhook_events: { type: 'array', items: { type: 'string' } },
              daily_limit: { type: 'integer' },
              hourly_limit: { type: 'integer' },
              queue_min_delay_ms: { type: 'integer', nullable: true },
              queue_max_delay_ms: { type: 'integer', nullable: true },
              quiet_hours_respect_override: { type: 'boolean', nullable: true },
              regenerateApiKey: { type: 'boolean' },
            },
          }),
          responses: okRes('Session updated'),
        },
        delete: { summary: 'Hapus sesi dan data autentikasi lokal', parameters: [sidParam], responses: okRes('Session deleted') },
      },
      '/api/sessions/{sessionId}/start': {
        post: { summary: 'Mulai/reconnect browser WhatsApp sesi', parameters: [sidParam], responses: okRes('Starting') },
      },
      '/api/sessions/{sessionId}/pairing-code': {
        post: {
          summary: 'Minta kode tautan 8-digit nomor telepon WhatsApp (tanpa QR)',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            required: ['phone_number'],
            properties: { phone_number: { type: 'string', example: '6281234567890' } },
          }),
          responses: okRes('Pairing code'),
        },
      },
      '/api/sessions/{sessionId}/sync-history': {
        post: {
          summary: 'Tarik riwayat pesan offline terbaru dari akun WhatsApp tersambung',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            properties: { chatLimit: { type: 'integer', default: 15 }, messagesPerChat: { type: 'integer', default: 20 } },
          }, false),
          responses: okRes('History synced'),
        },
      },
      '/api/sessions/{sessionId}/device-info': {
        get: { summary: 'Info perangkat WhatsApp (platform, baterai, versi WA Web)', parameters: [sidParam], responses: okRes('Device info') },
      },
      '/api/sessions/{sessionId}/logout': {
        post: { summary: 'Putus tautan WhatsApp Web & hapus kredensial lokal (owner/admin)', parameters: [sidParam], responses: okRes('Logged out') },
      },
      '/api/sessions/{sessionId}/qr': {
        get: { summary: 'Ambil status dan QR dataUrl sesi beserta countdown', parameters: [sidParam], responses: okRes('QR status') },
      },
      '/api/sessions/{sessionId}/access': {
        get: { summary: 'Daftar hak akses pengguna pada sesi', parameters: [sidParam], responses: okRes('Access list') },
        put: {
          summary: 'Tambah/ubah hak akses user pada sesi',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            required: ['user_id'],
            properties: { user_id: { type: 'integer' }, permission: { type: 'string', enum: ['owner', 'operator'] } },
          }),
          responses: okRes('Updated access'),
        },
      },
      '/api/sessions/{sessionId}/access/{userId}': {
        delete: {
          summary: 'Cabut akses user dari sesi',
          parameters: [sidParam, idParam('userId')],
          responses: okRes('Access removed'),
        },
      },
      '/api/sessions/{sessionId}/groups': {
        get: { summary: 'Daftar grup WhatsApp tersinkron', parameters: pagedParams([sidParam, qStr('q')]), responses: okRes('Paged groups') },
        delete: {
          summary: 'Hapus massal grup tersinkron',
          parameters: [sidParam],
          requestBody: jsonReq({ type: 'object', properties: { all: { type: 'boolean' }, groupIds: { type: 'array', items: { type: 'integer' } } } }, false),
          responses: okRes('Groups deleted'),
        },
      },
      '/api/sessions/{sessionId}/groups/sync': {
        post: { summary: 'Sinkron ulang daftar grup dari WhatsApp', parameters: [sidParam], responses: okRes('Groups synced') },
      },
      '/api/sessions/{sessionId}/groups/bulk-delete': {
        post: {
          summary: 'Hapus massal grup tersinkron',
          parameters: [sidParam],
          requestBody: jsonReq({ type: 'object', properties: { all: { type: 'boolean' }, groupIds: { type: 'array', items: { type: 'integer' } } } }),
          responses: okRes('Groups deleted'),
        },
      },
      '/api/sessions/{sessionId}/groups/{groupId}': {
        delete: {
          summary: 'Hapus satu grup tersinkron',
          parameters: [sidParam, { name: 'groupId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: okRes('Group deleted'),
        },
      },
      '/api/sessions/{sessionId}/webhook-test': {
        post: {
          summary: 'Kirim ping uji HMAC-SHA256 ke webhook sesi',
          parameters: [sidParam],
          requestBody: jsonReq({ type: 'object', properties: { webhook_url: { type: 'string' } } }, false),
          responses: okRes('Webhook tested'),
        },
      },
      '/api/sessions/{sessionId}/webhook-logs': {
        get: {
          summary: 'Riwayat pengiriman webhook sesi',
          parameters: pagedParams([sidParam, qBool('success'), qStr('event')]),
          responses: okRes('Webhook logs'),
        },
      },
      '/api/sessions/{sessionId}/webhook-logs/{logId}/retry': {
        post: {
          summary: 'Kirim ulang event webhook dari log',
          parameters: [sidParam, idParam('logId')],
          responses: okRes('Webhook retried'),
        },
      },
      '/api/sessions/{sessionId}/contacts': {
        get: {
          summary: 'Daftar buku kontak per sesi',
          parameters: pagedParams([sidParam, qStr('q'), qInt('tagId', 'Filter ID tag'), qBool('optedOut')]),
          responses: okRes('Paged contacts'),
        },
        post: {
          summary: 'Tambah atau perbarui kontak sesi',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            required: ['phone_number'],
            properties: {
              phone_number: { type: 'string' },
              name: { type: 'string' },
              notes: { type: 'string' },
              custom_fields: { type: 'object', additionalProperties: true },
              is_opted_out: { type: 'boolean' },
              tagIds: { type: 'array', items: { type: 'integer' } },
            },
          }),
          responses: createdRes('Upserted'),
        },
        delete: { summary: 'Hapus massal kontak sesi', parameters: [sidParam], responses: okRes('Deleted') },
      },
      '/api/sessions/{sessionId}/contacts/import-dry-run': {
        post: {
          summary: 'Simulasi/validasi dry-run CSV atau JSON kontak tanpa menyimpan ke database',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            properties: {
              csvText: { type: 'string' },
              rows: { type: 'array', items: { type: 'object' } },
            },
          }),
          responses: okRes('Dry-run diagnostics'),
        },
      },
      '/api/sessions/{sessionId}/contacts/import': {
        post: {
          summary: 'Impor kontak CSV/JSON',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            properties: {
              csvText: { type: 'string' },
              rows: { type: 'array', items: { type: 'object' } },
              tagId: { type: 'integer' },
              tagName: { type: 'string' },
            },
          }),
          responses: createdRes('Imported'),
        },
      },
      '/api/sessions/{sessionId}/contacts/export': {
        get: { summary: 'Ekspor buku kontak ke CSV UTF-8 BOM', parameters: [sidParam, qStr('q'), qInt('tagId'), qBool('optedOut')], responses: csvRes('CSV download') },
      },
      '/api/sessions/{sessionId}/contacts/sync': {
        post: { summary: 'Sinkronisasi kontak dari akun WhatsApp aktif', parameters: [sidParam], responses: okRes('Synced') },
      },
      '/api/sessions/{sessionId}/contacts/bulk-delete': {
        post: {
          summary: 'Hapus massal kontak sesi',
          parameters: [sidParam],
          requestBody: jsonReq({ type: 'object', properties: { contactIds: { type: 'array', items: { type: 'integer' } }, all: { type: 'boolean' } } }),
          responses: okRes('Deleted'),
        },
      },
      '/api/sessions/{sessionId}/contacts/bulk-action': {
        post: {
          summary: 'Aksi massal kontak (opt_out/opt_in/add_tag/remove_tag)',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            required: ['action', 'contactIds'],
            properties: {
              action: { type: 'string', enum: ['opt_out', 'opt_in', 'add_tag', 'remove_tag'] },
              contactIds: { type: 'array', items: { type: 'integer' } },
              tagId: { type: 'integer' },
            },
          }),
          responses: okRes('Updated'),
        },
      },
      '/api/sessions/{sessionId}/contacts/{contactId}': {
        patch: {
          summary: 'Perbarui data kontak',
          parameters: [sidParam, idParam('contactId')],
          requestBody: jsonReq({
            type: 'object',
            properties: {
              phone_number: { type: 'string' },
              name: { type: 'string' },
              notes: { type: 'string' },
              is_opted_out: { type: 'boolean' },
              tagIds: { type: 'array', items: { type: 'integer' } },
            },
          }),
          responses: okRes('Updated'),
        },
        delete: { summary: 'Hapus kontak', parameters: [sidParam, idParam('contactId')], responses: okRes('Deleted') },
      },
      '/api/sessions/{sessionId}/tags': {
        get: { summary: 'Daftar tag/label kontak sesi', parameters: [sidParam], responses: okRes('Tags') },
        post: {
          summary: 'Buat tag/label kontak baru',
          parameters: [sidParam],
          requestBody: jsonReq({
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string' }, color: { type: 'string', example: 'emerald' } },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/sessions/{sessionId}/tags/{tagId}': {
        patch: {
          summary: 'Ubah nama/warna tag kontak',
          parameters: [sidParam, idParam('tagId')],
          requestBody: jsonReq({
            type: 'object',
            properties: { name: { type: 'string' }, color: { type: 'string' } },
          }),
          responses: okRes('Tag updated'),
        },
        delete: { summary: 'Hapus tag kontak', parameters: [sidParam, idParam('tagId')], responses: okRes('Tag deleted') },
      },
      '/api/messages/send': {
        post: {
          summary: 'Kirim pesan tunggal / multi-media / kontak / lokasi / polling ke antrean sesi',
          requestBody: jsonReq({ $ref: '#/components/schemas/SendMessageRequest' }),
          responses: acceptedRes('Queued'),
        },
      },
      '/api/messages/send-bulk': {
        post: {
          summary: 'Kirim broadcast massal / multi-media (maks. 500 penerima per permintaan)',
          requestBody: jsonReq({ $ref: '#/components/schemas/BulkSendRequest' }),
          responses: acceptedRes('Queued'),
        },
      },
      '/api/messages/retry/{logId}': {
        post: { summary: 'Kirim ulang satu pesan gagal', parameters: [idParam('logId')], responses: acceptedRes('Queued') },
      },
      '/api/messages/logs/{logId}/cancel': {
        post: { summary: 'Batalkan satu pesan yang masih menunggu di antrean', parameters: [idParam('logId')], responses: okRes('Cancelled') },
      },
      '/api/messages/retry-bulk': {
        post: {
          summary: 'Kirim ulang massal pesan gagal (maks. 100 logId)',
          requestBody: jsonReq({
            type: 'object',
            properties: {
              logIds: { type: 'array', items: { type: 'integer' } },
              session_id: { type: 'string' },
            },
          }),
          responses: acceptedRes('Queued'),
        },
      },
      '/api/messages/react': {
        post: {
          summary: 'Kirim reaksi emoji ke pesan WhatsApp',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'waMessageId'],
            properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, emoji: { type: 'string', example: '👍' } },
          }),
          responses: okRes('Reacted'),
        },
      },
      '/api/messages/revoke': {
        post: {
          summary: 'Tarik/hapus pesan terkirim di WhatsApp',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'waMessageId'],
            properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, everyone: { type: 'boolean', default: true } },
          }),
          responses: okRes('Revoked'),
        },
      },
      '/api/messages/edit': {
        post: {
          summary: 'Edit isi pesan WhatsApp yang telah terkirim',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'waMessageId', 'content'],
            properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, content: { type: 'string' } },
          }),
          responses: okRes('Edited'),
        },
      },
      '/api/messages/forward': {
        post: {
          summary: 'Teruskan pesan WhatsApp ke nomor atau grup tujuan',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'waMessageId', 'to'],
            properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, to: { type: 'string' } },
          }),
          responses: okRes('Forwarded'),
        },
      },
      '/api/messages/media/{logId}': {
        get: {
          summary: 'Unduh/pratinjau lampiran media pesan',
          parameters: [idParam('logId'), qInt('index', 'Indeks lampiran (0..N)', 0)],
          responses: binRes('Media binary'),
        },
      },
      '/api/messages/logs': {
        get: {
          summary: 'Riwayat & audit pesan terpaginasi',
          parameters: pagedParams([qStr('session_id'), qStr('status'), qStr('direction'), qStr('q'), qStr('dateFrom'), qStr('dateTo')]),
          responses: okRes('Paged logs'),
        },
      },
      '/api/messages/logs/export': {
        get: {
          summary: 'Ekspor log pesan ke CSV UTF-8 BOM',
          parameters: [qStr('session_id'), qStr('status'), qStr('direction'), qStr('q'), qStr('dateFrom'), qStr('dateTo')],
          responses: csvRes('CSV download'),
        },
      },
      '/api/messages/conversations': {
        get: {
          summary: 'Daftar percakapan Live Inbox beserta unreadCount',
          parameters: pagedParams([qStr('session_id'), qStr('q'), qBool('unreadOnly')]),
          responses: okRes('Paged conversations'),
        },
      },
      '/api/messages/conversations/{peer}': {
        get: {
          summary: 'Riwayat chat dua arah untuk nomor/JID tertentu',
          parameters: [
            { name: 'peer', in: 'path', required: true, schema: { type: 'string' } },
            qStr('session_id'),
            qInt('limit', 'Jumlah pesan per load', 60),
            qInt('beforeId', 'Cursor log ID sebelumnya'),
          ],
          responses: okRes('Thread messages'),
        },
      },
      '/api/messages/inbox/read': {
        post: {
          summary: 'Tandai percakapan Live Inbox sebagai sudah dibaca (satu peer atau all=true)',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id'],
            properties: { session_id: { type: 'string' }, peer: { type: 'string' }, all: { type: 'boolean' }, lastReadLogId: { type: 'integer' } },
          }),
          responses: okRes('Marked read'),
        },
      },
      '/api/messages/inbox/unread': {
        get: { summary: 'Ringkasan jumlah percakapan belum dibaca per sesi', responses: okRes('Unread summary') },
      },
      '/api/messages/queues': {
        get: { summary: 'Statistik antrean pengiriman BullMQ/memori', parameters: [qStr('session_id')], responses: okRes('Queue stats') },
      },
      '/api/messages/queues/{sessionId}/jobs': {
        get: {
          summary: 'Daftar pesan yang masih menunggu di antrean sesi',
          parameters: pagedParams([sidParam]),
          responses: okRes('Queued jobs'),
        },
      },
      '/api/messages/queues/{sessionId}/pause': {
        post: { summary: 'Jeda antrean pengiriman sesi', parameters: [sidParam], responses: okRes('Paused') },
      },
      '/api/messages/queues/{sessionId}/resume': {
        post: { summary: 'Lanjutkan antrean pengiriman sesi', parameters: [sidParam], responses: okRes('Resumed') },
      },
      '/api/messages/queues/{sessionId}/drain': {
        post: { summary: 'Kosongkan & batalkan antrean pengiriman sesi', parameters: [sidParam], responses: okRes('Drained') },
      },
      '/api/messages/check-numbers': {
        post: {
          summary: 'Verifikasi nomor terdaftar di WhatsApp (1-50 nomor per cek)',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id'],
            properties: { session_id: { type: 'string' }, numbers: { type: 'array', items: { type: 'string' } }, to: { type: 'string' } },
          }),
          responses: okRes('Verification results'),
        },
      },
      '/api/templates': {
        get: { summary: 'Daftar template Spintax/variabel', parameters: pagedParams([qStr('session_id'), qStr('category'), qStr('q')]), responses: okRes('Paged templates') },
        post: {
          summary: 'Buat template pesan baru',
          requestBody: jsonReq({
            type: 'object',
            required: ['title', 'body'],
            properties: {
              title: { type: 'string' },
              category: { type: 'string' },
              body: { type: 'string' },
              session_id: { type: 'string' },
              is_shared: { type: 'boolean' },
              variants: { type: 'array', items: { type: 'string' } },
            },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/templates/preview': {
        post: {
          summary: 'Pratinjau render Spintax/variabel template',
          requestBody: jsonReq({
            type: 'object',
            properties: { body: { type: 'string' }, variants: { type: 'array', items: { type: 'string' } }, variables: { type: 'object' }, count: { type: 'integer' } },
          }),
          responses: okRes('Previews'),
        },
      },
      '/api/templates/{id}': {
        get: { summary: 'Detail satu template pesan', parameters: [idParam()], responses: okRes('Template detail') },
        put: {
          summary: 'Perbarui template pesan',
          parameters: [idParam()],
          requestBody: jsonReq({
            type: 'object',
            properties: { title: { type: 'string' }, category: { type: 'string' }, body: { type: 'string' }, session_id: { type: 'string', nullable: true }, is_shared: { type: 'boolean' } },
          }),
          responses: okRes('Updated'),
        },
        delete: { summary: 'Hapus template pesan', parameters: [idParam()], responses: okRes('Deleted') },
      },
      '/api/message-tokens': {
        get: {
          summary: 'Daftar kata kunci / token sisipan cepat',
          parameters: pagedParams([qStr('session_id'), qBool('include_global'), qStr('category'), qStr('q')]),
          responses: okRes('Paged message tokens'),
        },
        post: {
          summary: 'Buat kata kunci / token sisipan cepat baru',
          requestBody: jsonReq({
            type: 'object',
            required: ['label', 'token_text'],
            properties: {
              label: { type: 'string' },
              token_text: { type: 'string' },
              var_key: { type: 'string', nullable: true },
              default_value: { type: 'string', nullable: true },
              category: { type: 'string' },
              description: { type: 'string', nullable: true },
              session_id: { type: 'string', nullable: true },
              sort_order: { type: 'integer' },
              is_shared: { type: 'boolean' },
            },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/message-tokens/restore-defaults': {
        post: {
          summary: 'Pulihkan kata kunci / token bawaan sistem yang terhapus (Admin)',
          responses: okRes('Restored default tokens'),
        },
      },
      '/api/message-tokens/{id}': {
        put: {
          summary: 'Perbarui kata kunci / token sisipan cepat',
          parameters: [idParam()],
          requestBody: jsonReq({
            type: 'object',
            properties: {
              label: { type: 'string' },
              token_text: { type: 'string' },
              var_key: { type: 'string', nullable: true },
              default_value: { type: 'string', nullable: true },
              category: { type: 'string' },
              description: { type: 'string', nullable: true },
              session_id: { type: 'string', nullable: true },
              sort_order: { type: 'integer' },
              is_shared: { type: 'boolean' },
            },
          }),
          responses: okRes('Updated'),
        },
        delete: {
          summary: 'Hapus kata kunci / token sisipan cepat',
          parameters: [idParam()],
          responses: okRes('Deleted'),
        },
      },
      '/api/auto-replies': {
        get: { summary: 'Daftar aturan auto-reply kata kunci', parameters: pagedParams([qStr('session_id'), qStr('q'), qBool('isActive')]), responses: okRes('Paged rules') },
        post: {
          summary: 'Buat aturan auto-reply baru (mendukung media URL maupun local:// upload)',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'keyword', 'reply_text'],
            properties: {
              session_id: { type: 'string' },
              keyword: { type: 'string' },
              match_type: { type: 'string', enum: ['contains', 'exact'] },
              reply_text: { type: 'string' },
              mediaUrl: { type: 'string' },
              mediaBase64: { type: 'string' },
              active_start: { type: 'string' },
              active_end: { type: 'string' },
              cooldown_seconds: { type: 'integer' },
              is_active: { type: 'boolean' },
            },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/auto-replies/{id}': {
        patch: {
          summary: 'Perbarui aturan auto-reply',
          parameters: [idParam()],
          requestBody: jsonReq({
            type: 'object',
            properties: { keyword: { type: 'string' }, match_type: { type: 'string' }, reply_text: { type: 'string' }, is_active: { type: 'boolean' }, cooldown_seconds: { type: 'integer' } },
          }),
          responses: okRes('Updated'),
        },
        delete: { summary: 'Hapus aturan auto-reply', parameters: [idParam()], responses: okRes('Deleted') },
      },
      '/api/schedules': {
        get: { summary: 'Daftar pesan terjadwal tunggal', parameters: pagedParams([qStr('session_id'), qStr('status')]), responses: okRes('Paged schedules') },
        post: { summary: 'Jadwalkan satu pesan terpisah', requestBody: jsonReq({ $ref: '#/components/schemas/ScheduleRequest' }), responses: createdRes('Created') },
      },
      '/api/schedules/{id}': {
        put: { summary: 'Perbarui jadwal pesan tunggal', parameters: [idParam()], requestBody: jsonReq({ $ref: '#/components/schemas/ScheduleRequest' }), responses: okRes('Updated') },
        delete: { summary: 'Hapus jadwal pesan tunggal', parameters: [idParam()], responses: okRes('Deleted') },
      },
      '/api/schedules/{id}/cancel': {
        post: { summary: 'Batalkan jadwal pesan pending', parameters: [idParam()], responses: okRes('Cancelled') },
      },
      '/api/campaigns': {
        get: { summary: 'Daftar campaign terjadwal', parameters: pagedParams([qStr('session_id'), qStr('status'), qStr('q')]), responses: okRes('Paged campaigns') },
        post: {
          summary: 'Buat campaign terjadwal',
          requestBody: jsonReq({
            type: 'object',
            required: ['session_id', 'scheduled_at'],
            properties: {
              session_id: { type: 'string' },
              title: { type: 'string' },
              message_body: { type: 'string' },
              target_mode: { type: 'string', enum: ['tag', 'contacts', 'csv'] },
              tag_id: { type: 'integer' },
              static_targets: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } },
              recurrence: { type: 'string', enum: ['once', 'daily', 'weekly', 'monthly'] },
              scheduled_at: { type: 'string', format: 'date-time' },
              quiet_hours_respect: { type: 'boolean' },
            },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/campaigns/{id}': {
        get: { summary: 'Detail campaign terjadwal', parameters: [idParam()], responses: okRes('Campaign detail') },
        put: { summary: 'Perbarui campaign terjadwal', parameters: [idParam()], requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Updated') },
        delete: { summary: 'Hapus campaign terjadwal', parameters: [idParam()], responses: okRes('Deleted') },
      },
      '/api/campaigns/{id}/runs': {
        get: { summary: 'Riwayat target eksekusi campaign', parameters: pagedParams([idParam(), qStr('status')]), responses: okRes('Campaign runs') },
      },
      '/api/campaigns/{id}/pause': {
        post: { summary: 'Jeda campaign terjadwal dan bersihkan job antrean tertunda', parameters: [idParam()], responses: okRes('Paused') },
      },
      '/api/campaigns/{id}/resume': {
        post: { summary: 'Lanjutkan campaign yang dijeda', parameters: [idParam()], responses: okRes('Resumed') },
      },
      '/api/campaigns/{id}/cancel': {
        post: { summary: 'Batalkan campaign terjadwal dan antrean tertunda', parameters: [idParam()], responses: okRes('Cancelled') },
      },
      '/api/campaigns/{id}/clone': {
        post: { summary: 'Duplikat campaign terjadwal sebagai draft baru', parameters: [idParam()], responses: okRes('Cloned') },
      },
      '/api/users': {
        get: { summary: 'Daftar pengguna konsol (admin)', parameters: pagedParams([qStr('q'), qStr('role'), qBool('isActive')]), responses: okRes('Users') },
        post: {
          summary: 'Buat pengguna konsol baru (admin)',
          requestBody: jsonReq({
            type: 'object',
            required: ['username', 'full_name', 'password'],
            properties: {
              username: { type: 'string' },
              full_name: { type: 'string' },
              password: { type: 'string' },
              role: { type: 'string', enum: ['admin', 'user'] },
              can_create_sessions: { type: 'boolean' },
              max_sessions: { type: 'integer' },
              is_active: { type: 'boolean' },
            },
          }),
          responses: createdRes('Created'),
        },
      },
      '/api/users/{userId}': {
        patch: {
          summary: 'Ubah akun pengguna (admin)',
          parameters: [idParam('userId')],
          requestBody: jsonReq({ type: 'object', additionalProperties: true }),
          responses: okRes('Updated'),
        },
        delete: { summary: 'Hapus pengguna (admin)', parameters: [idParam('userId')], responses: okRes('Deleted') },
      },
      '/api/users/{userId}/sessions': {
        put: {
          summary: 'Atur penetapan sesi milik user (admin)',
          parameters: [idParam('userId')],
          requestBody: jsonReq({
            type: 'object',
            required: ['assignments'],
            properties: { assignments: { type: 'array', items: { type: 'object' } } },
          }),
          responses: okRes('Assigned'),
        },
      },
      '/api/users/{userId}/unlock': {
        post: { summary: 'Buka kunci akun pengguna yang terkunci lockout (admin)', parameters: [idParam('userId')], responses: okRes('Unlocked') },
      },
      '/api/system/metrics': {
        get: { summary: 'Metrik server, SQLite, BullMQ/Redis & grafik harian (admin)', responses: okRes('Metrics') },
      },
      '/api/system/settings': {
        get: { summary: 'Ambil konfigurasi gateway (admin)', responses: okRes('Settings') },
        put: {
          summary: 'Perbarui konfigurasi gateway (admin)',
          requestBody: jsonReq({ type: 'object', additionalProperties: true }),
          responses: okRes('Settings updated'),
        },
      },
      '/api/system/audit-logs': {
        get: {
          summary: 'Log audit aktivitas sistem (admin)',
          parameters: pagedParams([qStr('q'), qStr('action'), qStr('actor'), qStr('dateFrom'), qStr('dateTo')]),
          responses: okRes('Audit logs'),
        },
      },
      '/api/system/audit-logs/export': {
        get: {
          summary: 'Ekspor log audit sistem ke CSV UTF-8 BOM (admin)',
          parameters: [qStr('q'), qStr('action'), qStr('actor'), qStr('dateFrom'), qStr('dateTo')],
          responses: csvRes('Audit CSV download'),
        },
      },
      '/api/system/logs/prune': {
        post: {
          summary: 'Bersihkan log & media/file log kedaluwarsa (admin)',
          requestBody: jsonReq({ type: 'object', properties: { days: { type: 'integer', minimum: 1 } } }, false),
          responses: okRes('Pruned'),
        },
      },
      '/api/system/backup': {
        get: { summary: 'Unduh snapshot cadangan database SQLite (admin)', responses: binRes('SQLite binary', 'application/x-sqlite3') },
      },
    },
  });
}

module.exports = {
  getMetrics,
  getSettings,
  updateSettings,
  getAuditLogs,
  exportAuditLogsCsv,
  pruneLogs,
  downloadBackup,
  getOpenApiSpec,
};
