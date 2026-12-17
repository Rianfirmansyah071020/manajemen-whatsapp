'use strict';

function createHelpers(origin) {
  const jsonReq = (schema, required = true) => ({
    required,
    content: { 'application/json': { schema } },
  });
  const jsonAndMultipartReq = (jsonSchema, multipartSchema, required = true) => ({
    required,
    content: {
      'application/json': { schema: jsonSchema },
      'multipart/form-data': { schema: multipartSchema },
    },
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
  const gidParam = { name: 'groupId', in: 'path', required: true, schema: { type: 'string' } };
  const peerParam = { name: 'peer', in: 'path', required: true, schema: { type: 'string' } };
  const idParam = (name = 'id') => ({ name, in: 'path', required: true, schema: { type: 'integer', minimum: 1 } });

  return {
    origin,
    jsonReq,
    jsonAndMultipartReq,
    okRes,
    createdRes,
    acceptedRes,
    csvRes,
    binRes,
    qStr,
    qInt,
    qBool,
    pagedParams,
    sidParam,
    gidParam,
    peerParam,
    idParam,
  };
}

function buildCorePaths({ okRes, binRes }) {
  return {
    '/livez': { get: { summary: 'Liveness probe Kubernetes/container', security: [], responses: okRes('Alive') } },
    '/api/livez': { get: { summary: 'Liveness probe alias (/api)', security: [], responses: okRes('Alive') } },
    '/readyz': { get: { summary: 'Readiness probe SQLite & Redis/BullMQ', security: [], responses: okRes('Ready') } },
    '/api/readyz': { get: { summary: 'Readiness probe alias (/api)', security: [], responses: okRes('Ready') } },
    '/metrics': { get: { summary: 'Prometheus text metrics endpoint', responses: binRes('Prometheus exposition metrics', 'text/plain') } },
    '/api/health': { get: { summary: 'Health & readiness check', security: [], responses: okRes('Status gateway') } },
    '/api/docs/openapi.json': { get: { summary: 'Spesifikasi OpenAPI 3.0.3 (JSON)', security: [], responses: okRes('OpenAPI Spec') } },
    '/api/docs/postman.json': { get: { summary: 'Koleksi Postman v2.1 JSON (auto-generated dari OpenAPI)', security: [], responses: okRes('Postman Collection') } },
  };
}

function buildAuthPaths({ jsonReq, okRes, createdRes, idParam }) {
  return {
    '/api/auth/login': {
      post: {
        summary: 'Login user konsol dan terbitkan cookie JWT HttpOnly (atau tantangan 2FA)',
        security: [],
        requestBody: jsonReq({
          type: 'object',
          required: ['username', 'password'],
          properties: {
            username: { type: 'string' },
            password: { type: 'string' },
            totpCode: { type: 'string', description: 'Opsional jika 2FA aktif' },
            recoveryCode: { type: 'string' },
          },
        }),
        responses: okRes('Authenticated'),
      },
    },
    '/api/auth/2fa/verify-login': {
      post: {
        summary: 'Verifikasi langkah kedua login 2FA (TOTP 6-digit atau recovery code)',
        security: [],
        requestBody: jsonReq({
          type: 'object',
          required: ['tempToken', 'code'],
          properties: { tempToken: { type: 'string' }, code: { type: 'string', example: '123456' } },
        }),
        responses: okRes('Authenticated with 2FA'),
      },
    },
    '/api/auth/2fa/setup': {
      post: { summary: 'Buat rahasia TOTP & QR code untuk mengaktifkan 2FA akun', responses: okRes('2FA setup info') },
    },
    '/api/auth/2fa/enable': {
      post: {
        summary: 'Aktifkan 2FA setelah verifikasi kode Authenticator pertama',
        requestBody: jsonReq({
          type: 'object',
          required: ['setupToken', 'code'],
          properties: { setupToken: { type: 'string' }, code: { type: 'string', example: '123456' } },
        }),
        responses: okRes('2FA enabled + recovery codes'),
      },
    },
    '/api/auth/2fa/disable': {
      post: {
        summary: 'Nonaktifkan 2FA dengan konfirmasi password & kode TOTP/pemulihan',
        requestBody: jsonReq({
          type: 'object',
          required: ['password', 'code'],
          properties: { password: { type: 'string' }, code: { type: 'string' } },
        }),
        responses: okRes('2FA disabled'),
      },
    },
    '/api/auth/login-key': {
      post: {
        summary: 'Login dengan API key sesi untuk menyetel cookie HttpOnly + CSRF tanpa simpan key di browser',
        security: [],
        requestBody: jsonReq({
          type: 'object',
          required: ['api_key'],
          properties: { api_key: { type: 'string' } },
        }),
        responses: okRes('Cookie login berhasil'),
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
  };
}

function buildSessionGroupPaths({ jsonReq, okRes, createdRes, pagedParams, qStr, qInt, qBool, sidParam, gidParam, idParam }) {
  return {
    '/api/sessions': {
      get: {
        summary: 'Daftar akun/sesi WhatsApp (paginasi)',
        parameters: pagedParams([qStr('category'), qStr('status'), qStr('search'), qBool('includeQr')]),
        responses: okRes('Paged sessions'),
      },
      post: {
        summary: 'Buat sesi WhatsApp baru (termasuk auto-reject call & warmup)',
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
            driver_type: { type: 'string', enum: ['wwebjs', 'cloud_api'] },
            driver_config: { type: 'object', additionalProperties: true },
            idle_hibernate_minutes: { type: 'integer', minimum: 0 },
            auto_reject_calls: { type: 'boolean' },
            call_reject_message: { type: 'string', nullable: true },
            warmup_enabled: { type: 'boolean' },
            warmup_initial_limit: { type: 'integer' },
            warmup_daily_increment: { type: 'integer' },
            warmup_max_limit: { type: 'integer' },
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
        summary: 'Perbarui konfigurasi/API key/webhook secret/warmup/call reject per sesi',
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
            driver_type: { type: 'string', enum: ['wwebjs', 'cloud_api'] },
            driver_config: { type: 'object', additionalProperties: true },
            idle_hibernate_minutes: { type: 'integer', minimum: 0 },
            auto_reject_calls: { type: 'boolean' },
            call_reject_message: { type: 'string', nullable: true },
            warmup_enabled: { type: 'boolean' },
            warmup_start_date: { type: 'string' },
            warmup_initial_limit: { type: 'integer' },
            warmup_daily_increment: { type: 'integer' },
            warmup_max_limit: { type: 'integer' },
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
      post: { summary: 'Mulai/aktifkan kembali browser WhatsApp sesi', parameters: [sidParam], responses: okRes('Starting') },
    },
    '/api/sessions/{sessionId}/stop': {
      post: { summary: 'Hibernasi/matikan Chromium sementara tanpa menghapus LocalAuth', parameters: [sidParam], responses: okRes('Stopped/hibernated') },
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
        deprecated: true,
        summary: 'Dinonaktifkan (410 Gone) demi privasi — tidak menarik riwayat chat WhatsApp pribadi',
        parameters: [sidParam],
        responses: okRes('Disabled for privacy (410 Gone)'),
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
    '/api/sessions/{sessionId}/status': {
      get: { summary: 'Daftar Status/Story WhatsApp aktif milik akun ini', parameters: [sidParam], responses: okRes('Status list') },
      post: {
        summary: 'Terbitkan Status/Story WhatsApp (teks atau media)',
        parameters: [sidParam],
        requestBody: jsonReq({
          type: 'object',
          properties: {
            text: { type: 'string' },
            message: { type: 'string' },
            caption: { type: 'string' },
            mediaUrl: { type: 'string' },
            mediaBase64: { type: 'string' },
            backgroundColor: { type: 'string', example: '#0f766e' },
            font: { type: 'integer' },
          },
        }),
        responses: createdRes('Status posted'),
      },
    },
    '/api/sessions/{sessionId}/status/{messageId}': {
      delete: {
        summary: 'Tarik/hapus Status WhatsApp yang diposting',
        parameters: [sidParam, { name: 'messageId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: okRes('Status revoked'),
      },
    },
    '/api/sessions/{sessionId}/wa-profile': {
      patch: {
        summary: 'Perbarui profil WhatsApp (Pushname, Bio About, Foto Profil)',
        parameters: [sidParam],
        requestBody: jsonReq({
          type: 'object',
          properties: {
            displayName: { type: 'string' },
            aboutStatus: { type: 'string' },
            pictureBase64: { type: 'string' },
            pictureMime: { type: 'string' },
            deletePicture: { type: 'boolean' },
          },
        }),
        responses: okRes('WA profile updated'),
      },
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
      post: {
        summary: 'Buat grup WhatsApp baru secara aktif',
        parameters: [sidParam],
        requestBody: jsonReq({
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string' },
            participants: { type: 'array', items: { type: 'string' } },
            description: { type: 'string' },
            adminsOnlySend: { type: 'boolean' },
            adminsOnlyEdit: { type: 'boolean' },
            adminsOnlyAdd: { type: 'boolean' },
            membershipApproval: { type: 'boolean' },
          },
        }),
        responses: createdRes('Group created'),
      },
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
        summary: 'Hapus massal grup tersinkron dari database lokal',
        parameters: [sidParam],
        requestBody: jsonReq({ type: 'object', properties: { all: { type: 'boolean' }, groupIds: { type: 'array', items: { type: 'integer' } } } }),
        responses: okRes('Groups deleted'),
      },
    },
    '/api/sessions/{sessionId}/groups/{groupId}': {
      patch: {
        summary: 'Ubah subjek, deskripsi, foto, atau setelan admin grup WhatsApp',
        parameters: [sidParam, gidParam],
        requestBody: jsonReq({
          type: 'object',
          properties: {
            subject: { type: 'string' },
            description: { type: 'string' },
            adminsOnlySend: { type: 'boolean' },
            adminsOnlyEdit: { type: 'boolean' },
            adminsOnlyAdd: { type: 'boolean' },
            pictureBase64: { type: 'string' },
            pictureMime: { type: 'string' },
            deletePicture: { type: 'boolean' },
          },
        }),
        responses: okRes('Group settings updated'),
      },
      delete: { summary: 'Hapus satu grup tersinkron dari database lokal', parameters: [sidParam, gidParam], responses: okRes('Group deleted') },
    },
    '/api/sessions/{sessionId}/groups/{groupId}/detail': {
      get: { summary: 'Detail lengkap grup aktif WhatsApp (subjek, deskripsi, link invite, daftar anggota)', parameters: [sidParam, gidParam], responses: okRes('Group detail') },
    },
    '/api/sessions/{sessionId}/groups/{groupId}/participants': {
      post: {
        summary: 'Kelola anggota grup (add/remove/promote/demote)',
        parameters: [sidParam, gidParam],
        requestBody: jsonReq({
          type: 'object',
          required: ['action', 'participants'],
          properties: {
            action: { type: 'string', enum: ['add', 'remove', 'promote', 'demote'] },
            participants: { type: 'array', items: { type: 'string' } },
          },
        }),
        responses: okRes('Participants modified'),
      },
    },
    '/api/sessions/{sessionId}/groups/{groupId}/invite/revoke': {
      post: { summary: 'Reset tautan undangan (invite link) grup WhatsApp', parameters: [sidParam, gidParam], responses: okRes('Invite revoked') },
    },
    '/api/sessions/{sessionId}/groups/{groupId}/requests': {
      get: { summary: 'Daftar permintaan bergabung grup WhatsApp', parameters: [sidParam, gidParam], responses: okRes('Membership requests') },
    },
    '/api/sessions/{sessionId}/groups/{groupId}/requests/resolve': {
      post: {
        summary: 'Setujui atau tolak permintaan bergabung grup',
        parameters: [sidParam, gidParam],
        requestBody: jsonReq({
          type: 'object',
          required: ['action'],
          properties: { action: { type: 'string', enum: ['approve', 'reject'] }, requesterIds: { type: 'array', items: { type: 'string' } } },
        }),
        responses: okRes('Requests resolved'),
      },
    },
    '/api/sessions/{sessionId}/groups/{groupId}/leave': {
      post: { summary: 'Keluar dari grup WhatsApp', parameters: [sidParam, gidParam], responses: okRes('Left group') },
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
      get: { summary: 'Riwayat pengiriman webhook sesi', parameters: pagedParams([sidParam, qBool('success'), qStr('status'), qInt('endpoint_id', 'Filter endpoint webhook'), qStr('event')]), responses: okRes('Webhook logs') },
    },
    '/api/sessions/{sessionId}/webhook-logs/retry-bulk': {
      post: { summary: 'Replay massal log webhook gagal/dead-letter', parameters: [sidParam], requestBody: jsonReq({ type: 'object', properties: { logIds: { type: 'array', items: { type: 'integer' } }, status: { type: 'string' } } }, false), responses: okRes('Bulk retried') },
    },
    '/api/sessions/{sessionId}/webhook-logs/{logId}/retry': {
      post: { summary: 'Kirim ulang event webhook dari log', parameters: [sidParam, idParam('logId')], responses: okRes('Webhook retried') },
    },
    '/api/sessions/{sessionId}/cloud/verify': {
      post: { summary: 'Verifikasi kredensial & kualitas nomor Meta Cloud API', parameters: [sidParam], responses: okRes('Cloud API verified') },
    },
    '/api/sessions/{sessionId}/cloud/templates': {
      get: { summary: 'Daftar template HSM yang disetujui dari akun WABA Meta Cloud API', parameters: [sidParam, qInt('limit', 'Maks template', 50)], responses: okRes('WABA templates') },
    },
    '/api/sessions/{sessionId}/webhooks': {
      get: { summary: 'Daftar endpoint tambahan multi-webhook milik sesi', parameters: [sidParam], responses: okRes('Webhook endpoints') },
      post: {
        summary: 'Tambah endpoint tambahan multi-webhook milik sesi',
        parameters: [sidParam],
        requestBody: jsonReq({ type: 'object', required: ['url'], properties: { url: { type: 'string' }, secret: { type: 'string' }, events: { type: 'array', items: { type: 'string' } }, is_active: { type: 'boolean' } } }),
        responses: createdRes('Webhook endpoint added'),
      },
    },
    '/api/sessions/{sessionId}/webhooks/{endpointId}': {
      patch: { summary: 'Perbarui endpoint multi-webhook sesi', parameters: [sidParam, idParam('endpointId')], requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Updated') },
      delete: { summary: 'Hapus endpoint multi-webhook sesi', parameters: [sidParam, idParam('endpointId')], responses: okRes('Deleted') },
    },
    '/api/webhooks/meta-cloud/{sessionId}': {
      get: { summary: 'Verifikasi webhook hub.challenge Meta WhatsApp Cloud API', security: [], parameters: [sidParam, qStr('hub.mode'), qStr('hub.verify_token'), qStr('hub.challenge')], responses: okRes('Challenge echoed') },
      post: { summary: 'Receiver webhook inbound & status Meta WhatsApp Cloud API (signed X-Hub-Signature-256)', security: [], parameters: [sidParam], requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Processed') },
    },
  };
}

function buildContactPaths({ jsonReq, okRes, createdRes, csvRes, pagedParams, qStr, qInt, qBool, sidParam, idParam }) {
  return {
    '/api/sessions/{sessionId}/contacts': {
      get: {
        summary: 'Daftar buku kontak per sesi (terindeks FTS5)',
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
    '/api/sessions/{sessionId}/contacts/profile': {
      get: { summary: 'Ambil profil WhatsApp & status CRM/block kontak', parameters: [sidParam, qStr('peer')], responses: okRes('Contact profile') },
    },
    '/api/sessions/{sessionId}/contacts/blocked': {
      get: { summary: 'Daftar kontak yang diblokir pada akun WhatsApp sesi ini', parameters: [sidParam], responses: okRes('Blocked contacts') },
    },
    '/api/sessions/{sessionId}/contacts/block': {
      post: {
        summary: 'Blokir atau buka blokir kontak di WhatsApp (+ opsional Global Blocklist)',
        parameters: [sidParam],
        requestBody: jsonReq({
          type: 'object',
          required: ['peer'],
          properties: { peer: { type: 'string' }, block: { type: 'boolean', default: true }, addToGlobalBlocklist: { type: 'boolean' } },
        }),
        responses: okRes('Block updated'),
      },
    },
    '/api/sessions/{sessionId}/contacts/duplicates': {
      get: { summary: 'Pindai kelompok kontak duplikat berdasarkan nomor kanonik atau nama', parameters: [sidParam], responses: okRes('Duplicate groups') },
    },
    '/api/sessions/{sessionId}/contacts/merge': {
      post: {
        summary: 'Gabungkan kontak duplikat ke kontak utama beserta tag & custom fields',
        parameters: [sidParam],
        requestBody: jsonReq({
          type: 'object',
          required: ['primaryId', 'duplicateIds'],
          properties: { primaryId: { type: 'integer' }, duplicateIds: { type: 'array', items: { type: 'integer' } } },
        }),
        responses: okRes('Contacts merged'),
      },
    },
    '/api/sessions/{sessionId}/contacts/import-dry-run': {
      post: {
        summary: 'Simulasi/validasi dry-run CSV atau JSON kontak tanpa menyimpan ke database',
        parameters: [sidParam],
        requestBody: jsonReq({ type: 'object', properties: { csvText: { type: 'string' }, rows: { type: 'array', items: { type: 'object' } } } }),
        responses: okRes('Dry-run diagnostics'),
      },
    },
    '/api/sessions/{sessionId}/contacts/import': {
      post: {
        summary: 'Impor kontak CSV/JSON',
        parameters: [sidParam],
        requestBody: jsonReq({
          type: 'object',
          properties: { csvText: { type: 'string' }, rows: { type: 'array', items: { type: 'object' } }, tagId: { type: 'integer' }, tagName: { type: 'string' } },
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
          properties: { phone_number: { type: 'string' }, name: { type: 'string' }, notes: { type: 'string' }, is_opted_out: { type: 'boolean' }, tagIds: { type: 'array', items: { type: 'integer' } } },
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
        requestBody: jsonReq({ type: 'object', required: ['name'], properties: { name: { type: 'string' }, color: { type: 'string', example: 'emerald' } } }),
        responses: createdRes('Created'),
      },
    },
    '/api/sessions/{sessionId}/tags/{tagId}': {
      patch: {
        summary: 'Ubah nama/warna tag kontak',
        parameters: [sidParam, idParam('tagId')],
        requestBody: jsonReq({ type: 'object', properties: { name: { type: 'string' }, color: { type: 'string' } } }),
        responses: okRes('Tag updated'),
      },
      delete: { summary: 'Hapus tag kontak', parameters: [sidParam, idParam('tagId')], responses: okRes('Tag deleted') },
    },
  };
}

function buildMessageInboxPaths({ jsonReq, jsonAndMultipartReq, okRes, createdRes, acceptedRes, csvRes, binRes, pagedParams, qStr, qInt, qBool, sidParam, peerParam, idParam }) {
  return {
    '/api/messages/send': {
      post: {
        summary: 'Kirim pesan tunggal: teks, unggah file (multipart/base64), URL/multi-media, HD, ViewOnce, kontak, lokasi, polling, atau event',
        requestBody: jsonAndMultipartReq(
          { $ref: '#/components/schemas/SendMessageRequest' },
          {
            type: 'object',
            required: ['to'],
            properties: {
              session_id: { type: 'string', example: 'cs-utama' },
              session_pool: { type: 'string', description: 'JSON array ID sesi pool failover' },
              session_category: { type: 'string' },
              routing_strategy: { type: 'string', enum: ['round_robin', 'least_used_quota', 'sticky_peer'] },
              to: { type: 'string', example: '6281234567890' },
              message: { type: 'string' },
              caption: { type: 'string' },
              file: { type: 'string', format: 'binary', description: 'Berkas biner tunggal untuk dikirim via multipart/form-data' },
              files: { type: 'array', items: { type: 'string', format: 'binary' }, description: 'Multi-berkas biner via multipart/form-data' },
              sendMediaAsDocument: { type: 'boolean' },
              sendMediaAsHd: { type: 'boolean' },
              sendAudioAsVoice: { type: 'boolean' },
              isViewOnce: { type: 'boolean' },
              location: { type: 'string', description: 'JSON string {latitude,longitude,name,address}' },
              poll: { type: 'string', description: 'JSON string {title,options,allowMultipleAnswers}' },
              contact: { type: 'string', description: 'JSON string {name,phone} atau {vcard}' },
              event: { type: 'string', description: 'JSON string {name,startTime,endTime,description,location}' },
              template: { type: 'string', description: 'JSON string Cloud API HSM {name,language,components}' },
              interactive: { type: 'string', description: 'JSON string Cloud API interactive {type,body,action}' },
              forceQueue: { type: 'boolean' },
            },
          }
        ),
        responses: acceptedRes('Queued'),
      },
    },
    '/api/messages/send-bulk': {
      post: {
        summary: 'Kirim broadcast massal: teks, unggah file (multipart/base64), multi-media, kontak, lokasi, polling, atau event (maks. 500 penerima)',
        requestBody: jsonAndMultipartReq(
          { $ref: '#/components/schemas/BulkSendRequest' },
          {
            type: 'object',
            properties: {
              session_id: { type: 'string' },
              recipients: { type: 'string', description: 'JSON array nomor target atau object penerima' },
              tag_id: { type: 'integer' },
              contact_ids: { type: 'string', description: 'JSON array ID kontak' },
              message: { type: 'string' },
              caption: { type: 'string' },
              file: { type: 'string', format: 'binary' },
              files: { type: 'array', items: { type: 'string', format: 'binary' } },
              sendMediaAsDocument: { type: 'boolean' },
              location: { type: 'string', description: 'JSON string {latitude,longitude,name,address}' },
              poll: { type: 'string', description: 'JSON string {title,options,allowMultipleAnswers}' },
              contact: { type: 'string', description: 'JSON string {name,phone} atau {vcard}' },
              event: { type: 'string', description: 'JSON string {name,startTime,endTime,description,location}' },
              template: { type: 'string', description: 'JSON string Cloud API HSM {name,language,components}' },
              interactive: { type: 'string', description: 'JSON string Cloud API interactive {type,body,action}' },
              forceQueue: { type: 'boolean' },
            },
          }
        ),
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
        requestBody: jsonReq({ type: 'object', required: ['logIds'], properties: { logIds: { type: 'array', items: { type: 'integer' } }, forceQueue: { type: 'boolean' }, respectQuietHours: { type: 'boolean' } } }),
        responses: acceptedRes('Queued'),
      },
    },
    '/api/messages/react': {
      post: {
        summary: 'Kirim reaksi emoji ke pesan WhatsApp',
        requestBody: jsonReq({ type: 'object', required: ['session_id', 'waMessageId'], properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, emoji: { type: 'string', example: '👍' } } }),
        responses: okRes('Reacted'),
      },
    },
    '/api/messages/star': {
      post: {
        summary: 'Tandai atau lepas bintang pesan di Inbox & WhatsApp',
        requestBody: jsonReq({ type: 'object', properties: { session_id: { type: 'string' }, logId: { type: 'integer' }, waMessageId: { type: 'string' }, starred: { type: 'boolean', default: true } } }),
        responses: okRes('Starred updated'),
      },
    },
    '/api/messages/revoke': {
      post: {
        summary: 'Tarik/hapus pesan terkirim di WhatsApp',
        requestBody: jsonReq({ type: 'object', required: ['session_id', 'waMessageId'], properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, everyone: { type: 'boolean', default: true } } }),
        responses: okRes('Revoked'),
      },
    },
    '/api/messages/edit': {
      post: {
        summary: 'Edit isi pesan WhatsApp yang telah terkirim',
        requestBody: jsonReq({ type: 'object', required: ['session_id', 'waMessageId', 'content'], properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, content: { type: 'string' } } }),
        responses: okRes('Edited'),
      },
    },
    '/api/messages/forward': {
      post: {
        summary: 'Teruskan pesan WhatsApp ke nomor atau grup tujuan',
        requestBody: jsonReq({ type: 'object', required: ['session_id', 'waMessageId', 'to'], properties: { session_id: { type: 'string' }, waMessageId: { type: 'string' }, to: { type: 'string' } } }),
        responses: okRes('Forwarded'),
      },
    },
    '/api/messages/media/{logId}': {
      get: { summary: 'Unduh/pratinjau lampiran media pesan', parameters: [idParam('logId'), qInt('index', 'Indeks lampiran (0..N)', 0)], responses: binRes('Media binary') },
    },
    '/api/messages/logs': {
      get: { summary: 'Riwayat & audit pesan keluar aplikasi & API terpaginasi (terindeks FTS5)', parameters: pagedParams([qStr('session_id'), qStr('status'), qStr('source', 'Filter sumber (api, dashboard, automation)'), qStr('triggered_by'), qStr('q'), qStr('dateFrom'), qStr('dateTo')]), responses: okRes('Paged logs') },
    },
    '/api/messages/logs/grouped': {
      get: { summary: 'Riwayat pesan keluar aplikasi & API terkelompok per nomor tujuan', parameters: pagedParams([qStr('session_id'), qStr('status'), qStr('source'), qStr('triggered_by'), qStr('q'), qStr('dateFrom'), qStr('dateTo'), qStr('groupScope')]), responses: okRes('Grouped peer history') },
    },
    '/api/messages/logs/peer-thread': {
      get: { summary: 'Riwayat pesan keluar aplikasi & API untuk nomor tujuan tertentu pada tab Riwayat & Audit', parameters: [qStr('peer'), qStr('session_id'), qStr('groupScope'), qStr('status'), qStr('source'), qStr('triggered_by'), qStr('q'), qStr('dateFrom'), qStr('dateTo'), qBool('applyFilters'), qInt('limit', 'Jumlah pesan per load', 60), qInt('beforeId', 'Cursor log ID sebelumnya')], responses: okRes('Grouped peer thread messages') },
    },
    '/api/messages/logs/export': {
      get: { summary: 'Ekspor log pesan ke CSV UTF-8 BOM', parameters: [qStr('session_id'), qStr('status'), qStr('direction'), qStr('source'), qStr('triggered_by'), qStr('q'), qStr('dateFrom'), qStr('dateTo')], responses: csvRes('CSV download') },
    },
    '/api/messages/logs/{logId}': {
      delete: { summary: 'Hapus satu catatan riwayat pesan keluar (operator/owner/admin)', parameters: [idParam('logId')], responses: okRes('Message log deleted') },
    },
    '/api/messages/logs/delete-bulk': {
      post: {
        summary: 'Hapus massal riwayat pesan keluar berdasarkan daftar logIds (maks. 500)',
        requestBody: jsonReq({ type: 'object', required: ['logIds'], properties: { logIds: { type: 'array', items: { type: 'integer' } } } }),
        responses: okRes('Bulk message logs deleted'),
      },
    },
    '/api/messages/logs/delete-peer': {
      post: {
        summary: 'Hapus riwayat pesan untuk satu nomor tujuan / percakapan',
        requestBody: jsonReq({ type: 'object', required: ['peer'], properties: { peer: { type: 'string' }, session_id: { type: 'string' }, groupScope: { type: 'string', enum: ['session_peer', 'peer'] }, applyFilters: { type: 'boolean' } } }),
        responses: okRes('Peer history deleted'),
      },
    },
    '/api/messages/logs/delete-filtered': {
      post: {
        summary: 'Hapus riwayat pesan sesuai filter audit aktif (melewati pesan antrean)',
        requestBody: jsonReq({ type: 'object', properties: { session_id: { type: 'string' }, status: { type: 'string' }, source: { type: 'string' }, q: { type: 'string' }, dateFrom: { type: 'string' }, dateTo: { type: 'string' } } }, false),
        responses: okRes('Filtered history deleted'),
      },
    },
    '/api/messages/api-logs': {
      get: { summary: 'Log pemantauan pengiriman & penolakan request chat via REST API / API Key', parameters: pagedParams([qStr('session_id'), qStr('key_type'), qStr('outcome'), qStr('http_status'), qStr('wa_status'), qStr('key_fingerprint'), qStr('q'), qStr('dateFrom'), qStr('dateTo')]), responses: okRes('Paged API send logs') },
    },
    '/api/messages/api-logs/export': {
      get: { summary: 'Ekspor log pengiriman chat via API ke CSV UTF-8 BOM', parameters: [qStr('session_id'), qStr('key_type'), qStr('outcome'), qStr('http_status'), qStr('wa_status'), qStr('key_fingerprint'), qStr('q'), qStr('dateFrom'), qStr('dateTo')], responses: csvRes('CSV download') },
    },
    '/api/messages/api-logs/{logId}': {
      get: { summary: 'Detail lengkap satu request pengiriman API beserta status WhatsApp terkait', parameters: [idParam('logId')], responses: okRes('API send log detail') },
    },
    '/api/messages/analytics': {
      get: { summary: 'Analitik funnel pengiriman, SLA operator, top auto-reply, heatmap jam WIB & kuota sesi', parameters: [qStr('session_id'), qInt('days', 'Rentang hari (1-90)', 7)], responses: okRes('Analytics metrics') },
    },
    '/api/messages/analytics/export': {
      get: { summary: 'Ekspor analitik & SLA operator ke CSV atau JSON', parameters: [qStr('session_id'), qInt('days', 'Rentang hari (1-90)', 7), qStr('format', 'csv atau json', 'csv')], responses: okRes('Analytics export') },
    },
    '/api/messages/retry-filtered': {
      post: {
        summary: 'Kirim ulang massal pesan gagal berdasarkan filter (hingga 500 log)',
        requestBody: jsonReq({ type: 'object', properties: { session_id: { type: 'string' }, q: { type: 'string' }, dateFrom: { type: 'string' }, dateTo: { type: 'string' }, limit: { type: 'integer' }, forceQueue: { type: 'boolean' }, respectQuietHours: { type: 'boolean' }, ignoreOptOut: { type: 'boolean' } } }, false),
        responses: acceptedRes('Filtered retry queued'),
      },
    },
    '/api/messages/conversations': {
      get: { summary: 'Daftar percakapan Live Inbox + filter tugas operator/status tiket/arsip', parameters: pagedParams([qStr('session_id'), qStr('q'), qBool('unreadOnly'), qStr('assigned'), qStr('ticketStatus'), qStr('archived')]), responses: okRes('Paged conversations') },
    },
    '/api/messages/inbox/agents': {
      get: { summary: 'Daftar operator yang berhak ditugaskan pada sesi inbox', parameters: [qStr('session_id')], responses: okRes('Assignable agents') },
    },
    '/api/messages/conversations/{peer}': {
      get: { summary: 'Riwayat chat dua arah beserta metadata tiket/penugasan', parameters: [peerParam, qStr('session_id'), qStr('q'), qBool('starredOnly'), qInt('limit', 'Jumlah pesan per load', 60), qInt('beforeId', 'Cursor log ID sebelumnya')], responses: okRes('Thread messages') },
    },
    '/api/messages/conversations/{peer}/meta': {
      get: { summary: 'Ambil metadata penugasan & status tiket percakapan', parameters: [peerParam, qStr('session_id')], responses: okRes('Conversation meta') },
      patch: {
        summary: 'Ubah penugasan operator / klaim / status tiket percakapan',
        parameters: [peerParam, qStr('session_id')],
        requestBody: jsonReq({
          type: 'object',
          properties: {
            session_id: { type: 'string' },
            assigned_user_id: { type: 'integer', nullable: true },
            claim: { type: 'boolean' },
            ticket_status: { type: 'string', enum: ['open', 'pending', 'resolved'] },
          },
        }),
        responses: okRes('Updated meta'),
      },
    },
    '/api/messages/conversations/{peer}/notes': {
      get: { summary: 'Daftar catatan internal tim pada percakapan', parameters: [peerParam, qStr('session_id')], responses: okRes('Internal notes') },
      post: {
        summary: 'Tambah catatan internal tim (tidak dikirim ke WhatsApp)',
        parameters: [peerParam, qStr('session_id')],
        requestBody: jsonReq({ type: 'object', required: ['content'], properties: { session_id: { type: 'string' }, content: { type: 'string' } } }),
        responses: createdRes('Note created'),
      },
    },
    '/api/messages/notes/{noteId}': {
      delete: { summary: 'Hapus catatan internal tim', parameters: [idParam('noteId')], responses: okRes('Note deleted') },
    },
    '/api/messages/conversations/{peer}/archive': {
      post: {
        summary: 'Arsipkan atau keluarkan arsip chat di Inbox & WhatsApp',
        parameters: [peerParam, qStr('session_id')],
        requestBody: jsonReq({ type: 'object', properties: { session_id: { type: 'string' }, archived: { type: 'boolean', default: true } } }, false),
        responses: okRes('Archive toggled'),
      },
    },
    '/api/messages/conversations/{peer}/mute': {
      post: {
        summary: 'Bisukan atau bunyikan notifikasi chat di Inbox & WhatsApp',
        parameters: [peerParam, qStr('session_id')],
        requestBody: jsonReq({ type: 'object', properties: { session_id: { type: 'string' }, muted: { type: 'boolean', default: true }, durationSeconds: { type: 'integer' } } }, false),
        responses: okRes('Mute toggled'),
      },
    },
    '/api/messages/conversations/{peer}/handoff': {
      post: {
        summary: 'Aktifkan atau matikan Mode Petugas (Human Handoff pause bot/flow)',
        parameters: [peerParam, qStr('session_id')],
        requestBody: jsonReq({ type: 'object', properties: { session_id: { type: 'string' }, active: { type: 'boolean', default: true }, minutes: { type: 'integer' } } }, false),
        responses: okRes('Handoff toggled'),
      },
    },
    '/api/messages/inbox/read': {
      post: {
        summary: 'Tandai percakapan Live Inbox sebagai sudah dibaca (satu peer atau all=true)',
        requestBody: jsonReq({ type: 'object', required: ['session_id'], properties: { session_id: { type: 'string' }, peer: { type: 'string' }, all: { type: 'boolean' }, lastReadLogId: { type: 'integer' } } }),
        responses: okRes('Marked read'),
      },
    },
    '/api/messages/inbox/unread': {
      get: { summary: 'Ringkasan percakapan belum dibaca per sesi dan total jumlah pesan', responses: okRes('Unread summary and total messages') },
    },
    '/api/messages/queues': {
      get: { summary: 'Statistik antrean pengiriman BullMQ/memori', parameters: [qStr('session_id')], responses: okRes('Queue stats') },
    },
    '/api/messages/queues/{sessionId}/jobs': {
      get: { summary: 'Daftar pesan yang masih menunggu di antrean sesi', parameters: pagedParams([sidParam]), responses: okRes('Queued jobs') },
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
        requestBody: jsonReq({ type: 'object', required: ['session_id'], properties: { session_id: { type: 'string' }, numbers: { type: 'array', items: { type: 'string' } }, to: { type: 'string' } } }),
        responses: okRes('Verification results'),
      },
    },
    '/api/messages/probe-media-url': {
      post: {
        summary: 'Pre-flight cek MIME & ukuran URL media eksternal sebelum pengiriman',
        requestBody: jsonReq({ type: 'object', required: ['url'], properties: { url: { type: 'string', example: 'https://example.com/file.pdf' } } }),
        responses: okRes('Media URL metadata'),
      },
    },
  };
}

function buildAutomationPaths({ jsonReq, okRes, createdRes, pagedParams, qStr, qBool, idParam }) {
  return {
    '/api/templates': {
      get: { summary: 'Daftar template Spintax/variabel', parameters: pagedParams([qStr('session_id'), qStr('category'), qStr('q')]), responses: okRes('Paged templates') },
      post: {
        summary: 'Buat template pesan baru',
        requestBody: jsonReq({
          type: 'object',
          required: ['title', 'body'],
          properties: { title: { type: 'string' }, category: { type: 'string' }, body: { type: 'string' }, session_id: { type: 'string' }, is_shared: { type: 'boolean' }, variants: { type: 'array', items: { type: 'string' } } },
        }),
        responses: createdRes('Created'),
      },
    },
    '/api/templates/preview': {
      post: {
        summary: 'Pratinjau render Spintax/variabel template',
        requestBody: jsonReq({ type: 'object', properties: { body: { type: 'string' }, variants: { type: 'array', items: { type: 'string' } }, variables: { type: 'object' }, count: { type: 'integer' } } }),
        responses: okRes('Previews'),
      },
    },
    '/api/templates/{id}': {
      get: { summary: 'Detail satu template pesan', parameters: [idParam()], responses: okRes('Template detail') },
      put: {
        summary: 'Perbarui template pesan',
        parameters: [idParam()],
        requestBody: jsonReq({ type: 'object', properties: { title: { type: 'string' }, category: { type: 'string' }, body: { type: 'string' }, session_id: { type: 'string', nullable: true }, is_shared: { type: 'boolean' } } }),
        responses: okRes('Updated'),
      },
      delete: { summary: 'Hapus template pesan', parameters: [idParam()], responses: okRes('Deleted') },
    },
    '/api/message-tokens': {
      get: { summary: 'Daftar kata kunci / token sisipan cepat', parameters: pagedParams([qStr('session_id'), qBool('include_global'), qStr('category'), qStr('q')]), responses: okRes('Paged message tokens') },
      post: {
        summary: 'Buat kata kunci / token sisipan cepat baru',
        requestBody: jsonReq({
          type: 'object',
          required: ['label', 'token_text'],
          properties: { label: { type: 'string' }, token_text: { type: 'string' }, var_key: { type: 'string', nullable: true }, default_value: { type: 'string', nullable: true }, category: { type: 'string' }, description: { type: 'string', nullable: true }, session_id: { type: 'string', nullable: true }, sort_order: { type: 'integer' }, is_shared: { type: 'boolean' } },
        }),
        responses: createdRes('Created'),
      },
    },
    '/api/message-tokens/restore-defaults': {
      post: { summary: 'Pulihkan kata kunci / token bawaan sistem yang terhapus (Admin)', responses: okRes('Restored default tokens') },
    },
    '/api/message-tokens/{id}': {
      put: {
        summary: 'Perbarui kata kunci / token sisipan cepat',
        parameters: [idParam()],
        requestBody: jsonReq({
          type: 'object',
          properties: { label: { type: 'string' }, token_text: { type: 'string' }, var_key: { type: 'string', nullable: true }, default_value: { type: 'string', nullable: true }, category: { type: 'string' }, description: { type: 'string', nullable: true }, session_id: { type: 'string', nullable: true }, sort_order: { type: 'integer' }, is_shared: { type: 'boolean' } },
        }),
        responses: okRes('Updated'),
      },
      delete: { summary: 'Hapus kata kunci / token sisipan cepat', parameters: [idParam()], responses: okRes('Deleted') },
    },
    '/api/auto-replies': {
      get: { summary: 'Daftar aturan auto-reply (sorted priority & hit_count)', parameters: pagedParams([qStr('session_id'), qStr('q'), qBool('isActive')]), responses: okRes('Paged rules') },
      post: {
        summary: 'Buat aturan auto-reply (smart/contains/exact/regex, priority, active_days, quote, fallback)',
        requestBody: jsonReq({
          type: 'object',
          required: ['session_id', 'reply_text'],
          properties: {
            session_id: { type: 'string' },
            keyword: { type: 'string' },
            match_type: { type: 'string', enum: ['smart', 'contains', 'exact', 'regex'] },
            reply_text: { type: 'string' },
            priority: { type: 'integer', default: 100 },
            active_days: { type: 'string', nullable: true },
            reply_as_quote: { type: 'boolean' },
            allow_groups: { type: 'boolean' },
            is_fallback: { type: 'boolean' },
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
    '/api/auto-replies/test': {
      post: {
        summary: 'Simulasi uji pencocokan kontekstual auto-reply tanpa mengirim pesan',
        requestBody: jsonReq({
          type: 'object',
          required: ['session_id', 'message'],
          properties: {
            session_id: { type: 'string' },
            message: { type: 'string' },
            is_group: { type: 'boolean' },
            only_draft: { type: 'boolean' },
            context_messages: { type: 'array', items: { type: 'object' } },
            draft_rule: { type: 'object' },
          },
        }),
        responses: okRes('Simulation result'),
      },
    },
    '/api/auto-replies/{id}': {
      get: { summary: 'Ambil detail satu aturan auto-reply', parameters: [idParam()], responses: okRes('Auto reply detail') },
      patch: {
        summary: 'Perbarui aturan auto-reply',
        parameters: [idParam()],
        requestBody: jsonReq({ type: 'object', properties: { keyword: { type: 'string' }, match_type: { type: 'string' }, reply_text: { type: 'string' }, priority: { type: 'integer' }, active_days: { type: 'string', nullable: true }, reply_as_quote: { type: 'boolean' }, allow_groups: { type: 'boolean' }, is_fallback: { type: 'boolean' }, is_active: { type: 'boolean' }, cooldown_seconds: { type: 'integer' } } }),
        responses: okRes('Updated'),
      },
      delete: { summary: 'Hapus aturan auto-reply', parameters: [idParam()], responses: okRes('Deleted') },
    },
    '/api/schedules': {
      get: { summary: 'Daftar pesan terjadwal tunggal', parameters: pagedParams([qStr('session_id'), qStr('status')]), responses: okRes('Paged schedules') },
      post: { summary: 'Jadwalkan satu pesan terpisah', requestBody: jsonReq({ $ref: '#/components/schemas/ScheduleRequest' }), responses: createdRes('Created') },
    },
    '/api/schedules/{id}': {
      get: { summary: 'Ambil detail jadwal pesan tunggal', parameters: [idParam()], responses: okRes('Schedule detail') },
      put: { summary: 'Perbarui jadwal pesan tunggal', parameters: [idParam()], requestBody: jsonReq({ $ref: '#/components/schemas/ScheduleRequest' }), responses: okRes('Updated') },
      delete: { summary: 'Hapus jadwal pesan tunggal', parameters: [idParam()], responses: okRes('Deleted') },
    },
    '/api/schedules/{id}/clone': {
      post: { summary: 'Duplikat jadwal pesan tunggal menjadi draft jadwal baru', parameters: [idParam()], requestBody: jsonReq({ type: 'object', properties: { scheduled_at: { type: 'string', format: 'date-time' } } }, false), responses: createdRes('Cloned schedule') },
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
          properties: { session_id: { type: 'string' }, title: { type: 'string' }, message_body: { type: 'string' }, target_mode: { type: 'string', enum: ['tag', 'contacts', 'csv'] }, tag_id: { type: 'integer' }, static_targets: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } }, recurrence: { type: 'string', enum: ['once', 'daily', 'weekly', 'monthly', 'cron'] }, cron_expression: { type: 'string', nullable: true }, scheduled_at: { type: 'string', format: 'date-time' }, quiet_hours_respect: { type: 'boolean' } },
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
    '/api/campaigns/{id}/runs/export': {
      get: { summary: 'Ekspor CSV riwayat eksekusi target campaign', parameters: [idParam()], responses: okRes('CSV export') },
    },
    '/api/flows': {
      get: { summary: 'Daftar chatbot flow multi-langkah', parameters: [qStr('session_id')], responses: okRes('Chatbot flows') },
      post: {
        summary: 'Buat chatbot flow multi-langkah (question/menu/http_lookup/handoff)',
        requestBody: jsonReq({ type: 'object', required: ['session_id', 'name', 'steps'], properties: { session_id: { type: 'string' }, name: { type: 'string' }, trigger_type: { type: 'string', enum: ['keyword', 'regex', 'fallback'] }, trigger_keyword: { type: 'string' }, steps: { type: 'array', items: { type: 'object' } }, timeout_minutes: { type: 'integer' }, priority: { type: 'integer' }, is_active: { type: 'boolean' } } }),
        responses: createdRes('Flow created'),
      },
    },
    '/api/flows/test': {
      post: {
        summary: 'Simulasi eksekusi chatbot flow multi-langkah tanpa mengubah state percakapan',
        requestBody: jsonReq({ type: 'object', properties: { flow_id: { type: 'integer' }, session_id: { type: 'string' }, message: { type: 'string' }, current_step_id: { type: 'string' }, context: { type: 'object', additionalProperties: true }, steps: { type: 'array', items: { type: 'object' } } } }),
        responses: okRes('Flow simulation result'),
      },
    },
    '/api/flows/{id}': {
      get: { summary: 'Ambil detail chatbot flow', parameters: [idParam()], responses: okRes('Flow detail') },
      put: { summary: 'Perbarui chatbot flow', parameters: [idParam()], requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Flow updated') },
      delete: { summary: 'Hapus chatbot flow', parameters: [idParam()], responses: okRes('Flow deleted') },
    },
    '/api/flows/{id}/states': {
      get: { summary: 'Daftar sesi percakapan aktif yang sedang berada di dalam chatbot flow', parameters: [idParam()], responses: okRes('Active flow states') },
      delete: { summary: 'Reset state aktif chatbot flow', parameters: [idParam(), qStr('peer')], responses: okRes('Flow states cleared') },
    },
    '/api/smart-synonyms': {
      get: { summary: 'Daftar kamus sinonim cerdas (global & per sesi)', parameters: [qStr('session_id')], responses: okRes('Smart synonyms') },
      post: { summary: 'Tambah entri kamus sinonim cerdas', requestBody: jsonReq({ type: 'object', required: ['canonical_key', 'synonyms'], properties: { session_id: { type: 'string', nullable: true }, canonical_key: { type: 'string' }, synonyms: { oneOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] }, is_active: { type: 'boolean' } } }), responses: createdRes('Synonym created') },
    },
    '/api/smart-synonyms/{id}': {
      put: { summary: 'Perbarui entri sinonim cerdas', parameters: [idParam()], requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Synonym updated') },
      delete: { summary: 'Hapus entri sinonim cerdas', parameters: [idParam()], responses: okRes('Synonym deleted') },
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
  };
}

function buildSystemUserPaths({ jsonReq, okRes, createdRes, csvRes, binRes, pagedParams, qStr, qBool, idParam }) {
  return {
    '/api/users': {
      get: { summary: 'Daftar pengguna konsol (admin)', parameters: pagedParams([qStr('q'), qStr('role'), qBool('isActive')]), responses: okRes('Users') },
      post: {
        summary: 'Buat pengguna konsol baru (admin)',
        requestBody: jsonReq({
          type: 'object',
          required: ['username', 'full_name', 'password'],
          properties: { username: { type: 'string' }, full_name: { type: 'string' }, password: { type: 'string' }, role: { type: 'string', enum: ['admin', 'user'] }, can_create_sessions: { type: 'boolean' }, max_sessions: { type: 'integer' }, is_active: { type: 'boolean' } },
        }),
        responses: createdRes('Created'),
      },
    },
    '/api/users/{userId}': {
      get: { summary: 'Detail pengguna beserta sesi terhubung (admin)', parameters: [idParam('userId')], responses: okRes('User detail') },
      patch: { summary: 'Ubah akun pengguna (admin)', parameters: [idParam('userId')], requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Updated') },
      delete: { summary: 'Hapus pengguna (admin)', parameters: [idParam('userId')], responses: okRes('Deleted') },
    },
    '/api/users/{userId}/sessions': {
      put: {
        summary: 'Atur penetapan sesi milik user (admin)',
        parameters: [idParam('userId')],
        requestBody: jsonReq({ type: 'object', required: ['assignments'], properties: { assignments: { type: 'array', items: { type: 'object' } } } }),
        responses: okRes('Assigned'),
      },
    },
    '/api/users/{userId}/unlock': {
      post: { summary: 'Buka kunci akun pengguna yang terkunci lockout (admin)', parameters: [idParam('userId')], responses: okRes('Unlocked') },
    },
    '/api/users/{userId}/reset-2fa': {
      post: { summary: 'Nonaktifkan paksa 2FA pengguna dan cabut seluruh sesi perangkatnya (admin)', parameters: [idParam('userId')], responses: okRes('2FA reset') },
    },
    '/api/system/metrics': {
      get: { summary: 'Metrik server, SQLite, penggunaan disk media/auth, BullMQ/Redis & grafik harian (admin)', responses: okRes('Metrics') },
    },
    '/api/system/settings': {
      get: { summary: 'Ambil konfigurasi gateway (admin)', responses: okRes('Settings') },
      put: { summary: 'Perbarui konfigurasi gateway (admin)', requestBody: jsonReq({ type: 'object', additionalProperties: true }), responses: okRes('Settings updated') },
    },
    '/api/system/blocklist': {
      get: { summary: 'Daftar nomor Global Blocklist (admin)', parameters: pagedParams([qStr('q')]), responses: okRes('Blocklist') },
      post: {
        summary: 'Tambah nomor ke Global Blocklist (admin)',
        requestBody: jsonReq({ type: 'object', required: ['phone_number'], properties: { phone_number: { type: 'string' }, reason: { type: 'string' } } }),
        responses: createdRes('Added to blocklist'),
      },
    },
    '/api/system/blocklist/{target}': {
      delete: { summary: 'Hapus nomor/ID dari Global Blocklist (admin)', parameters: [{ name: 'target', in: 'path', required: true, schema: { type: 'string' } }], responses: okRes('Removed') },
    },
    '/api/system/audit-logs': {
      get: { summary: 'Log audit aktivitas sistem (admin)', parameters: pagedParams([qStr('q'), qStr('action'), qStr('actor'), qStr('dateFrom'), qStr('dateTo')]), responses: okRes('Audit logs') },
    },
    '/api/system/audit-logs/export': {
      get: { summary: 'Ekspor log audit sistem ke CSV UTF-8 BOM (admin)', parameters: [qStr('q'), qStr('action'), qStr('actor'), qStr('dateFrom'), qStr('dateTo')], responses: csvRes('Audit CSV download') },
    },
    '/api/system/logs/prune': {
      post: { summary: 'Bersihkan log, file media lama & paksa batas disk media (admin)', requestBody: jsonReq({ type: 'object', properties: { days: { type: 'integer', minimum: 1 } } }, false), responses: okRes('Pruned') },
    },
    '/api/system/logs/files': {
      get: { summary: 'Daftar file log aplikasi pada direktori LOG_DIR (admin)', responses: okRes('Log files list') },
    },
    '/api/system/logs/files/{filename}': {
      get: { summary: 'Unduh file log tertentu secara aman (admin)', parameters: [{ name: 'filename', in: 'path', required: true, schema: { type: 'string' } }], responses: binRes('Log file', 'text/plain') },
    },
    '/api/system/backup': {
      get: {
        summary: 'Unduh snapshot cadangan database SQLite (.db / .db.gz / .db.gz.enc) dengan SHA-256 (admin)',
        parameters: [{ name: 'format', in: 'query', schema: { type: 'string', enum: ['db', 'db.gz', 'db.gz.enc'] } }],
        responses: binRes('SQLite backup archive', 'application/octet-stream'),
      },
    },
    '/api/system/backups': {
      get: { summary: 'Daftar riwayat arsip backup database SQLite beserta SHA-256 & manifest (admin)', responses: okRes('Backup history') },
    },
    '/api/system/backups/{id}/manifest': {
      get: { summary: 'Rincian manifest metadata & checksum arsip backup (admin)', parameters: [idParam()], responses: okRes('Backup manifest') },
    },
    '/api/system/backups/{id}/download': {
      get: { summary: 'Unduh file arsip backup tertentu dari riwayat (admin)', parameters: [idParam()], responses: binRes('Backup archive', 'application/octet-stream') },
    },
    '/api/system/backups/run': {
      post: {
        summary: 'Jalankan snapshot backup SQLite (.db / .db.gz / .db.gz.enc) dengan SHA-256 & manifest (admin)',
        requestBody: jsonReq({ type: 'object', properties: { format: { type: 'string', enum: ['db', 'db.gz', 'db.gz.enc'] }, encrypt: { type: 'boolean' } } }, false),
        responses: createdRes('Backup created'),
      },
    },
    '/api/system/backups/import/prepare': {
      post: {
        summary: 'Tahap 1 Import DB (Prepare): unggah streaming multipart ke staging, validasi magic bytes, integritas, skema & preview (admin)',
        responses: okRes('Import preview staged'),
      },
    },
    '/api/system/backups/import/commit': {
      post: {
        summary: 'Tahap 2 Import DB (Commit): eksekusi atomik dengan auto pre-import safety backup & rollback otomatis (admin)',
        requestBody: jsonReq({ type: 'object', required: ['prepare_token', 'confirm_text'], properties: { prepare_token: { type: 'string' }, confirm_text: { type: 'string' }, confirm_filename: { type: 'string' } } }),
        responses: okRes('Database import committed'),
      },
    },
    '/api/system/backups/import/{prepareToken}': {
      delete: {
        summary: 'Batalkan sesi staging import & bersihkan file sementara (admin)',
        parameters: [{ name: 'prepareToken', in: 'path', required: true, schema: { type: 'string' } }],
        responses: okRes('Staging cancelled'),
      },
    },
    '/api/system/backups/restore': {
      post: { summary: 'Pulihkan database SQLite dari arsip backup dengan PRAGMA integrity_check & pre-restore snapshot (admin)', requestBody: jsonReq({ type: 'object', properties: { backup_id: { type: 'integer' }, filename: { type: 'string' } } }), responses: okRes('Backup restored') },
    },
    '/api/system/backups/{id}': {
      delete: { summary: 'Hapus riwayat & file arsip backup dari penyimpanan (admin)', parameters: [idParam()], responses: okRes('Backup deleted') },
    },
    '/api/system/database/vacuum': {
      post: { summary: 'Optimasi & susutkan ukuran database SQLite dengan PRAGMA wal_checkpoint + VACUUM (admin)', responses: okRes('Vacuum complete') },
    },
    '/api/system/cache/prune': {
      post: { summary: 'Bersihkan cache sementara Chromium, .wwebjs_cache, dan ubin peta kedaluwarsa (admin)', responses: okRes('Caches pruned') },
    },
    '/api/system/webhooks/reset-circuits': {
      post: { summary: 'Reset seluruh status circuit breaker pengiriman webhook (admin)', responses: okRes('Circuits reset') },
    },
  };
}

function buildOpenApiSpec(origin = 'http://localhost:3000') {
  const h = createHelpers(origin);
  return {
    openapi: '3.0.3',
    info: {
      title: 'wa-multi-gateway REST API',
      version: '2.0.0',
      description:
        'Gateway WhatsApp Multi-Akun terisolasi per sesi dengan antrean anti-ban, Team Inbox multi-operator, enkripsi at-rest AES-256-GCM, 2FA TOTP, pencarian FTS5, analitik operasional, dan webhook HMAC-SHA256.',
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
            session_pool: { type: 'array', items: { type: 'string' } },
            session_category: { type: 'string' },
            routing_strategy: { type: 'string', enum: ['round_robin', 'least_used_quota', 'sticky_peer'] },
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
            groupMentions: { type: 'array', items: { type: 'string' } },
            sendSeen: { type: 'boolean' },
            sendAudioAsVoice: { type: 'boolean' },
            sendMediaAsDocument: { type: 'boolean' },
            sendMediaAsSticker: { type: 'boolean' },
            sendMediaAsHd: { type: 'boolean' },
            isViewOnce: { type: 'boolean' },
            sendVideoAsGif: { type: 'boolean' },
            idempotency_key: { type: 'string' },
            contact: {
              type: 'object',
              properties: { name: { type: 'string' }, phone: { type: 'string' }, vcard: { type: 'string' } },
            },
            location: {
              type: 'object',
              properties: { latitude: { type: 'number' }, longitude: { type: 'number' }, name: { type: 'string' }, address: { type: 'string' } },
            },
            poll: {
              type: 'object',
              properties: { title: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 12 }, allowMultipleAnswers: { type: 'boolean' } },
            },
            event: {
              type: 'object',
              properties: { name: { type: 'string' }, startTime: { type: 'string', format: 'date-time' }, endTime: { type: 'string', format: 'date-time' }, description: { type: 'string' }, location: { type: 'string' } },
            },
            template: {
              type: 'object',
              properties: { name: { type: 'string' }, language: { type: 'object' }, components: { type: 'array', items: { type: 'object' } } },
            },
            interactive: {
              type: 'object',
              properties: { type: { type: 'string' }, body: { type: 'object' }, action: { type: 'object' } },
            },
          },
        },
        BulkSendRequest: {
          type: 'object',
          properties: {
            session_id: { type: 'string' },
            session_pool: { type: 'array', items: { type: 'string' } },
            session_category: { type: 'string' },
            routing_strategy: { type: 'string', enum: ['round_robin', 'least_used_quota', 'sticky_peer'] },
            recipients: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } },
            tag_id: { type: 'integer' },
            contact_ids: { type: 'array', items: { type: 'integer' } },
            message: { type: 'string' },
            template_id: { type: 'integer' },
            variants: { type: 'array', items: { type: 'string' } },
            mediaUrl: { type: 'string' },
            mediaBase64: { type: 'string' },
            mimetype: { type: 'string' },
            filename: { type: 'string' },
            caption: { type: 'string' },
            mediaItems: { type: 'array', items: { $ref: '#/components/schemas/MediaItem' } },
            sendAudioAsVoice: { type: 'boolean' },
            sendMediaAsDocument: { type: 'boolean' },
            sendMediaAsSticker: { type: 'boolean' },
            sendMediaAsHd: { type: 'boolean' },
            isViewOnce: { type: 'boolean' },
            sendVideoAsGif: { type: 'boolean' },
            contact: { type: 'object', properties: { name: { type: 'string' }, phone: { type: 'string' }, vcard: { type: 'string' } } },
            location: { type: 'object', properties: { latitude: { type: 'number' }, longitude: { type: 'number' }, name: { type: 'string' }, address: { type: 'string' } } },
            poll: { type: 'object', properties: { title: { type: 'string' }, options: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 12 }, allowMultipleAnswers: { type: 'boolean' } } },
            event: {
              type: 'object',
              properties: { name: { type: 'string' }, startTime: { type: 'string', format: 'date-time' }, endTime: { type: 'string', format: 'date-time' }, description: { type: 'string' }, location: { type: 'string' } },
            },
            template: {
              type: 'object',
              properties: { name: { type: 'string' }, language: { type: 'object' }, components: { type: 'array', items: { type: 'object' } } },
            },
            interactive: {
              type: 'object',
              properties: { type: { type: 'string' }, body: { type: 'object' }, action: { type: 'object' } },
            },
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
      ...buildCorePaths(h),
      ...buildAuthPaths(h),
      ...buildSessionGroupPaths(h),
      ...buildContactPaths(h),
      ...buildMessageInboxPaths(h),
      ...buildAutomationPaths(h),
      ...buildSystemUserPaths(h),
    },
  };
}

function resolveFolderGroup(apiPath) {
  if (apiPath.startsWith('/api/auth')) return 'Auth & 2FA';
  if (apiPath.includes('/contacts') || apiPath.includes('/tags')) return 'Contacts & Tags';
  if (apiPath.includes('/groups')) return 'WhatsApp Groups';
  if (apiPath.startsWith('/api/sessions')) return 'Sessions, Status & Profile';
  if (apiPath.includes('/conversations') || apiPath.includes('/inbox') || apiPath.includes('/notes') || apiPath === '/api/messages/star') return 'Team Inbox';
  if (apiPath.startsWith('/api/messages')) return 'Messages, Queues & Analytics';
  if (apiPath.startsWith('/api/templates') || apiPath.startsWith('/api/message-tokens') || apiPath.startsWith('/api/auto-replies') || apiPath.startsWith('/api/schedules') || apiPath.startsWith('/api/campaigns') || apiPath.startsWith('/api/flows') || apiPath.startsWith('/api/smart-synonyms')) return 'Automation & Campaigns';
  if (apiPath.startsWith('/api/users') || apiPath.startsWith('/api/system')) return 'System & Admin';
  return 'Health & Docs';
}

function buildPostmanSampleBody(op, specSchemas) {
  const schema = op?.requestBody?.content?.['application/json']?.schema;
  if (!schema) return null;
  if (schema.$ref) {
    const refName = schema.$ref.split('/').pop();
    const resolved = specSchemas?.[refName];
    if (resolved?.properties) {
      const sample = {};
      for (const [k, v] of Object.entries(resolved.properties)) {
        if (v.example !== undefined) sample[k] = v.example;
        else if (k === 'session_id') sample[k] = '{{sessionId}}';
        else if (v.type === 'string') sample[k] = '';
        else if (v.type === 'boolean') sample[k] = false;
      }
      return JSON.stringify(sample, null, 2);
    }
  }
  if (schema.properties) {
    const sample = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      if (v.example !== undefined) sample[k] = v.example;
      else if (k === 'session_id') sample[k] = '{{sessionId}}';
      else if (v.default !== undefined) sample[k] = v.default;
      else if (v.type === 'string') sample[k] = '';
      else if (v.type === 'boolean') sample[k] = false;
      else if (v.type === 'integer' || v.type === 'number') sample[k] = 0;
      else if (v.type === 'array') sample[k] = [];
    }
    return JSON.stringify(sample, null, 2);
  }
  return '{}';
}

function buildPostmanCollection(origin = 'http://localhost:3000') {
  const spec = buildOpenApiSpec(origin);
  const folders = new Map();

  for (const [rawPath, methodsMap] of Object.entries(spec.paths)) {
    const folderName = resolveFolderGroup(rawPath);
    if (!folders.has(folderName)) folders.set(folderName, []);

    const postmanPath = rawPath.replace(/\{([^}]+)\}/g, ':$1');
    const pathSegments = postmanPath.replace(/^\/+/, '').split('/').filter(Boolean);
    const pathVars = Array.from(rawPath.matchAll(/\{([^}]+)\}/g)).map((m) => ({
      key: m[1],
      value: m[1] === 'sessionId' ? '{{sessionId}}' : '',
    }));

    for (const [method, op] of Object.entries(methodsMap)) {
      const upperMethod = method.toUpperCase();
      const queryParams = (op.parameters || [])
        .filter((p) => p.in === 'query')
        .map((p) => ({
          key: p.name,
          value: p.name === 'session_id' ? '{{sessionId}}' : p.schema?.default !== undefined ? String(p.schema.default) : '',
          disabled: p.name !== 'session_id',
        }));

      const rawBody = ['POST', 'PUT', 'PATCH'].includes(upperMethod)
        ? buildPostmanSampleBody(op, spec.components?.schemas)
        : null;

      folders.get(folderName).push({
        name: op.summary || `${upperMethod} ${rawPath}`,
        request: {
          method: upperMethod,
          header: rawBody ? [{ key: 'Content-Type', value: 'application/json' }] : [],
          url: {
            raw: `{{baseUrl}}${postmanPath}`,
            host: ['{{baseUrl}}'],
            path: pathSegments,
            ...(pathVars.length > 0 ? { variable: pathVars } : {}),
            ...(queryParams.length > 0 ? { query: queryParams } : {}),
          },
          ...(rawBody
            ? {
                body: {
                  mode: 'raw',
                  raw: rawBody,
                  options: { raw: { language: 'json' } },
                },
              }
            : {}),
        },
      });
    }
  }

  return {
    info: {
      name: spec.info.title,
      description: spec.info.description,
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    auth: {
      type: 'apikey',
      apikey: [
        { key: 'key', value: 'X-API-Key', type: 'string' },
        { key: 'value', value: '{{apiKey}}', type: 'string' },
      ],
    },
    variable: [
      { key: 'baseUrl', value: origin, type: 'string' },
      { key: 'apiKey', value: 'YOUR_SESSION_OR_SCOPED_API_KEY', type: 'string' },
      { key: 'sessionId', value: 'cs-utama', type: 'string' },
    ],
    item: Array.from(folders.entries()).map(([name, items]) => ({
      name,
      item: items,
    })),
  };
}

module.exports = {
  buildOpenApiSpec,
  buildPostmanCollection,
};
