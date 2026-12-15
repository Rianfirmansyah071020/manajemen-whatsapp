'use strict';

/**
 * Generator Dokumentasi Sistem Lengkap — wa-multi-gateway
 *
 * Menjalankan instance server & database SQLite sementara yang terisolasi penuh
 * (tanpa menyentuh data/gateway.db atau server aktif), menanamkan data demo netral
 * bebas data pribadi dan bebas teks RSUD Pariaman/RSUD, mengambil screenshot aktual
 * seluruh modul melalui Puppeteer, lalu menyusun HTML 12 Bab dan mencetak PDF A4 ke:
 *   docs/Dokumentasi-Lengkap-WA-Multi-Gateway.pdf
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const puppeteer = require('puppeteer');

const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_PDF_PATH = path.join(ROOT_DIR, 'docs', 'Dokumentasi-Lengkap-WA-Multi-Gateway.pdf');

// Siapkan lingkungan terisolasi sebelum memuat modul src/app
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gw-docs-'));
const sandboxDbPath = path.join(tmpDir, 'gateway.db');
const sandboxMediaDir = path.join(tmpDir, 'media');
const sandboxBackupsDir = path.join(tmpDir, 'backups');
const sandboxLogsDir = path.join(tmpDir, 'logs');
const sandboxGeoDir = path.join(tmpDir, 'geo_cache');
const sandboxAuthDir = path.join(tmpDir, 'wwebjs_auth');
const sandboxCacheDir = path.join(tmpDir, 'wwebjs_cache');
const screenshotsDir = path.join(tmpDir, 'screenshots');

[
  sandboxMediaDir,
  sandboxBackupsDir,
  sandboxLogsDir,
  sandboxGeoDir,
  sandboxAuthDir,
  sandboxCacheDir,
  screenshotsDir,
].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

process.env.NODE_ENV = 'test';
process.env.ENABLE_TEST_FILE_LOG = 'true';
process.env.REDIS_ENABLED = 'false';
process.env.PORT = '0';
process.env.SQLITE_DB_PATH = sandboxDbPath;
process.env.MEDIA_STORAGE_PATH = sandboxMediaDir;
process.env.AUTO_BACKUP_DIR = sandboxBackupsDir;
process.env.GEO_CACHE_DIR = sandboxGeoDir;
process.env.LOG_DIR = sandboxLogsDir;
process.env.WA_AUTH_PATH = sandboxAuthDir;
process.env.WWEBJS_CACHE_PATH = sandboxCacheDir;
process.env.MASTER_API_KEY = 'wa-docs-master-key-demo-only-32chars';
process.env.AUTH_TOKEN_SECRET = 'wa-docs-jwt-secret-demo-only-32chars';
process.env.DATA_ENCRYPTION_KEY = 'wa-docs-enc-key-demo-only-distinct32';
process.env.COOKIE_SECURE = 'false';
process.env.ALLOW_PUBLIC_REGISTRATION = 'true';
process.env.REGISTRATION_DEFAULT_CAN_CREATE = 'true';
process.env.REGISTRATION_DEFAULT_MAX_SESSIONS = '3';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'GatewayDoc#2026';
process.env.INITIAL_ADMIN_NAME = 'Administrator Gateway';
process.env.DISABLE_AUTO_HISTORY_SYNC = 'true';
process.env.GLOBAL_API_RATE_LIMIT_MAX = '0';
process.env.API_RATE_LIMIT_MAX = '0';
process.env.LOGIN_IP_RATE_LIMIT_MAX = '0';
process.env.REGISTER_IP_RATE_LIMIT_MAX = '0';
process.env.LOG_FORMAT = 'text';

const db = require('../src/config/db');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const BackupService = require('../src/services/BackupService');
const { createApp } = require('../src/app');
const { resolveExecutablePath } = require('../src/services/drivers/WwebjsDriver');
const { buildOpenApiSpec } = require('../src/utils/openapiSpec');
const { appendFileLog, flushFileLogs } = require('../src/utils/logger');
const { loginLimiter } = require('../src/controllers/authController');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function launchBrowser() {
  const executablePath = resolveExecutablePath();
  return puppeteer.launch({
    headless: 'new',
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
  });
}

/**
 * Menghasilkan tile PNG grid peta 256x256 lokal agar Leaflet tetap tampil bersih
 * meski jaringan tile OpenStreetMap eksternal tidak tersedia saat mode offline.
 */
function buildFallbackMapTilePng(z, x, y) {
  const w = 256;
  const h = 256;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let row = 0; row < h; row += 1) {
    const lineStart = row * (w * 4 + 1);
    raw[lineStart] = 0;
    for (let col = 0; col < w; col += 1) {
      const idx = lineStart + 1 + col * 4;
      let r = 242;
      let g = 239;
      let b = 233;
      const isMajorRoad = (col + x * 13) % 128 < 4 || (row + y * 17) % 128 < 4;
      const isMinorRoad = col % 64 < 2 || row % 64 < 2;
      const isPark = ((col + row + x * 7 + y * 11) % 256) < 42 && (col % 128 > 24 && col % 128 < 96) && (row % 128 > 24 && row % 128 < 96);
      if (isMajorRoad) {
        r = 251;
        g = 216;
        b = 148;
      } else if (isMinorRoad) {
        r = 255;
        g = 255;
        b = 255;
      } else if (isPark) {
        r = 214;
        g = 237;
        b = 204;
      }
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
      raw[idx + 3] = 255;
    }
  }

  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function seedGeoTilesForNeutralCoords() {
  // Jakarta Pusat (-6.175392, 106.827153) pada zoom 15 dan 16
  for (const [z, cx, cy] of [
    [16, 52216, 33898],
    [15, 26108, 16949],
  ]) {
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dy = -3; dy <= 3; dy += 1) {
        const tx = cx + dx;
        const ty = cy + dy;
        const dir = path.join(sandboxGeoDir, String(z), String(tx));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${ty}.png`), buildFallbackMapTilePng(z, tx, ty));
      }
    }
  }
}

/**
 * Mengisi database sandbox dengan data demo netral & realistis.
 */
function seedSandboxDatabase() {
  const sqlite = db.getDb();

  // 1. Pastikan 3 token bawaan bernuansa RSUD diganti menjadi token instansi netral di sandbox
  sqlite
    .prepare(
      `UPDATE message_tokens
       SET label = ?, token_text = ?, var_key = ?, default_value = ?, description = ?
       WHERE var_key = 'nama_rs'`
    )
    .run(
      '{{nama_instansi}}',
      '{{nama_instansi}}',
      'nama_instansi',
      'Pusat Layanan Terpadu Nusantara',
      'Nama resmi instansi/organisasi (otomatis terisi saat kirim)'
    );
  sqlite
    .prepare(
      `UPDATE message_tokens
       SET label = ?, token_text = ?, var_key = ?, default_value = ?, description = ?
       WHERE var_key = 'footer_rsud'`
    )
    .run(
      '{{footer_layanan}}',
      '{{footer_layanan}}',
      'footer_layanan',
      'Pusat Layanan Terpadu - Informasi Resmi',
      'Identitas instansi untuk catatan kaki pesan'
    );
  sqlite
    .prepare(
      `UPDATE message_tokens
       SET label = ?, token_text = ?, var_key = ?, default_value = ?, description = ?
       WHERE var_key = 'alamat_rs'`
    )
    .run(
      '{{alamat_kantor}}',
      '{{alamat_kantor}}',
      'alamat_kantor',
      'Jl. Merdeka Raya No. 10, Jakarta Pusat',
      'Alamat lengkap lokasi kantor/instansi'
    );
  db.invalidateMessageTokenCache();

  // 2. Pengaturan Gateway Demo
  db.setGatewaySettings({
    queue_min_delay_ms: 2500,
    queue_max_delay_ms: 5500,
    queue_batch_every: 20,
    queue_batch_cooldown_ms: 30000,
    typing_simulation: 1,
    quiet_hours_enabled: 1,
    quiet_hours_start: '21:00',
    quiet_hours_end: '07:00',
    default_daily_limit: 500,
    auto_optout_enabled: 1,
    global_optout_enabled: 0,
    auto_optout_keywords: 'STOP,BERHENTI,UNSUB,UNSUBSCRIBE',
    auto_optout_resubscribe_keywords: 'MULAI,AKTIFKAN,SUBSCRIBE',
    human_handoff_minutes: 60,
    human_handoff_on_manual_reply: 1,
    allow_public_registration: 1,
    registration_default_can_create: 1,
    registration_default_max_sessions: 3,
    log_retention_days: 90,
    auto_prune_logs: 1,
    auto_backup_enabled: 1,
    auto_backup_encrypt: 1,
    auto_backup_interval_hours: 24,
    auto_backup_keep_count: 14,
    auto_backup_cron: '0 2 * * *',
    allow_insecure_tls_hosts: '192.168.25.16,api.internal.local:8443',
    allow_insecure_internal_tls: 1,
  });

  // 3. Pengguna Demo (Pola A & Pola B)
  const AuthService = require('../src/services/AuthService');
  const opPassword = AuthService.hashPassword('OperatorDemo#2026');
  const agentPassword = AuthService.hashPassword('AgentDemo#2026');
  const opUser = db.createUser({
    username: 'op_layanan',
    password_hash: opPassword,
    full_name: 'Operator Unit Layanan',
    role: 'user',
    can_create_sessions: true,
    max_sessions: 3,
    is_active: true,
  });
  const agentUser = db.createUser({
    username: 'agent_cs',
    password_hash: agentPassword,
    full_name: 'Petugas Frontdesk',
    role: 'user',
    can_create_sessions: false,
    max_sessions: 0,
    is_active: true,
  });

  // 4. Sesi WhatsApp Demo (Multi-Driver)
  db.createSession({
    session_id: 'layanan-utama',
    account_name: 'Layanan Informasi Utama',
    category: 'layanan',
    phone_number: '628110000101',
    status: 'connected',
    driver_type: 'wwebjs',
    api_key: 'wa_sk_demo_layanan_utama_9f3a2c1188',
    webhook_url: 'https://api.internal.local/wa-webhook',
    webhook_secret: 'whsec_demo_layanan_001',
    daily_limit: 500,
    hourly_limit: 80,
    idle_hibernate_minutes: 30,
  });
  db.createSession({
    session_id: 'notif-sistem',
    account_name: 'Notifikasi Otomatis',
    category: 'notifikasi',
    phone_number: '628110000102',
    status: 'connected',
    driver_type: 'wwebjs',
    api_key: 'wa_sk_demo_notif_sistem_4b81e22019',
    webhook_url: 'https://queue.internal.local/events',
    daily_limit: 1000,
    hourly_limit: 120,
    warmup_enabled: true,
    warmup_initial_limit: 50,
    warmup_daily_increment: 50,
    warmup_max_limit: 800,
  });
  db.createSession({
    session_id: 'cloud-resmi',
    account_name: 'WhatsApp Cloud Resmi',
    category: 'resmi',
    phone_number: '628110000103',
    status: 'connected',
    driver_type: 'cloud_api',
    driver_config: {
      phoneNumberId: '104928172635',
      wabaId: '987654321001',
      verifyToken: 'meta_verify_demo_2026',
      graphVersion: 'v21.0',
      accessToken: 'EAAG_DEMO_ACCESS_TOKEN_REDACTED',
      appSecret: 'meta_app_secret_demo_redacted',
    },
    api_key: 'wa_sk_demo_cloud_resmi_7c52d90144',
    daily_limit: 2000,
  });
  db.createSession({
    session_id: 'saluran-cadangan',
    account_name: 'Saluran Cadangan Unit',
    category: 'cadangan',
    phone_number: '628110000104',
    status: 'disconnected',
    driver_type: 'wwebjs',
    api_key: 'wa_sk_demo_cadangan_3a19b55082',
    daily_limit: 300,
  });

  // Penugasan Pola A
  db.assignUserToSession({ user_id: opUser.id, session_id: 'layanan-utama', permission: 'operator' });
  db.assignUserToSession({ user_id: opUser.id, session_id: 'notif-sistem', permission: 'viewer' });
  db.assignUserToSession({ user_id: agentUser.id, session_id: 'layanan-utama', permission: 'agent' });

  // 5. Multi-Webhook Endpoints & Webhook Logs
  db.createWebhookEndpoint({
    session_id: 'layanan-utama',
    name: 'CRM Layanan Terpadu',
    url: 'https://crm.internal.local/webhook/whatsapp',
    events: ['message.received', 'message.sent', 'message.ack'],
    max_retries: 3,
    timeout_ms: 8000,
    is_active: true,
  });
  db.createWebhookEndpoint({
    session_id: 'layanan-utama',
    name: 'Monitoring Antrean API',
    url: 'https://ops.internal.local/hooks/wa',
    events: ['message.failed', 'session.disconnected'],
    max_retries: 5,
    timeout_ms: 5000,
    is_active: true,
  });
  db.createWebhookLog({
    session_id: 'layanan-utama',
    event: 'message.sent',
    target_url: 'https://crm.internal.local/webhook/whatsapp',
    status: 'delivered',
    success: true,
    http_status: 200,
    attempt: 1,
    payload_json: JSON.stringify({ event: 'message.sent', session_id: 'layanan-utama', to: '6281200001001' }),
    response_snippet: '{"ok":true}',
  });
  db.createWebhookLog({
    session_id: 'layanan-utama',
    event: 'webhook.test',
    target_url: 'https://api.internal.local/wa-webhook',
    status: 'delivered',
    success: true,
    http_status: 200,
    attempt: 1,
    payload_json: JSON.stringify({ event: 'webhook.test', session_id: 'layanan-utama' }),
    response_snippet: '{"received":true}',
  });

  // 6. Kontak, Tag & Grup WA
  const tagVip = db.createContactTag({ session_id: 'layanan-utama', name: 'Pelanggan Prioritas', color: '#4318ff' });
  const tagJadwal = db.createContactTag({ session_id: 'layanan-utama', name: 'Pengingat Jadwal', color: '#047857' });
  const tagMitra = db.createContactTag({ session_id: 'layanan-utama', name: 'Mitra Eksternal', color: '#b45309' });

  const c1 = db.upsertSessionContact({
    session_id: 'layanan-utama',
    phone_number: '6281200001001',
    name: 'Ahmad Fauzi',
    notes: 'Terdaftar layanan konsultasi pagi',
    custom_fields: { unit: 'Layanan Umum', kota: 'Jakarta' },
    tagIds: [tagVip.id, tagJadwal.id],
  });
  db.upsertSessionContact({
    session_id: 'layanan-utama',
    phone_number: '6281200001002',
    name: 'Siti Rahmawati',
    notes: 'Konfirmasi via WhatsApp',
    custom_fields: { unit: 'Administrasi', kota: 'Bandung' },
    tagIds: [tagJadwal.id],
  });
  db.upsertSessionContact({
    session_id: 'layanan-utama',
    phone_number: '6281200001003',
    name: 'Budi Santoso',
    notes: 'Koordinator mitra wilayah',
    custom_fields: { unit: 'Kemitraan', kota: 'Surabaya' },
    tagIds: [tagMitra.id],
  });
  db.upsertSessionContact({
    session_id: 'layanan-utama',
    phone_number: '6281200001004',
    name: 'Dewi Lestari',
    notes: 'Pelanggan aktif notifikasi dokumen',
    custom_fields: { unit: 'Verifikasi Berkas', kota: 'Semarang' },
    tagIds: [tagVip.id],
  });
  db.upsertSessionContact({
    session_id: 'layanan-utama',
    phone_number: '6281200001005',
    name: 'Hendra Wijaya',
    notes: 'Berhenti langganan broadcast via STOP',
    is_opted_out: true,
    custom_fields: { unit: 'Umum' },
  });

  db.upsertSessionGroups('layanan-utama', [
    {
      group_jid: '120363000000111@g.us',
      name: 'Koordinasi Tim Layanan Utama',
      participant_count: 18,
    },
    {
      group_jid: '120363000000222@g.us',
      name: 'Grup Informasi Mitra Wilayah',
      participant_count: 42,
    },
    {
      group_jid: '120363000000333@g.us',
      name: 'Monitoring Operasional Harian',
      participant_count: 12,
    },
  ]);

  db.addGlobalBlocklist({
    phone_number: '6281999990001',
    reason: 'Nomor uji nonaktif / permintaan opt-out permanen',
    source: 'manual',
    created_by_user_id: 1,
  });

  // 7. Outbound-Only Message Logs tersebar 7 hari untuk Analitik, Riwayat & Live Inbox
  const peers = [
    { num: '6281200001001', name: 'Ahmad Fauzi', sid: 'layanan-utama', src: 'dashboard', status: 'read', msg: 'Halo Ahmad Fauzi, jadwal layanan Anda hari ini pukul 09.00 WIB di Loket 2.' },
    { num: '6281200001002', name: 'Siti Rahmawati', sid: 'layanan-utama', src: 'api', status: 'delivered', msg: 'Kode verifikasi layanan Anda: 482910. Berlaku 10 menit.' },
    { num: '6281200001003', name: 'Budi Santoso', sid: 'notif-sistem', src: 'automation', status: 'read', msg: 'Pengingat rapat koordinasi mingguan pukul 13.30 WIB.' },
    { num: '6281200001004', name: 'Dewi Lestari', sid: 'layanan-utama', src: 'dashboard', status: 'sent', msg: 'Dokumen pengajuan Anda telah selesai diverifikasi dan siap diunduh.' },
    { num: '6281200001006', name: 'Rina Kusuma', sid: 'cloud-resmi', src: 'api', status: 'read', msg: 'Konfirmasi tiket layanan #TKT-2048 telah diterima oleh sistem.' },
    { num: '6281200001007', name: 'Fajar Nugroho', sid: 'layanan-utama', src: 'api', status: 'failed', msg: 'Notifikasi status permohonan #REQ-8821.' },
  ];

  let msgSeq = 1;
  for (let dayOffset = 6; dayOffset >= 0; dayOffset -= 1) {
    const countForDay = dayOffset === 0 ? 10 : dayOffset === 2 ? 12 : 6;
    for (let j = 0; j < countForDay; j += 1) {
      const p = peers[(dayOffset + j) % peers.length];
      const d = new Date(Date.now() - dayOffset * 86400000 - ((j * 3600000) % 43200000));
      const createdAt = d.toISOString().replace('T', ' ').slice(0, 19);
      const st = j === countForDay - 1 && dayOffset <= 1 ? 'failed' : p.status;
      const waId = st === 'failed' ? null : `true_${p.num}@c.us_DEMO${String(msgSeq++).padStart(4, '0')}`;
      const trig = p.src === 'api' ? 'apikey:wa_ak_dem' : p.src === 'automation' ? 'campaign:1:admin' : 'user:admin';
      const errMsg = st === 'failed' ? 'Nomor tidak terdaftar di WhatsApp atau timeout pengiriman' : null;
      const createdLog = db.createMessageLog({
        session_id: p.sid,
        direction: 'outbound',
        target_number: p.num,
        content: p.msg,
        message_type: 'text',
        status: st,
        source_channel: p.src,
        api_key_prefix: p.src === 'api' ? 'wa_sk_demo' : null,
        triggered_by: trig,
        wa_message_id: waId,
        error_message: errMsg,
      });
      if (createdLog?.id) {
        sqlite.prepare('UPDATE message_logs SET created_at = ? WHERE id = ?').run(createdAt, createdLog.id);
        sqlite
          .prepare('UPDATE conversations SET last_at = ? WHERE session_id = ? AND peer_key = ?')
          .run(createdAt, p.sid, p.num);
      }
      if (dayOffset === 0 && j < 4) {
        const followAt = new Date(d.getTime() + 180000).toISOString().replace('T', ' ').slice(0, 19);
        const followLog = db.createMessageLog({
          session_id: p.sid,
          direction: 'outbound',
          target_number: p.num,
          content: 'Terima kasih telah menghubungi Layanan Informasi Utama. Ada dokumen tambahan yang diperlukan?',
          message_type: 'text',
          status: 'read',
          source_channel: 'dashboard',
          triggered_by: 'user:admin',
          wa_message_id: `true_${p.num}@c.us_DEMO${String(msgSeq++).padStart(4, '0')}`,
        });
        if (followLog?.id) {
          sqlite.prepare('UPDATE message_logs SET created_at = ? WHERE id = ?').run(followAt, followLog.id);
        }
      }
    }
  }

  // Metadata tiket & catatan internal di Live Inbox
  db.upsertConversationMeta('layanan-utama', '6281200001001', {
    assigned_user_id: opUser.id,
    ticket_status: 'open',
  });
  db.setConversationHumanHandoff('layanan-utama', '6281200001001', 45);
  db.upsertConversationMeta('layanan-utama', '6281200001002', {
    assigned_user_id: agentUser.id,
    ticket_status: 'pending',
  });
  db.addInternalNote({
    session_id: 'layanan-utama',
    peer: '6281200001001',
    author_user_id: 1,
    author_name: 'admin',
    content: 'Mohon @op_layanan konfirmasi ulang berkas sebelum pukul 14.00 WIB.',
  });

  // Rebuild FTS5 agar pencarian pesan langsung aktif
  try {
    sqlite.exec("INSERT INTO message_logs_fts(message_logs_fts) VALUES('rebuild');");
    sqlite.exec("INSERT INTO session_contacts_fts(session_contacts_fts) VALUES('rebuild');");
  } catch {}

  // 8. API Send Logs (Tab Log Kirim API)
  const apiSamples = [
    ['req_demo_001', 'layanan-utama', '/api/messages/send', 'apikey', 'session_key', 'layanan-utama', 'wa_sk_demo...c1188', '6281200001002', 'text', 'Kode verifikasi layanan Anda: 482910', 202, 'accepted', 2, null, '127.0.0.1', 18],
    ['req_demo_002', 'cloud-resmi', '/api/messages/send', 'apikey', 'scoped_key', 'Integrasi Backend', 'wa_ak_demo...9a12', '6281200001006', 'text', 'Konfirmasi tiket layanan #TKT-2048', 202, 'accepted', 5, null, '10.10.2.15', 24],
    ['req_demo_003', 'layanan-utama', '/api/messages/send', 'apikey', 'session_key', 'layanan-utama', 'wa_sk_demo...c1188', '6281200001002', 'text', 'Kode verifikasi layanan Anda: 482910', 200, 'deduplicated', 2, null, '127.0.0.1', 6],
    ['req_demo_004', 'layanan-utama', '/api/messages/send', 'apikey', 'invalid_key', null, 'wa_sk_bad...0000', '6281200001007', 'text', 'Notifikasi uji gagal autentikasi', 401, 'rejected', null, 'API key tidak valid atau dicabut', '10.10.2.99', 4],
    ['req_demo_005', 'notif-sistem', '/api/messages/send-bulk', 'apikey', 'master_key', 'Master Key', 'master', '6281200001003', 'text', 'Pengingat rapat koordinasi mingguan', 202, 'accepted', 3, null, '127.0.0.1', 31],
  ];
  apiSamples.forEach((row) => {
    db.createApiSendLog({
      request_id: row[0],
      session_id: row[1],
      endpoint: row[2],
      auth_type: row[3],
      key_type: row[4],
      key_label: row[5],
      key_fingerprint: row[6],
      target_number: row[7],
      message_type: row[8],
      content_preview: row[9],
      http_status: row[10],
      outcome: row[11],
      message_log_id: row[12],
      error_message: row[13],
      client_ip: row[14],
      latency_ms: row[15],
    });
  });

  // 9. Template, Auto-Reply, Chatbot Flow, Sinonim, Campaign & Jadwal
  db.createTemplate({
    owner_user_id: 1,
    title: 'Pengingat Jadwal Layanan',
    category: 'layanan',
    session_id: 'layanan-utama',
    is_shared: true,
    body: '{Halo|Selamat {{sapaan_waktu}}} {{nama|Bapak/Ibu}}, jadwal layanan Anda di {{poli|Unit Layanan}} tercatat pada {{tanggal_hari_ini}}.',
    variants: [
      'Yth. {{nama|Bapak/Ibu}}, mohon hadir sesuai jadwal {{poli|layanan}} hari ini. {{footer_layanan}}',
    ],
  });
  db.createTemplate({
    owner_user_id: 1,
    title: 'Konfirmasi Penerimaan Berkas',
    category: 'administrasi',
    session_id: null,
    is_shared: true,
    body: 'Terima kasih {{nama|Bapak/Ibu}}, berkas Anda telah diverifikasi oleh {{nama_instansi}}.',
    variants: [],
  });

  db.createAutoReply({
    session_id: 'layanan-utama',
    keyword: 'halo, hai, info jadwal',
    match_type: 'smart',
    reply_text: 'Selamat {{sapaan_waktu}} {{nama|Bapak/Ibu}}, ada yang bisa dibantu oleh tim {{nama_instansi}}?',
    priority: 10,
    cooldown_seconds: 30,
    is_active: true,
    reply_as_quote: true,
  });
  db.createAutoReply({
    session_id: 'layanan-utama',
    keyword: 'lokasi, alamat kantor',
    match_type: 'contains',
    reply_text: 'Lokasi kami berada di {{alamat_kantor}}. Jam operasional: {{jam_pendaftaran}}.',
    priority: 20,
    cooldown_seconds: 60,
    is_active: true,
    reply_as_quote: true,
  });

  db.createChatbotFlow({
    session_id: 'layanan-utama',
    name: 'Menu Layanan & Status Tiket',
    trigger_type: 'keyword',
    trigger_keyword: 'menu layanan, cek antrean',
    timeout_minutes: 30,
    is_active: true,
    steps: [
      {
        id: 'menu_utama',
        type: 'menu',
        prompt: 'Selamat datang di Layanan Informasi.\nBalas angka:\n1. Cek Status Tiket\n2. Hubungi Petugas',
        branches: [
          { match: '1', next: 'tanya_kode' },
          { match: '2', next: 'eskalasi' },
        ],
      },
      { id: 'tanya_kode', type: 'question', variable: 'kode', prompt: 'Ketik nomor tiket Anda:', next: 'lookup_api' },
      {
        id: 'lookup_api',
        type: 'http_lookup',
        http: { urlTemplate: 'https://api.internal.local/status?kode={{kode}}', method: 'GET', resultVar: 'tiket' },
        next: 'hasil',
      },
      { id: 'hasil', type: 'message', prompt: 'Status tiket {{kode}}: {{tiket_status}}.' },
      { id: 'eskalasi', type: 'handoff', prompt: 'Percakapan Anda diteruskan ke petugas kami.' },
    ],
  });

  db.createSmartSynonym({
    session_id: null,
    canonical_key: 'jadwal_layanan',
    synonyms: ['jadwal', 'jam buka', 'operasional', 'antrean', 'registrasi'],
  });
  db.createSmartSynonym({
    session_id: 'layanan-utama',
    canonical_key: 'berkas_syarat',
    synonyms: ['syarat', 'dokumen', 'persyaratan', 'lampiran'],
  });

  const futureIso = new Date(Date.now() + 86400000).toISOString();
  db.createScheduledCampaign({
    session_id: 'layanan-utama',
    title: 'Pengingat Harian Layanan Terjadwal',
    target_mode: 'tag',
    tag_id: tagJadwal.id,
    static_targets: [{ phone: '6281200001001', nama: 'Ahmad Fauzi' }],
    message_body: '{Halo|Selamat {{sapaan_waktu}}} {{nama|Bapak/Ibu}}, ini pengingat jadwal layanan Anda besok.',
    recurrence: 'cron',
    cron_expression: '0 8 * * 1-5',
    scheduled_at: futureIso,
    total_targets: 2,
    created_by: 'admin',
  });

  db.createScheduledMessage({
    session_id: 'notif-sistem',
    target_number: '6281200001001',
    content: 'Pengingat tindak lanjut dokumen pukul 09.00 WIB.',
    scheduled_at: futureIso,
    created_by: 'admin',
  });

  // 10. Scoped API Key & Audit Log bersih
  const { rawKey, keyPrefix } = AuthService.generateApiKeySecret('wa_ak_');
  db.createApiKeyRecord({
    name: 'Integrasi Backend Utama',
    key_prefix: keyPrefix,
    key_hash: AuthService.hashApiKey(rawKey),
    user_id: 1,
    scopes: ['messages:send', 'messages:read', 'sessions:read'],
    allowed_ips: '127.0.0.1, 10.0.0.0/8',
    expires_at: new Date(Date.now() + 90 * 86400000).toISOString(),
  });

  // Bersihkan audit log lama agar log yang muncul hanya aktivitas bersih
  sqlite.prepare('DELETE FROM audit_logs').run();
  const auditEntries = [
    ['admin', 'auth.login', 'admin', 'Login konsol berhasil (role admin)', '127.0.0.1'],
    ['admin', 'session.create', 'layanan-utama', 'Sesi wwebjs Layanan Informasi Utama siap digunakan', '127.0.0.1'],
    ['admin', 'system.settings', 'gateway_settings', 'Pembaruan konfigurasi anti-ban, Jam Aman WIB & privasi outbound-only', '127.0.0.1'],
    ['op_layanan', 'campaign.create', 'layanan-utama', 'Membuat campaign terjadwal Cron WIB (0 8 * * 1-5)', '10.10.1.24'],
    ['admin', 'system.backup', 'backup_history', 'Snapshot SQLite terkompresi gzip + terenkripsi AES-256-GCM', '127.0.0.1'],
  ];
  for (const [actor, action, target, detail, ip] of auditEntries) {
    db.createAuditLog({ actor, action, target, detail, ip_address: ip });
  }

  // Tulis file log contoh agar Berkas Log Sistem Gateway terisi
  appendFileLog('info', '[System] wa-multi-gateway siap melayani antrean per sesi');
  appendFileLog('info', '[Queue] Sesi layanan-utama terhubung (mode serial anti-ban)');

  return { opUser, agentUser, contactId: c1.id };
}

/**
 * Sanitasi DOM sementara di browser Puppeteer sebelum screenshot diambil agar tidak
 * ada teks RSUD Pariaman/RSUD dari placeholder/preset statis UI atau port acak sandbox.
 */
async function sanitizePageForDocs(page) {
  await page.evaluate(() => {
    const replaceText = (str) => {
      if (typeof str !== 'string' || !str) return str;
      return str
        .replace(/RSUD\s+Prof\.\s*H\.\s*Muhammad\s+Yamin,\s*S\.H\.\s*Pariaman/gi, 'Pusat Layanan Terpadu Nusantara')
        .replace(/RSUD\s+Pariaman\s*\(Utama\)/gi, 'Kantor Layanan (Utama)')
        .replace(/IGD\s+RSUD\s+Pariaman\s*\(24\s*Jam\)/gi, 'Layanan Darurat (24 Jam)')
        .replace(/IGD\s+RSUD\s+Pariaman/gi, 'Layanan Darurat 24 Jam')
        .replace(/RSUD\s+Pariaman\s*-\s*Gedung\s*IGD/gi, 'Kantor Layanan - Gedung A')
        .replace(/RSUD\s+Pariaman\s*-\s*CS/gi, 'Layanan Pelanggan')
        .replace(/CS\s+RSUD\s+Pariaman/gi, 'CS Layanan Terpadu')
        .replace(/Petugas\s+Jaga\s+RSUD/gi, 'Petugas Layanan')
        .replace(/Loket\s+Informasi\s+RSUD/gi, 'Loket Informasi Utama')
        .replace(/Penutup\s+RSUD/gi, 'Penutup Layanan')
        .replace(/Pendaftaran\s+RSUD/gi, 'Loket Pendaftaran')
        .replace(/Aula\s+Lantai\s+2\s+RSUD\s+Pariaman/gi, 'Aula Lantai 2 Kantor Pusat')
        .replace(/RSUD\s+Pariaman/gi, 'Pusat Layanan Terpadu')
        .replace(/\bRSUD\b/gi, 'Instansi')
        .replace(/Jl\.\s*Prof\.\s*M\.\s*Yamin\s*SH\s*No\.\s*5,\s*Kampung\s*Baru,\s*Pariaman/gi, 'Jl. Merdeka Raya No. 10, Jakarta Pusat')
        .replace(/Jl\.\s*Prof\.\s*M\.\s*Yamin\s*SH\s*No\.\s*5,\s*Pariaman/gi, 'Jl. Merdeka Raya No. 10, Jakarta Pusat')
        .replace(/Jl\.\s*Prof\.\s*M\.\s*Yamin\s*SH\s*No\.\s*5/gi, 'Jl. Merdeka Raya No. 10')
        .replace(/Jl\.\s*Sudirman\s*No\.\s*1,\s*Pariaman/gi, 'Jl. Merdeka Raya No. 10, Jakarta Pusat')
        .replace(/Pariaman/gi, 'Jakarta Pusat')
        .replace(/rsud\.local/gi, 'internal.local')
        .replace(/footer_rsud/gi, 'footer_layanan')
        .replace(/127\.0\.0\.1:\d+/g, 'localhost:3000')
        .replace(/localhost:\d+/g, 'localhost:3000');
    };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parentTag = node.parentElement?.tagName;
      if (parentTag === 'SCRIPT' || parentTag === 'STYLE') continue;
      const next = replaceText(node.nodeValue);
      if (next !== node.nodeValue) node.nodeValue = next;
    }

    document.querySelectorAll('input, textarea').forEach((el) => {
      if (el.placeholder) {
        const p = replaceText(el.placeholder);
        if (p !== el.placeholder) el.placeholder = p;
      }
      if (el.value && !['password', 'hidden', 'file'].includes(el.type)) {
        const v = replaceText(el.value);
        if (v !== el.value) el.value = v;
      }
    });

    document.querySelectorAll('[title], [aria-label]').forEach((el) => {
      if (el.hasAttribute('title')) {
        const t = replaceText(el.getAttribute('title'));
        if (t !== el.getAttribute('title')) el.setAttribute('title', t);
      }
      if (el.hasAttribute('aria-label')) {
        const a = replaceText(el.getAttribute('aria-label'));
        if (a !== el.getAttribute('aria-label')) el.setAttribute('aria-label', a);
      }
    });

    // Pastikan tombol/preset lokasi cepat di peta maupun kartu memakai koordinat Jakarta Pusat
    const quickBox = document.getElementById('mapPickerQuickList');
    if (quickBox) {
      quickBox.querySelectorAll('button').forEach((btn, idx) => {
        const labels = [
          'Kantor Layanan (Utama)',
          'Loket Pelayanan Cepat',
          'Gedung Operasional',
          'Pos Koordinasi Wilayah',
        ];
        const span = btn.querySelector('span');
        if (span) span.textContent = labels[idx % labels.length];
      });
    }
    const offlineNote = document.getElementById('mapPickerOfflineNote');
    if (offlineNote) {
      offlineNote.classList.add('hidden');
    }
  });
}

async function captureShot(page, name) {
  await sanitizePageForDocs(page);
  await sleep(320);
  const filePath = path.join(screenshotsDir, `${name}.png`);
  await page.screenshot({ path: filePath, type: 'png' });
  console.log(`  [Shot] ${name}.png`);
  return filePath;
}

async function captureAllScreenshots(baseUrl) {
  const browser = await launchBrowser();
  const shots = {};

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });

    // --- BAB 2: HOME PAGE (/) ---
    await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#homeView:not(.hidden)');
    shots['01_home_hero'] = await captureShot(page, '01_home_hero');

    await page.click('#tabHomeStepWebhook');
    await sleep(250);
    shots['02_home_step4'] = await captureShot(page, '02_home_step4');

    await page.evaluate(() => document.getElementById('kapabilitas')?.scrollIntoView({ behavior: 'instant', block: 'start' }));
    shots['03_home_kapabilitas'] = await captureShot(page, '03_home_kapabilitas');

    await page.evaluate(() => document.getElementById('studi-kasus')?.scrollIntoView({ behavior: 'instant', block: 'start' }));
    shots['04_home_showcase'] = await captureShot(page, '04_home_showcase');

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight - 1050));
    shots['05_home_roles'] = await captureShot(page, '05_home_roles');

    await page.click('#btnOpenTermsModal');
    await page.waitForSelector('#termsModal:not(.hidden)');
    shots['06_home_terms'] = await captureShot(page, '06_home_terms');
    await page.click('#termsModal [data-close-modal="termsModal"]');
    await sleep(200);

    // --- BAB 3: LOGIN (/login) ---
    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#loginView:not(.hidden)');
    shots['10_login_credentials'] = await captureShot(page, '10_login_credentials');

    await page.click('#tabLoginApiKey');
    await sleep(250);
    shots['11_login_apikey'] = await captureShot(page, '11_login_apikey');

    // Login sebagai admin untuk seluruh tangkapan layar konsol
    await page.click('#tabLoginCredentials');
    await sleep(150);
    await page.type('#loginUsername', 'admin');
    await page.type('#loginPassword', 'GatewayDoc#2026');
    await Promise.all([
      page.click('#btnLoginSubmit'),
      page.waitForSelector('#dashboardWorkspace:not(.hidden)', { timeout: 10000 }),
    ]);
    await sleep(800);

    // --- BAB 4: SHELL DARK MODE & MODAL PROFIL ---
    await page.click('#btnThemeToggle');
    await sleep(300);
    await page.click('#btnUserAccountMenu');
    await sleep(250);
    shots['12_shell_dark_menu'] = await captureShot(page, '12_shell_dark_menu');
    // Buka modal profil & kembalikan tema terang
    await page.click('#btnProfileModal');
    await page.waitForSelector('#profileModal:not(.hidden)');
    await page.evaluate(() => document.getElementById('btnThemeToggle')?.click());
    await sleep(350);
    shots['13_profile_general'] = await captureShot(page, '13_profile_general');

    await page.click('#tabProfileSessions');
    await sleep(450);
    shots['14_profile_sessions'] = await captureShot(page, '14_profile_sessions');

    await page.click('#tabProfileApiKeys');
    await sleep(450);
    shots['15_profile_apikeys'] = await captureShot(page, '15_profile_apikeys');
    await page.click('#profileModal [data-close-modal="profileModal"]');
    await sleep(250);

    // --- BAB 5: MODUL 1 — DASBOR & AKUN ---
    await page.evaluate(() => window.scrollTo(0, 0));
    await sleep(450);
    shots['16_dasbor_kpi'] = await captureShot(page, '16_dasbor_kpi');

    await page.evaluate(() => {
      document.getElementById('analyticsQuotaTableCard')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    shots['17_dasbor_analytics'] = await captureShot(page, '17_dasbor_analytics');

    // Helper untuk memilih sesi layanan-utama di dropdown modul agar menampilkan data seed lengkap
    const selectSessionDropdown = async (selectId, sessionId = 'layanan-utama', waitMs = 550) => {
      const changed = await page.evaluate((id, val) => {
        const el = document.getElementById(id);
        if (!el) return false;
        const hasOpt = Array.from(el.options).some((o) => o.value === val);
        if (!hasOpt) return false;
        if (el.value !== val) {
          el.value = val;
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
      }, selectId, sessionId);
      if (changed) await sleep(waitMs);
    };

    await page.evaluate(() => {
      document.getElementById('sessionsGrid')?.scrollIntoView({ behavior: 'instant', block: 'center' });
    });
    await page.click('#tabDbLogs');
    await sleep(300);
    // Buka menu dropdown Kelola pada kartu terhubung (layanan-utama) agar semua aksi terbaru terlihat
    const connectedMenuBtn = await page.$('#sessionsGrid button[data-card-menu-toggle="layanan-utama"]')
      || await page.$('#sessionsGrid button[data-card-menu-toggle]');
    if (connectedMenuBtn) {
      await connectedMenuBtn.evaluate((b) => b.scrollIntoView({ behavior: 'instant', block: 'center' }));
      await sleep(200);
      await connectedMenuBtn.click();
      await page.waitForSelector('#sessionCardMenuPortal:not(.hidden)', { timeout: 5000 }).catch(() => {});
      await sleep(250);
    }
    shots['18_dasbor_cards'] = await captureShot(page, '18_dasbor_cards');
    // Tutup menu dropdown
    await page.keyboard.press('Escape');
    await sleep(150);

    await page.click('#btnSessionsViewTable');
    await sleep(300);
    shots['19_dasbor_table'] = await captureShot(page, '19_dasbor_table');
    await page.click('#btnSessionsViewCards');
    await sleep(200);

    // Modal Tambah Akun (wwebjs + Cloud API) & Akses Pola A
    await page.click('#btnNewSession');
    await page.waitForSelector('#sessionModal:not(.hidden)');
    await page.evaluate(() => {
      const details = document.querySelector('#sessionModal details');
      if (details) details.open = true;
    });
    await sleep(250);
    shots['20_session_wwebjs'] = await captureShot(page, '20_session_wwebjs');

    await page.select('#inputDriverType', 'cloud_api');
    await page.evaluate(() => {
      document.getElementById('inputDriverType')?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await sleep(250);
    shots['21_session_cloudapi'] = await captureShot(page, '21_session_cloudapi');
    await page.click('#sessionModal [data-close-modal="sessionModal"]');
    await sleep(250);

    // Buka Modal Akses Pengguna Sesi
    const menuToggle2 = await page.$('#sessionsGrid button[data-card-menu-toggle]');
    if (menuToggle2) {
      await menuToggle2.click();
      await page.waitForSelector('#sessionCardMenuPortal:not(.hidden)');
      await sleep(200);
      await page.click('#sessionCardMenuPortal button[data-action="access"]');
      await page.waitForSelector('#sessionAccessModal:not(.hidden)');
      await sleep(350);
      shots['22_session_access'] = await captureShot(page, '22_session_access');
      await page.click('#sessionAccessModal [data-close-modal="sessionAccessModal"]');
      await sleep(250);
    }

    // --- BAB 6: MODUL 2 — KIRIM & BROADCAST ---
    await page.click('#desktopNavList button[data-nav-view="kirim"]');
    await sleep(450);
    await page.evaluate(() => window.scrollTo(0, 0));
    shots['23_kirim_single'] = await captureShot(page, '23_kirim_single');

    // Buka Pemilih Lokasi Peta Interaktif dengan koordinat netral Jakarta Pusat
    await page.evaluate(() => {
      const sel = document.getElementById('singleMediaMode');
      if (sel) {
        sel.value = 'location';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const lat = document.getElementById('singleLocLat');
      const lng = document.getElementById('singleLocLng');
      const nm = document.getElementById('singleLocName');
      const adr = document.getElementById('singleLocAddress');
      if (lat) lat.value = '-6.175392';
      if (lng) lng.value = '106.827153';
      if (nm) nm.value = 'Kantor Layanan Utama';
      if (adr) adr.value = 'Jl. Merdeka Raya No. 10, Jakarta Pusat';
    });
    await sleep(250);
    await page.click('#btnSingleOpenMap');
    await page.waitForSelector('#mapPickerModal:not(.hidden)');
    await sleep(900);
    await page.evaluate(() => {
      const latIn = document.getElementById('mapPickerLatInput');
      const lngIn = document.getElementById('mapPickerLngInput');
      const nameIn = document.getElementById('mapPickerNameInput');
      const addrIn = document.getElementById('mapPickerAddrInput');
      if (latIn) latIn.value = '-6.175392';
      if (lngIn) lngIn.value = '106.827153';
      if (nameIn) nameIn.value = 'Kantor Layanan Utama';
      if (addrIn) addrIn.value = 'Jl. Merdeka Raya No. 10, Jakarta Pusat';
    });
    shots['24_kirim_map_picker'] = await captureShot(page, '24_kirim_map_picker');
    await page.click('#mapPickerModal [data-close-modal="mapPickerModal"]');
    await sleep(250);

    await page.click('#tabSendBulk');
    await sleep(400);
    shots['25_kirim_bulk'] = await captureShot(page, '25_kirim_bulk');

    await page.click('#tabSendSchedule');
    await sleep(400);
    shots['26_kirim_schedule'] = await captureShot(page, '26_kirim_schedule');

    // --- BAB 7: MODUL 3 — KONTAK & SEGMEN ---
    await page.click('#desktopNavList button[data-nav-view="kontak"]');
    await sleep(450);
    await selectSessionDropdown('contactsSessionSelect', 'layanan-utama', 600);
    shots['27_kontak_main'] = await captureShot(page, '27_kontak_main');

    await page.click('#tabContactEditorImport');
    await sleep(300);
    shots['28_kontak_import'] = await captureShot(page, '28_kontak_import');

    await page.click('#tabKontakGroups');
    await sleep(450);
    shots['29_kontak_groups'] = await captureShot(page, '29_kontak_groups');

    await page.click('#tabKontakBlocked');
    await sleep(450);
    shots['30_kontak_blocked'] = await captureShot(page, '30_kontak_blocked');

    // --- BAB 8: MODUL 4 — RIWAYAT & LIVE INBOX (PEMBARUAN UTAMA) ---
    await page.click('#desktopNavList button[data-nav-view="riwayat"]');
    await sleep(600);
    // Klik salah satu peer di daftar kiri agar panel kanan menampilkan utas & tombol Hapus Riwayat
    const firstPeerBtn = await page.$('#historyTableContainer button[data-history-group-peer]');
    if (firstPeerBtn) {
      await firstPeerBtn.click();
      await sleep(450);
    }
    await page.evaluate(() => {
      document.getElementById('historyFilterForm')?.scrollIntoView({ behavior: 'instant', block: 'center' });
    });
    shots['31_riwayat_outbound'] = await captureShot(page, '31_riwayat_outbound');

    await page.click('#tabRiwayatInbox');
    await sleep(450);
    await selectSessionDropdown('inboxSessionSelect', 'layanan-utama', 650);
    const firstConvBtn = await page.$('#inboxConversationsList button[data-inbox-peer]');
    if (firstConvBtn) {
      await firstConvBtn.click();
      await sleep(450);
    }
    await page.click('#btnToggleInboxBulk');
    await sleep(200);
    const firstBulkCheck = await page.$('#inboxConversationsList input[data-inbox-bulk-check]');
    if (firstBulkCheck) {
      await firstBulkCheck.click();
      await sleep(200);
    }
    shots['32_riwayat_inbox'] = await captureShot(page, '32_riwayat_inbox');
    await page.click('#btnCancelInboxBulk');
    await sleep(150);

    await page.click('#tabRiwayatApiLogs');
    await sleep(450);
    shots['33_riwayat_apilogs'] = await captureShot(page, '33_riwayat_apilogs');

    // --- BAB 9: MODUL 5 — TEMPLATE & AUTO-REPLY ---
    await page.click('#desktopNavList button[data-nav-view="otomasi"]');
    await sleep(500);
    shots['34_otomasi_templates'] = await captureShot(page, '34_otomasi_templates');

    await page.click('#tabOtomasiAutoReply');
    await sleep(450);
    shots['35_otomasi_autoreply'] = await captureShot(page, '35_otomasi_autoreply');

    await page.click('#tabOtomasiTokens');
    await sleep(450);
    shots['36_otomasi_tokens'] = await captureShot(page, '36_otomasi_tokens');

    await page.click('#tabOtomasiFlows');
    await sleep(450);
    shots['37_otomasi_flows'] = await captureShot(page, '37_otomasi_flows');

    // --- BAB 10: MODUL 6 — WEBHOOK & API ---
    await page.click('#desktopNavList button[data-nav-view="integrasi"]');
    await sleep(450);
    await selectSessionDropdown('integrationSessionSelect', 'layanan-utama', 600);
    await page.evaluate(() => window.scrollTo(0, 0));
    shots['38_integrasi_webhooks'] = await captureShot(page, '38_integrasi_webhooks');

    await page.evaluate(() => {
      document.getElementById('apiSnippetTablist')?.scrollIntoView({ behavior: 'instant', block: 'center' });
    });
    shots['39_integrasi_snippets'] = await captureShot(page, '39_integrasi_snippets');

    await page.evaluate(() => {
      document.getElementById('apiExplorerList')?.scrollIntoView({ behavior: 'instant', block: 'end' });
    });
    await sleep(450);
    shots['40_integrasi_openapi'] = await captureShot(page, '40_integrasi_openapi');

    // --- BAB 11: MODUL 7 — SISTEM & PENGGUNA ---
    await page.click('#desktopNavList button[data-nav-view="sistem"]');
    await sleep(500);
    await page.evaluate(() => window.scrollTo(0, 0));
    shots['41_sistem_users'] = await captureShot(page, '41_sistem_users');

    await page.click('#tabSistemSettings');
    await sleep(450);
    shots['42_sistem_settings_top'] = await captureShot(page, '42_sistem_settings_top');

    await page.evaluate(() => {
      document.getElementById('globalBlocklistForm')?.scrollIntoView({ behavior: 'instant', block: 'center' });
    });
    shots['43_sistem_settings_bottom'] = await captureShot(page, '43_sistem_settings_bottom');

    await page.click('#tabSistemMetrics');
    await sleep(550);
    shots['44_sistem_metrics'] = await captureShot(page, '44_sistem_metrics');

    // --- BAB 3 (Akhir): REGISTRASI MANDIRI (/register) & AUTO-LOGIN OPERATOR ---
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.click('#btnUserAccountMenu');
    await sleep(150);
    await page.click('#btnLogoutAuth');
    await page.waitForSelector('#loginView:not(.hidden)', { timeout: 10000 });

    await page.goto(`${baseUrl}/register`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#registerView:not(.hidden)');
    shots['07_register_initial'] = await captureShot(page, '07_register_initial');

    await page.type('#regFullName', 'Sari Puspita');
    await page.type('#regUsername', 'sari_operator');
    await page.type('#regPassword', 'OperatorAman#2026');
    await page.type('#regConfirmPassword', 'OperatorAman#2026');
    await page.click('#regAgreeTerms');
    shots['08_register_filled'] = await captureShot(page, '08_register_filled');

    await Promise.all([
      page.click('#btnRegisterSubmit'),
      page.waitForSelector('#dashboardWorkspace:not(.hidden)', { timeout: 10000 }),
    ]);
    await sleep(600);
    shots['09_register_success'] = await captureShot(page, '09_register_success');
  } finally {
    await browser.close();
  }

  return shots;
}

function imgDataUri(filePath) {
  const buf = fs.readFileSync(filePath);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function figureBlock(shots, key, num, title, caption) {
  const src = imgDataUri(shots[key]);
  return `
    <figure class="fig-box">
      <div class="fig-head">
        <span class="fig-badge">Gambar ${num}</span>
        <span class="fig-title">${escapeHtml(title)}</span>
      </div>
      <img src="${src}" alt="Gambar ${num}. ${escapeHtml(title)}" />
      <figcaption><strong>Gambar ${num}. ${escapeHtml(title)}</strong> — ${caption}</figcaption>
    </figure>
  `;
}

function buildDocumentationHtml(shots, apiStats) {
  const iconDataUri = imgDataUri(path.join(ROOT_DIR, 'public', 'images', 'project-icon.png'));
  const docDate = '15 Desember 2026';

  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<title>Dokumentasi Sistem Lengkap — wa-multi-gateway</title>
<style>
  @page {
    size: A4;
    margin: 13mm 13mm 17mm 13mm;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    font-size: 9.4pt;
    line-height: 1.5;
    color: #0f172a;
    background: #ffffff;
  }
  code, pre, .mono {
    font-family: "Cascadia Code", "Consolas", ui-monospace, monospace;
  }
  code {
    background: #f1f5f9;
    border: 1px solid #e2e8f0;
    border-radius: 4px;
    padding: 0.5px 4px;
    font-size: 8.4pt;
    color: #0f172a;
  }
  .page {
    page-break-after: always;
    position: relative;
  }
  .page:last-child {
    page-break-after: auto;
  }

  /* Cover */
  .cover-wrap {
    min-height: 255mm;
    display: flex;
    flex-direction: column;
    justify-content: flex-start;
    gap: 18px;
  }
  .cover-hero {
    background: linear-gradient(135deg, #0f172a 0%, #1e293b 55%, #272d37 100%);
    color: #f8fafc;
    border-radius: 16px;
    padding: 28px 28px 26px 28px;
    border: 1px solid #334155;
  }
  .cover-brand-row {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 20px;
  }
  .cover-brand-row img {
    width: 48px;
    height: 48px;
    border-radius: 12px;
    background: #ffffff;
    padding: 4px;
  }
  .cover-brand-title { font-size: 15pt; font-weight: 800; letter-spacing: -0.02em; }
  .cover-brand-sub { font-size: 9.5pt; color: #94a3b8; margin-top: 2px; }
  .cover-kicker {
    display: inline-block;
    font-size: 8pt;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: #6ee7b7;
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
    border-radius: 999px;
    padding: 4px 12px;
    margin-bottom: 12px;
  }
  .cover-title {
    font-size: 27pt;
    font-weight: 900;
    line-height: 1.15;
    margin: 0 0 12px 0;
    letter-spacing: -0.03em;
  }
  .cover-title span { color: #34d399; }
  .cover-lead {
    font-size: 10.4pt;
    color: #cbd5e1;
    line-height: 1.55;
    margin: 0;
  }
  .cover-cards {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 12px;
    margin-top: 16px;
  }
  .cover-card {
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-top: 3px solid #047857;
    border-radius: 10px;
    padding: 12px 13px;
  }
  .cover-card-k {
    font-size: 7.5pt;
    font-weight: 800;
    letter-spacing: 0.06em;
    color: #047857;
    margin-bottom: 4px;
  }
  .cover-card-v { font-size: 10pt; font-weight: 700; color: #0f172a; }
  .cover-card-d { font-size: 8.3pt; color: #475569; margin-top: 4px; }
  .cover-meta {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 10px;
    background: #f1f5f9;
    border: 1px solid #e2e8f0;
    border-radius: 12px;
    padding: 14px 16px;
    margin-top: 16px;
  }
  .cover-meta-item .k { font-size: 7.5pt; font-weight: 700; color: #475569; letter-spacing: 0.05em; }
  .cover-meta-item .v { font-size: 10pt; font-weight: 700; color: #0f172a; margin-top: 2px; }

  /* Chapter Headers */
  .chap-kicker {
    display: inline-block;
    font-size: 7.8pt;
    font-weight: 800;
    letter-spacing: 0.07em;
    color: #047857;
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    border-radius: 999px;
    padding: 3px 10px;
    margin-bottom: 6px;
  }
  h1.chap-title {
    font-size: 17.5pt;
    font-weight: 800;
    color: #0f172a;
    margin: 0 0 6px 0;
    letter-spacing: -0.02em;
  }
  .chap-sub {
    font-size: 9.5pt;
    color: #475569;
    margin: 0 0 12px 0;
    padding-bottom: 8px;
    border-bottom: 2px solid #e2e8f0;
  }
  h2.sec-title {
    font-size: 11.8pt;
    font-weight: 800;
    color: #0f172a;
    margin: 12px 0 6px 0;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2.sec-title::before {
    content: "";
    display: inline-block;
    width: 4px;
    height: 14px;
    border-radius: 2px;
    background: #047857;
  }
  p { margin: 0 0 7px 0; }
  ul.clean { margin: 4px 0 9px 0; padding-left: 18px; }
  ul.clean li { margin-bottom: 4px; }

  /* TOC */
  .toc-list { display: flex; flex-direction: column; gap: 7px; margin-top: 10px; }
  .toc-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-left: 4px solid #047857;
    border-radius: 8px;
    padding: 8px 12px;
  }
  .toc-row strong { color: #0f172a; font-size: 9.5pt; }
  .toc-row span.desc { color: #475569; font-size: 8.6pt; }
  .toc-badge {
    font-size: 8pt;
    font-weight: 700;
    color: #065f46;
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    border-radius: 999px;
    padding: 2px 9px;
    white-space: nowrap;
  }

  /* Diagrams & Boxes */
  .callout {
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    border-left: 4px solid #047857;
    border-radius: 8px;
    padding: 9px 12px;
    margin: 9px 0;
    font-size: 8.9pt;
  }
  .callout-amber {
    background: #fffbeb;
    border: 1px solid #fde68a;
    border-left: 4px solid #b45309;
    border-radius: 8px;
    padding: 9px 12px;
    margin: 9px 0;
    font-size: 8.9pt;
  }
  .callout strong { display: block; margin-bottom: 2px; color: #0f172a; }
  .grid-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; margin: 8px 0; }
  .card-mini {
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    padding: 9px 11px;
    font-size: 8.7pt;
  }
  .card-mini h4 { margin: 0 0 4px 0; font-size: 9.3pt; color: #0f172a; }

  .arch-diagram {
    border: 1px solid #cbd5e1;
    border-radius: 10px;
    background: #f8fafc;
    padding: 10px;
    margin: 8px 0 10px 0;
  }
  .arch-title { font-size: 8.8pt; font-weight: 800; color: #0f172a; margin-bottom: 8px; text-align: center; }
  .arch-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 8px; }
  .arch-node {
    background: #ffffff;
    border: 1px solid #cbd5e1;
    border-top: 3px solid #4318ff;
    border-radius: 7px;
    padding: 7px 8px;
    font-size: 7.9pt;
  }
  .arch-node.emerald { border-top-color: #047857; }
  .arch-node.amber { border-top-color: #b45309; }
  .arch-node strong { display: block; font-size: 8.3pt; color: #0f172a; margin-bottom: 2px; }
  .flow-5 { display: grid; grid-template-columns: repeat(5, 1fr); gap: 7px; margin: 8px 0; }
  .flow-step {
    background: #f8fafc;
    border: 1px solid #cbd5e1;
    border-top: 3px solid #047857;
    border-radius: 8px;
    padding: 8px;
    font-size: 7.9pt;
  }
  .flow-step strong { display: block; font-size: 8.5pt; color: #047857; margin-bottom: 4px; }

  /* Tables */
  table.doc-table {
    width: 100%;
    border-collapse: collapse;
    margin: 7px 0 10px 0;
    font-size: 8.3pt;
  }
  table.doc-table th {
    background: #1e293b;
    color: #f8fafc;
    text-align: left;
    padding: 6px 8px;
    font-weight: 700;
  }
  table.doc-table td {
    border: 1px solid #e2e8f0;
    padding: 5.5px 8px;
    vertical-align: top;
  }
  table.doc-table tr:nth-child(even) td { background: #f8fafc; }
  table.compact-table th { padding: 4.5px 7px; font-size: 7.8pt; }
  table.compact-table td { padding: 4px 7px; font-size: 7.7pt; line-height: 1.32; }

  /* Figures */
  .fig-box {
    margin: 8px 0 4px 0;
    border: 1px solid #cbd5e1;
    border-radius: 10px;
    background: #f8fafc;
    padding: 7px;
    page-break-inside: avoid;
  }
  .fig-head {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 5px;
    padding-bottom: 4px;
    border-bottom: 1px solid #e2e8f0;
  }
  .fig-badge {
    font-size: 7.5pt;
    font-weight: 800;
    color: #ffffff;
    background: #047857;
    border-radius: 999px;
    padding: 1.5px 8px;
  }
  .fig-title { font-size: 8.6pt; font-weight: 700; color: #0f172a; }
  .fig-box img {
    width: auto;
    max-width: 100%;
    max-height: 112mm;
    height: auto;
    display: block;
    margin: 0 auto;
    border-radius: 6px;
    border: 1px solid #e2e8f0;
  }
  .fig-only .fig-box img {
    max-height: 205mm;
  }
  .fig-box figcaption {
    font-size: 7.9pt;
    color: #475569;
    margin-top: 5px;
    line-height: 1.38;
  }
  .fig-box figcaption strong { color: #0f172a; }

  /* Running Footer injected per page */
  .doc-footer {
    margin-top: 10px;
    padding-top: 5px;
    border-top: 1px solid #e2e8f0;
    display: flex;
    justify-content: space-between;
    font-size: 7.4pt;
    color: #64748b;
  }
</style>
</head>
<body>

<!-- PAGE 1: COVER -->
<section class="page cover-wrap">
  <div>
    <div class="cover-hero">
      <div class="cover-brand-row">
        <img src="${iconDataUri}" alt="wa-multi-gateway" />
        <div>
          <div class="cover-brand-title">wa-multi-gateway</div>
          <div class="cover-brand-sub">Konsol Operasional &amp; Integrasi Gateway WhatsApp Multi-Akun</div>
        </div>
      </div>
      <div class="cover-kicker">DOKUMENTASI PROJECT &amp; PANDUAN OPERASIONAL LENGKAP</div>
      <h1 class="cover-title">Dokumentasi Sistem<br/><span>wa-multi-gateway</span></h1>
      <p class="cover-lead">
        Panduan komprehensif arsitektur perangkat lunak, alur pengguna dari Halaman Utama (<code>/</code>),
        Registrasi (<code>/register</code>), Login (<code>/login</code>), hingga seluruh 7 modul operasional pada
        Dashboard (<code>/dashboard</code>), dilengkapi tangkapan layar aktual dari aplikasi berjalan pada
        <code>http://localhost:3000</code> dengan dukungan privasi riwayat outbound-only dan kontrol penghapusan log.
      </p>
    </div>

    <div class="cover-cards">
      <div class="cover-card">
        <div class="cover-card-k">DUAL TRANSPORT DRIVER</div>
        <div class="cover-card-v">wwebjs &amp; Cloud API v21.0</div>
        <div class="cover-card-d">Isolasi browser Chromium LocalAuth per sesi atau Meta WhatsApp Cloud API resmi hemat RAM.</div>
      </div>
      <div class="cover-card">
        <div class="cover-card-k">ANTREAN &amp; REAL-TIME</div>
        <div class="cover-card-v">BullMQ Redis &amp; Socket.IO</div>
        <div class="cover-card-d">Antrean serial per sesi anti-ban dengan fallback in-memory serta pembaruan status real-time.</div>
      </div>
      <div class="cover-card">
        <div class="cover-card-k">BASIS DATA &amp; PRIVASI</div>
        <div class="cover-card-v">SQLite WAL + AES-256-GCM</div>
        <div class="cover-card-d">Indeks FTS5, enkripsi rahasia, migrasi terversi (001–009), dan riwayat khusus keluar aplikasi/API.</div>
      </div>
    </div>

    <div class="cover-meta">
      <div class="cover-meta-item">
        <div class="k">NAMA PAKET / VERSI</div>
        <div class="v">wa-multi-gateway v1.0.0</div>
      </div>
      <div class="cover-meta-item">
        <div class="k">SPESIFIKASI API</div>
        <div class="v">OpenAPI 3.0.3 (v${escapeHtml(apiStats.version)} — ${apiStats.pathCount} Path)</div>
      </div>
      <div class="cover-meta-item">
        <div class="k">TARGET URL APLIKASI</div>
        <div class="v">http://localhost:3000</div>
      </div>
      <div class="cover-meta-item">
        <div class="k">TANGGAL DOKUMENTASI</div>
        <div class="v">${docDate}</div>
      </div>
    </div>
  </div>
</section>

<!-- PAGE 2: DAFTAR ISI -->
<section class="page">
  <div class="chap-kicker">NAVIGASI DOKUMEN</div>
  <h1 class="chap-title">Daftar Isi &amp; Peta Fitur Aplikasi</h1>
  <p class="chap-sub">Struktur dokumentasi disusun berurutan mengikuti alur penggunaan nyata mulai dari portal publik hingga administrasi sistem.</p>

  <div class="toc-list">
    <div class="toc-row"><div><strong>Bab 1. Gambaran Umum, Arsitektur &amp; Keamanan Sistem</strong><br/><span class="desc">Stack teknologi, diagram arsitektur, RBAC 4-tier, enkripsi AES-256-GCM, &amp; privasi outbound-only</span></div><span class="toc-badge">Bab 1</span></div>
    <div class="toc-row"><div><strong>Bab 2. Alur Halaman Publik (Home Page /)</strong><br/><span class="desc">Hero workflow switcher, kapabilitas inti, playground Spintax, API &amp; modal ketentuan</span></div><span class="toc-badge">Bab 2</span></div>
    <div class="toc-row"><div><strong>Bab 3. Alur Registrasi Mandiri (/register) &amp; Login (/login)</strong><br/><span class="desc">Kebijakan kuota dinamis, auto-login operator, login password + 2FA TOTP &amp; X-API-Key</span></div><span class="toc-badge">Bab 3</span></div>
    <div class="toc-row"><div><strong>Bab 4. Shell Navigasi Dashboard &amp; Profil Keamanan Akun</strong><br/><span class="desc">Sidebar 276px, topbar pencarian cepat, mode gelap/terang, sesi JTI &amp; Scoped API Keys</span></div><span class="toc-badge">Bab 4</span></div>
    <div class="toc-row"><div><strong>Bab 5. Modul 1: Dasbor &amp; Akun</strong><br/><span class="desc">Strip 6 KPI, 6 panel analitik + SLA, daftar sesi, menu Kelola 9 aksi, driver &amp; Pola A</span></div><span class="toc-badge">Bab 5</span></div>
    <div class="toc-row"><div><strong>Bab 6. Modul 2: Kirim &amp; Broadcast</strong><br/><span class="desc">7 tipe konten, Rich Text Editor Visual/Teks WA, Session Pool Routing, Peta Leaflet &amp; Cron WIB</span></div><span class="toc-badge">Bab 6</span></div>
    <div class="toc-row"><div><strong>Bab 7. Modul 3: Kontak &amp; Segmen</strong><br/><span class="desc">Buku kontak FTS5, tag segmen, impor CSV/Excel + Column Mapper, duplikat, grup WA &amp; blokir</span></div><span class="toc-badge">Bab 7</span></div>
    <div class="toc-row"><div><strong>Bab 8. Modul 4: Riwayat &amp; Live Inbox</strong><br/><span class="desc">Antrean per sesi, Riwayat Pesan Keluar (Aplikasi/API) + fitur hapus lengkap, Live Inbox &amp; Log API</span></div><span class="toc-badge">Bab 8</span></div>
    <div class="toc-row"><div><strong>Bab 9. Modul 5: Template &amp; Auto-Reply</strong><br/><span class="desc">Template Spintax, Auto-Reply Smart NLP/Regex + simulator, token cepat, Chatbot Flow &amp; sinonim</span></div><span class="toc-badge">Bab 9</span></div>
    <div class="toc-row"><div><strong>Bab 10. Modul 6: Webhook &amp; API</strong><br/><span class="desc">API key sesi, webhook tester, multi-fan-out, HMAC verifier, snippet 13 bahasa &amp; OpenAPI 3.0.3</span></div><span class="toc-badge">Bab 10</span></div>
    <div class="toc-row"><div><strong>Bab 11. Modul 7: Sistem &amp; Pengguna (Khusus Admin)</strong><br/><span class="desc">Manajemen user Pola A/B, anti-ban, backup AES-256, TLS LAN, blocklist, metrik &amp; audit log</span></div><span class="toc-badge">Bab 11</span></div>
    <div class="toc-row"><div><strong>Bab 12. Lampiran Referensi Teknis</strong><br/><span class="desc">Daftar ${apiStats.pathCount} endpoint REST API, event webhook, probe observabilitas &amp; konfigurasi .env</span></div><span class="toc-badge">Bab 12</span></div>
  </div>
</section>

<!-- PAGE 3: END-TO-END FLOW DIAGRAM -->
<section class="page">
  <div class="chap-kicker">ALUR PENGGUNA END-TO-END</div>
  <h1 class="chap-title">Diagram 2. Perjalanan Pengguna di wa-multi-gateway</h1>
  <p class="chap-sub">Gambaran menyeluruh alur akses pengguna konsol dan sistem eksternal dari halaman publik hingga operasional harian.</p>

  <div class="flow-5">
    <div class="flow-step">
      <strong>1. Home Page (/)</strong>
      • Info Platform &amp; Demo<br/>
      • Status Registrasi Aktif<br/>
      • Playground Spintax<br/>
      • Link OpenAPI &amp; Postman
    </div>
    <div class="flow-step">
      <strong>2A. Registrasi (/register)</strong>
      • Buat akun Operator baru<br/>
      • Kebijakan kuota dinamis<br/>
      • Auto-login ke <code>/dashboard</code>
    </div>
    <div class="flow-step">
      <strong>2B. Login (/login)</strong>
      • Username + Password (+2FA)<br/>
      • Atau Pakai <code>X-API-Key</code><br/>
      • Cookie HttpOnly + CSRF
    </div>
    <div class="flow-step">
      <strong>3. Dasbor &amp; Akun</strong>
      • 6 KPI &amp; Analitik 1–90 Hari<br/>
      • Tambah Sesi (<code>wwebjs</code> / <code>cloud_api</code>)<br/>
      • Pindai QR / Pairing Code<br/>
      • Uji Kirim &amp; Log Live
    </div>
    <div class="flow-step">
      <strong>4. Operasional &amp; Admin</strong>
      • Kirim 7 Konten &amp; Broadcast<br/>
      • Riwayat Keluar &amp; Hapus Log<br/>
      • Live Inbox, Flow &amp; NLP<br/>
      • Webhook, User &amp; Backup
    </div>
  </div>

  <div class="callout">
    <strong>Catatan Pengujian Visual &amp; Kebijakan Privasi Dokumentasi</strong>
    Seluruh tangkapan layar pada dokumen ini diambil langsung dari aplikasi aktif <code>wa-multi-gateway</code> (Node.js <code>v24.16.0</code>) pada instance sandbox terisolasi menggunakan data demonstrasi netral. Tidak ada nomor telepon pribadi maupun riwayat pesan masuk WhatsApp pribadi yang direkam dalam dokumentasi ini, selaras dengan kebijakan privasi outbound-only (<code>DISABLE_AUTO_HISTORY_SYNC=true</code>).
  </div>

  <div class="callout-amber">
    <strong>Ringkasan Pembaruan Penting pada Edisi Dokumentasi Ini</strong>
    <ul class="clean">
      <li><strong>Privasi Riwayat Pesan Keluar (Aplikasi &amp; API):</strong> Tab <em>Riwayat &amp; Antrean</em> kini berjudul <strong>Riwayat &amp; Audit Pesan Keluar</strong> (lencana <em>Khusus Aplikasi &amp; API</em>), menyembunyikan filter <em>Arah Pesan</em> serta opsi <em>Pesan Masuk</em>, dan menonaktifkan menu <em>Sinkron Riwayat Chat</em> (endpoint <code>POST /api/sessions/:sessionId/sync-history</code> kini berstatus <code>410 Gone</code>).</li>
      <li><strong>Kontrol Penghapusan Riwayat Lengkap:</strong> Penambahan tombol <code>Hapus Terpilih</code>, <code>Hapus Filter</code>, hapus per baris/modal, hapus riwayat per nomor/percakapan (<code>delete-peer</code>), serta tombol <code>Hapus</code> massal pada <em>Live Inbox</em> dengan pelestarian kuota harian melalui tabel <code>deleted_outbound_quota_ledger</code>.</li>
      <li><strong>Penghapusan Teks Identitas Instansi Lama &amp; Pembaruan UI:</strong> Seluruh teks terkait RSUD Pariaman/RSUD dihapus dari dokumen &amp; tangkapan layar, lebar sidebar disesuaikan (<code>276px</code>), serta penambahan dokumentasi <em>Rich Text Editor (Visual / Teks WA)</em> dan <em>Session Pool Routing</em>.</li>
    </ul>
  </div>
</section>

<!-- PAGE 4: BAB 1 -->
<section class="page">
  <div class="chap-kicker">BAB 1 — ARSITEKTUR &amp; KEAMANAN</div>
  <h1 class="chap-title">Gambaran Umum, Arsitektur &amp; Keamanan Sistem</h1>
  <p class="chap-sub">Fondasi teknis <code>wa-multi-gateway</code> sebagai layanan gateway WhatsApp multi-akun yang terisolasi, tahan gagal, dan siap diintegrasikan dengan aplikasi internal maupun eksternal.</p>

  <h2 class="sec-title">1.1 Ringkasan Platform &amp; Stack Teknologi</h2>
  <p><code>wa-multi-gateway</code> adalah platform manajemen dan otomasi WhatsApp multi-nomor berbasis Node.js (<code>&gt;= 20</code>, terverifikasi pada <code>v24.16.0</code>) dan Express 5.3. Sistem ini menggabungkan dua transport WhatsApp sekaligus dalam satu konsol terpadu: browser WhatsApp Web terisolasi (<code>whatsapp-web.js</code>) dan API resmi Meta WhatsApp Cloud API (<code>Graph API v21.0</code>).</p>

  <div class="grid-2">
    <div class="card-mini">
      <h4>Backend &amp; Antrean Terisolasi</h4>
      <ul class="clean">
        <li>Express 5 + Socket.IO 4.8 untuk REST API dan pembaruan status QR/Inbox real-time per room sesi.</li>
        <li>BullMQ + <code>ioredis</code> (dengan fallback otomatis ke antrean in-memory) berkonkurensi 1 per sesi.</li>
        <li>Role Splitting opsional (<code>GATEWAY_ROLE=all|api|worker</code>) untuk memisahkan proses API dan worker Chromium via Redis Pub/Sub.</li>
      </ul>
    </div>
    <div class="card-mini">
      <h4>Basis Data, Migrasi &amp; Penyimpanan</h4>
      <ul class="clean">
        <li>SQLite (<code>better-sqlite3</code>) mode WAL, indeks FTS5 trigram untuk pencarian cepat kontak &amp; pesan, serta 9 migrasi skema terversi (<code>001</code>–<code>009</code> di <code>migrator.js</code>).</li>
        <li><code>LocalAuth</code> terisolasi pada <code>.wwebjs_auth</code> per ID sesi agar sesi antar unit tidak saling menimpa.</li>
        <li><code>MediaStore</code> (lampiran outbound) dan <code>Geo Cache</code> lokal untuk ubin peta Leaflet.</li>
      </ul>
    </div>
  </div>

  <div class="arch-diagram">
    <div class="arch-title">Diagram 1. Arsitektur Sistem &amp; Alur Transport wa-multi-gateway</div>
    <div class="arch-row">
      <div class="arch-node">
        <strong>Browser Operator / Admin</strong>
        SPA (<code>/</code>, <code>/login</code>, <code>/register</code>, <code>/dashboard</code>)<br/>
        Cookie JWT HttpOnly + CSRF + Socket.IO
      </div>
      <div class="arch-node emerald">
        <strong>Aplikasi Eksternal / Sistem Internal</strong>
        REST API (<code>X-API-Key: wa_sk_ / wa_ak_</code>)<br/>
        OpenAPI 3.0.3 (${apiStats.pathCount} path) &amp; Postman v2.1
      </div>
      <div class="arch-node amber">
        <strong>Meta Webhook Ingress</strong>
        <code>GET/POST /api/webhooks/meta-cloud</code><br/>
        Verifikasi <code>X-Hub-Signature-256</code>
      </div>
    </div>
    <div class="arch-row">
      <div class="arch-node">
        <strong>Express 5 API &amp; Middleware</strong>
        <code>AuthService</code> (scrypt, 2FA TOTP, JTI), 4-Tier RBAC, CIDR Allowlist, Rate Limiter, <code>apiSendLoggerMiddleware</code>
      </div>
      <div class="arch-node emerald">
        <strong>Engines &amp; Services</strong>
        <code>MessageComposer</code> (Spintax), <code>AutoReplySmartEngine</code> (NLP), <code>FlowEngine</code>, <code>SessionRouterService</code>, <code>SchedulerService</code>, <code>BackupService</code>
      </div>
      <div class="arch-node amber">
        <strong>QueueService (Per-Sesi)</strong>
        BullMQ (Redis) / In-Memory Fallback<br/>
        Concurrency 1, Jeda Acak, Jam Aman WIB, Cooldown Batch, Warm-Up Kuota
      </div>
    </div>
    <div class="arch-row" style="margin-bottom:0;">
      <div class="arch-node">
        <strong>Storage, Privasi &amp; Webhook</strong>
        SQLite WAL + FTS5 + <code>cryptoStore</code> AES-256-GCM, <code>deleted_outbound_quota_ledger</code>, Multi-Webhook Fan-Out + Circuit Breaker + SSRF Pinned DNS
      </div>
      <div class="arch-node emerald">
        <strong>WwebjsDriver</strong>
        <code>whatsapp-web.js</code> + Chromium <code>LocalAuth</code>, QR/Pairing 8-Digit, Proxy HTTP/SOCKS5, Auto-Hibernasi Idle
      </div>
      <div class="arch-node amber">
        <strong>CloudApiDriver</strong>
        Meta Graph API v21.0 tanpa Chromium (hemat RAM), Template HSM WABA, Interactive Buttons, List &amp; CTA URL
      </div>
    </div>
  </div>
</section>

<!-- PAGE 5: BAB 1.2 KEAMANAN & RBAC -->
<section class="page">
  <h2 class="sec-title">1.2 Model Keamanan, Autentikasi, Privasi &amp; RBAC 4-Tier</h2>
  <p>Aplikasi menerapkan pertahanan berlapis pada sisi pengguna konsol, integrasi mesin-ke-mesin, maupun perlindungan privasi data percakapan:</p>

  <table class="doc-table compact-table">
    <thead>
      <tr><th style="width:24%;">Lapisan Keamanan</th><th style="width:36%;">Mekanisme Implementasi</th><th style="width:40%;">Peran &amp; Perlindungan</th></tr>
    </thead>
    <tbody>
      <tr>
        <td><strong>Autentikasi Konsol &amp; CSRF</strong></td>
        <td>Password di-hash dengan <code>crypto.scrypt</code> (salt acak). Login menerbitkan JWT HMAC-SHA256 dalam cookie <code>HttpOnly</code> (<code>wa_gw_token</code>) + cookie CSRF <code>wa_gw_csrf</code>.</td>
        <td>Mencegah XSS mencuri token sesi, memvalidasi <code>Origin</code>/<code>Sec-Fetch-Site</code>/<code>X-CSRF-Token</code>, lockout otomatis setelah 5 gagal login (15 menit), serta pencabutan per perangkat (<code>jti</code>).</td>
      </tr>
      <tr>
        <td><strong>2FA TOTP &amp; Recovery Code</strong></td>
        <td>TOTP 6-digit standar Authenticator (<code>/api/auth/2fa/*</code>) dengan anti-replay step tracking &amp; kode pemulihan sekali pakai ter-hash.</td>
        <td>Melindungi akun operator &amp; admin meski password bocor; admin dapat melakukan <em>force reset 2FA</em> jika perangkat operator hilang.</td>
      </tr>
      <tr>
        <td><strong>Enkripsi Rahasia Database</strong></td>
        <td>Modul <code>cryptoStore.js</code> mengenkripsi rahasia sensitif menggunakan AES-256-GCM dengan <code>DATA_ENCRYPTION_KEY</code>.</td>
        <td>Melindungi API key sesi, webhook secret, token Cloud API, kredensial proxy, dan secret TOTP dalam SQLite serta mendukung rotasi kunci atomik (<code>scripts/rotate-encryption-key.js</code>).</td>
      </tr>
      <tr>
        <td><strong>Privasi Riwayat Outbound-Only</strong></td>
        <td>Migrasi <code>008</code> &amp; <code>009</code> + <code>DISABLE_AUTO_HISTORY_SYNC=true</code>; pesan masuk pribadi hanya diproses in-memory untuk otomasi &amp; webhook.</td>
        <td>Mencegah penyimpanan chat pribadi maupun unduhan media masuk pribadi di server, sementara riwayat pesan keluar aplikasi/API tetap dapat diaudit &amp; dihapus aman tanpa merusak hitungan kuota harian.</td>
      </tr>
      <tr>
        <td><strong>Scoped API Key &amp; SSRF Protection</strong></td>
        <td>API key terbatas berawalan <code>wa_ak_</code> (atau key sesi <code>wa_sk_</code>) dengan pembatasan scope &amp; IP CIDR (<code>net.BlockList</code>).</td>
        <td>Koneksi webhook &amp; media URL memakai DNS pinning anti-TOCTOU/rebinding serta opsi blokir IP privat (<code>BLOCK_PRIVATE_WEBHOOKS</code>).</td>
      </tr>
    </tbody>
  </table>

  <table class="doc-table compact-table">
    <thead>
      <tr><th style="width:16%;">Peran Sesi</th><th style="width:24%;">Target Pengguna</th><th style="width:60%;">Hak Akses Operasional pada Sesi WhatsApp</th></tr>
    </thead>
    <tbody>
      <tr><td><code>viewer</code></td><td>Auditor / Pengawas</td><td>Membaca daftar sesi, analitik, log riwayat keluar, log API, kontak, grup, dan Live Inbox (hanya baca).</td></tr>
      <tr><td><code>agent</code></td><td>Petugas Layanan / CS</td><td>Semua hak <code>viewer</code> + membalas pesan di Live Inbox, kirim pesan tunggal, klaim tiket, catatan internal, &amp; mode handoff.</td></tr>
      <tr><td><code>operator</code></td><td>Admin Unit Layanan</td><td>Semua hak <code>agent</code> + pindai QR, start sesi, kelola kontak/tag/impor, buat template/auto-reply/flow, bulk broadcast, jeda antrean, serta hapus riwayat pesan keluar.</td></tr>
      <tr><td><code>owner</code></td><td>Pemilik Sesi / Admin</td><td>Kendali penuh: stop/logout/hapus sesi, ubah konfigurasi driver/proxy/webhook, putar API key, drain antrean, dan kelola grup WA.</td></tr>
    </tbody>
  </table>
</section>

<!-- PAGE 6-11: BAB 2 HOME PAGE -->
<section class="page">
  <div class="chap-kicker">BAB 2 — ALUR HALAMAN PUBLIK</div>
  <h1 class="chap-title">Home Page (<code>http://localhost:3000/</code>)</h1>
  <p class="chap-sub">Titik masuk utama bagi pengguna baru, operator unit, maupun tim pengembang untuk mengenal kapabilitas platform, kebijakan registrasi aktif, dan dokumentasi API.</p>
  <h2 class="sec-title">2.1 Navigasi Atas, Hero &amp; Workflow Switcher Interaktif</h2>
  <p>Saat aplikasi dibuka pada <code>http://localhost:3000</code>, pengguna disambut halaman beranda (<code>#homeView</code>) dengan header transparan lengket (sticky frosted header) berisi tautan jangkar bagian (<em>Kapabilitas</em>, <em>Alur Kerja</em>, <em>Demo &amp; API</em>), tombol <strong>Masuk</strong> (<code>/login</code>), tombol <strong>Daftar Akun</strong> (<code>/register</code>), dan tombol pengubah tema terang/gelap (<code>#btnThemeToggle</code>).</p>
  <p>Di bagian Hero, sisi kiri menampilkan tajuk utama, CTA cepat (<strong>Buat Akun Pengguna</strong> dan <strong>Masuk ke Konsol</strong>), serta status pendaftaran mandiri real-time dari <code>GET /api/auth/status</code>. Sisi kanan menampilkan widget interaktif <strong>Alur Kerja Gateway (Live Preview)</strong> dengan 4 tab bernomor (<code>01 Tautkan QR</code>, <code>02 Antrean &amp; Jeda</code>, <code>03 Kontak &amp; Jadwal</code>, <code>04 Inbox &amp; Webhook</code>).</p>
  ${figureBlock(shots, '01_home_hero', 1, 'Home Page — Bagian Hero & Alur Kerja Gateway (Langkah 01)', 'Menampilkan header publik, CTA Daftar/Masuk, status kebijakan pendaftaran aktif, dan strip teknologi inti.')}
</section>

<section class="page">
  ${figureBlock(shots, '02_home_step4', 2, 'Home Page — Switcher Alur Kerja Langkah 04 (Inbox & Webhook)', 'Saat tab 04 diklik, pratinjau langsung menjelaskan Live Inbox dua arah serta header tanda tangan HMAC-SHA256.')}
  <h2 class="sec-title">2.2 Kapabilitas Inti, Spotlight Operasional &amp; Showcase Pengujian</h2>
  <p>Menggulir ke bawah menampilkan empat bagian informatif utama:</p>
  <ul class="clean">
    <li><strong>Grid 4 Kapabilitas Inti (<code>#kapabilitas</code>):</strong> Isolasi Antrean &amp; Anti-Ban, Smart Auto-Reply NLP, CRM Kontak/Grup/Media (ringkasan <em>6 Jenis</em> kategori konten: Teks, Media, Lokasi, Poll, Kontak, Acara — yang pada form Kirim dipecah menjadi 7 tab termasuk URL Media &amp; Upload File), serta Keamanan RBAC, 2FA &amp; OpenAPI 3.0.</li>
    <li><strong>Team Spotlight &amp; Metrik Arsitektur:</strong> Menjelaskan isolasi akses Pola A &amp; Pola B, warm-up kuota &amp; opt-out otomatis, analitik WIB, serta strip metrik (<code>1:1</code> antrean serial, <code>4</code> mode pencocokan, <code>6 Jenis</code> konten, <code>HMAC + 2FA</code>).</li>
    <li><strong>Cara Kerja 4 Langkah (<code>#alur-kerja</code>):</strong> Tautkan Perangkat &rarr; Atur Kontak &amp; Spintax &rarr; Kirim &amp; Jadwalkan &rarr; Pantau Inbox &amp; Webhook.</li>
    <li><strong>3 Kartu Showcase Modul &amp; Integrasi (<code>#studi-kasus</code>):</strong> Pratinjau visual Heatmap Jam Kirim WIB, Playground Variasi Spintax Interaktif, serta cuplikan request cURL REST API dengan tautan ke <code>/api/docs/openapi.json</code> dan <code>/api/docs/postman.json</code>.</li>
  </ul>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '03_home_kapabilitas', 3, 'Home Page — Grid Keunggulan Inti Gateway', 'Empat pilar utama kemampuan platform yang ditampilkan pada bagian #kapabilitas.')}
</section>

<section class="page">
  ${figureBlock(shots, '04_home_showcase', 4, 'Home Page — Showcase Analitik WIB, Playground Spintax & REST API', 'Pengunjung dapat langsung mencoba pengacakan teks Spintax dan menyalin contoh integrasi cURL beserta tautan OpenAPI/Postman.')}
  <h2 class="sec-title">2.3 Ringkasan Peran Tim, Banner Ajakan, Footer &amp; Ketentuan Layanan</h2>
  <p>Bagian akhir Home Page memetakan tiga peran utama pengguna (Administrator Gateway, Operator Sesi &amp; Inbox, dan Tim Integrasi Sistem), diikuti banner CTA gelap, footer berisi akses cepat <code>GET /api/health</code>, serta tombol untuk membuka dialog <strong>Ketentuan Layanan &amp; Privasi Gateway</strong> (<code>#termsModal</code>).</p>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '05_home_roles', 5, 'Home Page — Kartu Peran Tim & Banner Ajakan Mulai', 'Menjelaskan pembagian tanggung jawab Administrator, Operator, dan Tim Integrasi.')}
</section>

<section class="page">
  ${figureBlock(shots, '06_home_terms', 6, 'Home Page — Modal Ketentuan Layanan & Privasi Gateway', 'Menegaskan kebijakan anti-spam, kepatuhan Opt-Out (STOP/BERHENTI), dan penyimpanan lokal .wwebjs_auth.')}
</section>

<!-- PAGE 12-16: BAB 3 REGISTRASI & LOGIN -->
<section class="page">
  <div class="chap-kicker">BAB 3 — ALUR AUTENTIKASI</div>
  <h1 class="chap-title">Alur Registrasi Mandiri (<code>/register</code>) &amp; Login (<code>/login</code>)</h1>
  <p class="chap-sub">Penjelasan lengkap proses pendaftaran akun operator baru, kebijakan pendaftaran dinamis, serta autentikasi multi-metode dengan proteksi 2FA.</p>
  <h2 class="sec-title">3.1 Alur Registrasi Pengguna Mandiri (<code>/register</code>)</h2>
  <p>Halaman registrasi (<code>#registerView</code>) dikendalikan secara dinamis oleh kebijakan sistem pada tabel <code>gateway_settings</code>. Saat halaman dimuat, aplikasi memanggil <code>GET /api/auth/status</code> untuk menampilkan banner kebijakan aktif (<code>#regPolicyInfo</code>).</p>
  <ul class="clean">
    <li><strong>Jika Pendaftaran Dibuka (<code>allow_public_registration = true</code>):</strong> Pengguna mengisi Nama Lengkap (maks. 80 karakter), Username (3–40 karakter, menolak kata terlarang seperti <code>admin</code>, <code>system</code>, <code>root</code>), Password (minimal 6 karakter, atau 10 karakter dengan 3 kelas karakter bila <code>REQUIRE_STRONG_PASSWORD=true</code>), Konfirmasi Password, dan menyetujui Ketentuan Layanan.</li>
    <li><strong>Submit &amp; Auto-Login:</strong> Mengirim <code>POST /api/auth/register</code> langsung membuat user baru berkuota default (mis. maksimal 3 akun WA), menerbitkan cookie JWT HttpOnly + CSRF, dan mengarahkan browser ke <code>/dashboard</code>.</li>
    <li><strong>Jika Pendaftaran Ditutup:</strong> Form disembunyikan dan digantikan kartu pemberitahuan <em>"Pendaftaran Mandiri Sedang Ditutup"</em> (<code>#regClosedNotice</code>).</li>
  </ul>
  ${figureBlock(shots, '07_register_initial', 7, 'Halaman Registrasi (/register) — Tampilan Awal & Banner Kebijakan Kuota', 'Banner kebijakan menampilkan status pendaftaran mandiri dan kuota sesi otomatis bagi pendaftar baru.')}
</section>

<section class="page">
  ${figureBlock(shots, '08_register_filled', 8, 'Halaman Registrasi — Contoh Pengisian Form Lengkap', 'Setiap field password memiliki tombol intip (eye toggle) yang aksesibel dan validasi kecocokan konfirmasi password.')}
</section>

<section class="page">
  ${figureBlock(shots, '09_register_success', 9, 'Hasil Registrasi Sukses — Masuk Otomatis ke Dashboard Operator', 'Pengguna baru langsung masuk ke konsol dengan kuota sesi pribadi (0/3) dan menu ruang kerja operator tanpa tab Administrasi.')}
  <h2 class="sec-title">3.2 Alur Login Multi-Metode (<code>/login</code>)</h2>
  <p>Halaman Login (<code>#loginView</code>) menyediakan dua metode autentikasi:</p>
  <ol class="clean">
    <li><strong>Tab Username &amp; Password (<code>#tabLoginCredentials</code>):</strong> Memanggil <code>POST /api/auth/login</code> dengan verifikasi hash <code>crypto.scrypt</code> constant-time, proteksi lockout setelah 5 percobaan gagal (15 menit), dan rate-limit per IP.</li>
    <li><strong>Verifikasi Langkah ke-2 (2FA Authenticator):</strong> Jika akun mengaktifkan 2FA, form memunculkan <code>#login2faBox</code> untuk memasukkan kode 6-digit TOTP atau Recovery Code (<code>POST /api/auth/2fa/verify-login</code>).</li>
    <li><strong>Tab Pakai X-API-Key (<code>#tabLoginApiKey</code>):</strong> Memungkinkan login menggunakan <code>MASTER_API_KEY</code> atau Session API Key (<code>wa_sk_*</code>) via <code>POST /api/auth/login-key</code> yang menukar kunci menjadi cookie HttpOnly + CSRF tanpa menyimpan API key di <code>localStorage</code>.</li>
  </ol>
</section>

<section class="page">
  ${figureBlock(shots, '10_login_credentials', 10, 'Halaman Login (/login) — Tab Username & Password', 'Mendukung autentikasi akun lokal, visibilitas password, proteksi brute-force lockout, dan tantangan 2FA TOTP jika aktif.')}
</section>

<section class="page">
  ${figureBlock(shots, '11_login_apikey', 11, 'Halaman Login (/login) — Tab Pakai X-API-Key', 'Memungkinkan masuk menggunakan MASTER_API_KEY atau kunci sesi wa_sk_* yang langsung ditukar ke cookie HttpOnly aman.')}
</section>

<!-- PAGE 17-20: BAB 4 SHELL NAVIGASI & PROFIL -->
<section class="page">
  <div class="chap-kicker">BAB 4 — NAVIGASI &amp; AKUN</div>
  <h1 class="chap-title">Shell Navigasi Dashboard &amp; Profil Keamanan Akun</h1>
  <p class="chap-sub">Struktur tata letak ruang kerja konsol, pencarian cepat kontekstual, pemantauan Socket.IO, mode gelap, serta pengelolaan keamanan akun pribadi.</p>
  <h2 class="sec-title">4.1 Struktur Sidebar, Topbar &amp; Mode Tampilan</h2>
  <p>Setelah autentikasi berhasil, seluruh operasional berada pada rute tunggal <code>/dashboard</code> dengan sinkronisasi hash URL (mis. <code>/dashboard#view=riwayat&amp;sub=inbox</code>):</p>
  <ul class="clean">
    <li><strong>Sidebar Kiri (lebar <code>276px</code> di desktop via <code>lg:w-[276px]</code> / Drawer di layar &lt; 1024px):</strong> Terbagi menjadi tiga kelompok: <em>Ruang Kerja</em> (Dasbor &amp; Akun, Kirim &amp; Broadcast, Kontak &amp; Segmen, Riwayat &amp; Live Inbox), <em>Otomasi &amp; Integrasi</em> (Template &amp; Auto-Reply, Webhook &amp; API), serta <em>Administrasi</em> (Sistem &amp; Pengguna — khusus Admin).</li>
    <li><strong>Topbar Kontekstual:</strong> Menampilkan breadcrumb &amp; judul menu aktif, kotak <em>Quick Search</em> yang tersambung otomatis ke filter tab aktif, badge status <code>Socket Aktif</code>, tombol <code>+ Tambah Akun</code>, pengubah tema Terang/Gelap, dan menu dropdown akun pengguna.</li>
    <li><strong>Banner Keamanan Password Awal:</strong> Jika admin masih memakai password default bawaan <code>.env</code>, banner kuning dengan pintasan <em>Ubah Password</em> otomatis tampil di atas konten.</li>
  </ul>
  ${figureBlock(shots, '12_shell_dark_menu', 12, 'Shell Dashboard Mode Gelap & Menu Dropdown Akun', 'Tampilan mode gelap konsol beserta dropdown ringkasan peran akun, pintasan Kelola Profil & 2FA, dan Keluar dari Konsol.')}
</section>

<section class="page">
  <h2 class="sec-title">4.2 Modal Profil &amp; Keamanan Akun (<code>#profileModal</code>)</h2>
  <p>Pengguna yang masuk dengan username &amp; password dapat membuka dialog Profil &amp; Keamanan Akun dari dropdown kanan atas. Modal ini terbagi menjadi tiga tab:</p>
  <div class="grid-2">
    <div class="card-mini">
      <h4>1. Tab Profil</h4>
      Memeriksa username, peran, dan kuota sesi; mengubah Nama Tampilan; mengaktifkan/menonaktifkan 2FA TOTP Authenticator melalui QR setup + kode pemulihan; serta mengganti password (otomatis mencabut sesi perangkat lain).
    </div>
    <div class="card-mini">
      <h4>2. Tab Sesi Login (JTI)</h4>
      Menampilkan daftar perangkat aktif berdasarkan token <code>jti</code>, User-Agent, alamat IP, dan waktu aktif terakhir dengan tombol cabut satu sesi atau <em>Cabut Semua Sesi</em>.
    </div>
  </div>
  <p><strong>3. Tab API Key (Scoped API Keys):</strong> Membuat kunci integrasi terbatas berawalan <code>wa_ak_*</code> dengan label khusus, pembatasan sesi WA, masa berlaku (hari), daftar IP/CIDR diizinkan (<code>allowed_ips</code>), dan 8 permission scopes granular.</p>
  ${figureBlock(shots, '13_profile_general', 13, 'Modal Profil & Keamanan Akun — Tab Profil, 2FA & Ubah Password', 'Pengguna dapat memperbarui nama tampilan, mengaktifkan 2FA Google Authenticator/Authy, dan mengganti kata sandi.')}
</section>

<section class="page fig-only">
  ${figureBlock(shots, '14_profile_sessions', 14, 'Modal Profil & Keamanan Akun — Tab Sesi Login Perangkat', 'Melacak seluruh perangkat aktif beserta alamat IP dan waktu aktivitas untuk mencabut akses yang mencurigakan.')}
</section>

<section class="page">
  ${figureBlock(shots, '15_profile_apikeys', 15, 'Modal Profil & Keamanan Akun — Tab Scoped API Key (wa_ak_)', 'Membuat API key terbatas per scope aksi, masa berlaku, sesi tertentu, serta whitelist IP/CIDR.')}
</section>

<!-- PAGE 21-28: BAB 5 MODUL 1 DASBOR -->
<section class="page">
  <div class="chap-kicker">BAB 5 — MODUL 1 DASHBOARD</div>
  <h1 class="chap-title">Dasbor &amp; Akun (<code>#view-dasbor</code>)</h1>
  <p class="chap-sub">Pusat kendali pemantauan kesehatan sistem, analitik lalu lintas pesan, manajemen siklus hidup akun WhatsApp, dan pengujian kirim cepat.</p>
  <h2 class="sec-title">5.1 Strip KPI Real-Time &amp; 6 Panel Analitik Operasional</h2>
  <p>Bagian atas menampilkan hingga 6 kartu KPI real-time: <strong>Sesi Terhubung</strong>, <strong>Antrean Aktif</strong> (menunggu/proses serta mode BullMQ Redis atau In-Memory Fallback), <strong>Pesan Terkirim &amp; Gagal</strong>, <strong>Pesan Masuk</strong>, <strong>Auto-Reply Terpicu</strong>, serta <strong>Memori Server &amp; Uptime</strong> (khusus Admin).</p>
  <p>Di bawahnya terdapat panel <strong>Ringkasan Performa &amp; Analitik Gateway</strong> dengan filter sesi, rentang waktu (<code>Hari Ini</code>, <code>7 Hari</code>, <code>30 Hari</code>, <code>90 Hari</code>), serta tombol ekspor <code>CSV</code> atau <code>JSON</code>:</p>
  <ul class="clean">
    <li><strong>Grafik Tren Interaksi (Dual-Spline):</strong> Membandingkan kurva pesan keluar vs masuk harian beserta rasio persentase terkirim.</li>
    <li><strong>Trafik Harian Bertumpuk:</strong> Diagram batang kapsul harian membandingkan volume masuk, terkirim, dan gagal.</li>
    <li><strong>Kuota Harian &amp; Top Auto-Reply:</strong> Memantau konsumsi kuota progresif harian per akun WA dan aturan auto-reply terpopuler.</li>
    <li><strong>Trafik Jam WIB (00–23) &amp; Funnel Pengiriman:</strong> Mengidentifikasi jam sibuk WIB serta proporsi status Dibaca/Diputar, Tersampaikan, Terkirim, dan Gagal.</li>
    <li><strong>SLA Respon Pertama &amp; Beban Kerja Operator Inbox:</strong> Mengukur rata-rata waktu respon pertama petugas, percakapan terjawab, menunggu balasan, dan antrean terlambat <code>Overdue &gt;15 Menit</code>.</li>
  </ul>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '16_dasbor_kpi', 16, 'Dasbor & Akun — Strip 6 KPI & Grafik Tren Harian', 'Menampilkan ringkasan koneksi sesi, status antrean, total pesan, konsumsi memori server, dan grafik tren interaksi 7 hari.')}
</section>

<section class="page">
  ${figureBlock(shots, '17_dasbor_analytics', 17, 'Dasbor & Akun — Kuota Sesi, Trafik Jam WIB, Funnel & SLA Operator', 'Visualisasi jam puncak WIB, persentase funnel pengiriman, serta metrik SLA respon pertama Team Inbox.')}
  <h2 class="sec-title">5.2 Direktori Akun WhatsApp, Menu Kelola, Uji Kirim Cepat &amp; Aktivitas Real-Time</h2>
  <p>Bagian bawah terbagi menjadi dua kolom (8:4): <strong>Daftar Akun WhatsApp</strong> di kiri (pencarian instan, filter status <em>Semua / Terhubung / Menunggu QR / Terputus</em>, serta toggle tampilan <strong>Kartu</strong> maupun <strong>Tabel</strong>). Tombol <strong>Kelola (...)</strong> kini memuat 9 aksi (menu <em>Sinkron Riwayat Chat</em> telah dihapus demi privasi): <em>Salin API Key</em>, <em>Akses User</em>, <em>Ubah Konfigurasi</em>, <em>Aktifkan / Restart Sesi</em>, <em>Hentikan Sementara</em>, <em>Info Perangkat</em>, <em>Status WA &amp; Profil</em>, <em>Logout WhatsApp</em>, dan <em>Hapus Akun</em>.</p>
  <p>Di kolom kanan terdapat <strong>Uji Kirim Cepat</strong> dan panel <strong>Aktivitas Real-Time</strong> dengan tab <em>Log Real-Time</em> (stream Socket.IO) serta <em>Pesan Terakhir</em> (kini menampilkan log pesan keluar berlabel sumber: <code>Keluar (API | Otomasi | Dashboard) | session_id</code>).</p>
</section>

<section class="page">
  ${figureBlock(shots, '18_dasbor_cards', 18, 'Dasbor & Akun — Daftar Akun (Mode Kartu), Menu Kelola (9 Aksi) & Pesan Terakhir Outbound', 'Setiap akun terisolasi dengan status koneksi, statistik antrean, dropdown Kelola terbaru tanpa Sinkron Riwayat Chat, serta panel Uji Kirim dan Aktivitas Real-Time.')}
</section>

<section class="page">
  ${figureBlock(shots, '19_dasbor_table', 19, 'Dasbor & Akun — Daftar Akun WhatsApp (Mode Tabel)', 'Tampilan tabel padat untuk memantau banyak nomor WhatsApp sekaligus dalam satu layar.')}
  <h2 class="sec-title">5.3 Modal Tambah/Edit Akun, Dual Driver &amp; Hak Akses Sesi</h2>
  <p>Tombol <code>+ Tambah Akun</code> membuka <code>#sessionModal</code> yang mendukung dua jenis transport driver:</p>
  <ul class="clean">
    <li><strong>WhatsApp Web (<code>wwebjs</code>):</strong> Penautan via QR Code atau Kode Pairing HP 8-digit (<code>#qrModal</code>). Mendukung <em>Auto-Hibernate Idle</em>, proxy HTTP/SOCKS4/SOCKS5 per sesi, filter 16 event webhook, jeda acak &amp; override Jam Tenang WIB, Auto-Reject Panggilan Masuk, serta Progressive Warm-Up Kuota Harian.</li>
    <li><strong>Meta WhatsApp Cloud API (<code>cloud_api</code>):</strong> Terhubung langsung ke Graph API v21.0 tanpa Chromium (hemat RAM) dengan Phone Number ID, WABA Business ID, Verify Token, Access Token, App Secret, URL Callback Webhook (<code>/api/webhooks/meta-cloud/:sessionId</code>), verifikasi kredensial, dan daftar template HSM WABA.</li>
  </ul>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '20_session_wwebjs', 20, 'Modal Tambah Akun WhatsApp — Pengaturan Lanjutan Driver wwebjs', 'Menampilkan opsi transport Chromium LocalAuth, Auto-Hibernate Idle, Proxy URL, Webhook Secret HMAC-SHA256, dan filter 16 event.')}
</section>

<section class="page fig-only">
  ${figureBlock(shots, '21_session_cloudapi', 21, 'Modal Tambah Akun WhatsApp — Driver Meta WhatsApp Cloud API Resmi', 'Konfigurasi Graph API v21.0 beserta URL callback webhook bertanda tangan X-Hub-Signature-256 tanpa memerlukan Chromium.')}
</section>

<section class="page">
  ${figureBlock(shots, '22_session_access', 22, 'Modal Akses Pengguna Sesi — Penugasan Operator Pola A', 'Admin dapat menambahkan atau mencabut hak akses operator per sesi (owner, operator, agent, atau viewer).')}
</section>

<!-- PAGE 29-32: BAB 6 MODUL 2 KIRIM & BROADCAST -->
<section class="page">
  <div class="chap-kicker">BAB 6 — MODUL 2 DASHBOARD</div>
  <h1 class="chap-title">Kirim &amp; Broadcast (<code>#view-kirim</code>)</h1>
  <p class="chap-sub">Modul pengiriman pesan tunggal multi-format, broadcast massal fleksibel, dan penjadwalan campaign berulang maupun berbasis ekspresi Cron WIB.</p>
  <h2 class="sec-title">6.1 Sub-tab 1: Kirim Tunggal &amp; Media + Rich Editor + Peta Interaktif</h2>
  <ul class="clean">
    <li><strong>Pemilihan Tujuan &amp; Cek Nomor:</strong> Ketik manual nomor (<code>628...</code> / <code>08...</code> / JID grup <code>@g.us</code>), pilih via autocomplete, buka modal Kontak &amp; Grup (<code>#singleTargetModal</code>), atau gunakan <em>Cek Nomor</em> (serta batch check hingga 50 nomor).</li>
    <li><strong>7 Pilihan Konten Pesan:</strong> <em>Teks</em>, <em>URL Media</em> (multi-URL + tombol Tes Tautan anti-SSRF), <em>Upload File</em> (multi-file hingga 10 item, drag-drop, Ctrl+V gambar, rekam suara, kompresi gambar &gt;1.5MB, Dokumen/Stiker/Voice Note/HD/ViewOnce/GIF), <em>Lokasi GPS</em>, <em>Polling</em>, <em>Kontak vCard</em>, dan <em>Acara WA</em>.</li>
    <li><strong>Rich Text Editor (<code>Mode Visual</code> &amp; <code>Mode Teks WA</code>):</strong> Dilengkapi toolbar format WhatsApp (Bold, Italic, Strike, Monospace, List, Quote, Spintax), Undo/Redo, Emoji Picker, pencarian kata, serta tombol perluas layar editor.</li>
    <li><strong>Session Pool Routing &amp; Opsi Lanjutan:</strong> Pilih <em>Pool Kategori Akun</em> dengan strategi <code>Round Robin</code>, <code>Kuota Tersisa Terbanyak</code>, atau <code>Sticky Peer</code>, plus variasi pesan Spintax, Quote Message ID, Mention Grup, dan Pratinjau WhatsApp Live.</li>
    <li><strong>Peta Lokasi Interaktif (Leaflet):</strong> Klik <em>Pilih Langsung di Peta</em> untuk membuka <code>#mapPickerModal</code> dengan pencarian alamat Nominatim, deteksi GPS perangkat, preset cepat, riwayat lokasi, dan parsing tautan Google Maps.</li>
  </ul>
  ${figureBlock(shots, '23_kirim_single', 23, 'Kirim & Broadcast — Sub-tab Kirim Tunggal & Media', 'Menampilkan 7 pilihan tipe konten, toolbar Rich Text Editor (Visual / Teks WA), chip sisipan token variabel, dan pratinjau bubble pesan langsung.')}
</section>

<section class="page">
  ${figureBlock(shots, '24_kirim_map_picker', 24, 'Kirim & Broadcast — Modal Pemilih Lokasi GPS Interaktif (Leaflet)', 'Operator dapat menggeser pin peta OpenStreetMap, mencari alamat, atau memilih preset lokasi cepat untuk mengisi koordinat otomatis.')}
  <h2 class="sec-title">6.2 Sub-tab 2: Broadcast Massal</h2>
  <p>Mendukung pengiriman serentak hingga 500 penerima sekali antre tanpa melanggar batas aman WhatsApp karena setiap pesan diproses serial per sesi mengikuti jeda acak anti-ban:</p>
  <ul class="clean">
    <li><strong>Sumber Target Fleksibel:</strong> Pilih langsung dari Kontak / Grup WA (Tanpa CSV), berdasarkan Tag Kontak Sesi, atau tempel/unggah file CSV / TXT / Excel (<code>.xlsx</code>) lengkap dengan <em>Column Mapper</em> interaktif.</li>
    <li><strong>Anti-Bot, Pool &amp; Personalisasi:</strong> Mendukung template multi-varian, Spintax, variabel custom kontak, routing pool kategori akun, serta tombol <em>Uji 3 Variasi</em> sebelum dimasukkan ke antrean.</li>
  </ul>
</section>

<section class="page">
  ${figureBlock(shots, '25_kirim_bulk', 25, 'Kirim & Broadcast — Sub-tab Broadcast Massal', 'Menyediakan pemilihan target terintegrasi dengan kontak/tag tanpa wajib CSV serta pembuat pesan Spintax anti-bot.')}
  <h2 class="sec-title">6.3 Sub-tab 3: Pesan Terjadwal &amp; Campaign Cron WIB</h2>
  <p>Menyediakan dua mekanisme penjadwalan otomatis yang dieksekusi oleh <code>SchedulerService</code> setiap 15 detik: <strong>Campaign Massal Terjadwal</strong> (frekuensi <code>Sekali Kirim</code>, <code>Harian</code>, <code>Mingguan</code>, <code>Bulanan</code>, atau <code>Cron Ekspresi 5-Field WIB</code> seperti <code>0 8 * * 1-5</code>, kontrol Jeda/Lanjutkan/Duplikat/Batalkan, dan ekspor log eksekusi CSV) serta <strong>Jadwal Pesan Tunggal</strong> (<code>/api/schedules</code>).</p>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '26_kirim_schedule', 26, 'Kirim & Broadcast — Sub-tab Pesan Terjadwal & Campaign Cron WIB', 'Konfigurasi campaign terjadwal berulang maupun berbasis Cron WIB dengan target kontak, tag segmen, atau CSV/Excel.')}
</section>

<!-- PAGE 33-36: BAB 7 MODUL 3 KONTAK -->
<section class="page">
  <div class="chap-kicker">BAB 7 — MODUL 3 DASHBOARD</div>
  <h1 class="chap-title">Kontak &amp; Segmen (<code>#view-kontak</code>)</h1>
  <p class="chap-sub">CRM kontak terisolasi per akun WhatsApp dengan indeks pencarian FTS5, segmentasi label berwarna, deteksi duplikat, dan manajemen grup WhatsApp.</p>
  <h2 class="sec-title">7.1 Sub-tab 1: Buku Kontak &amp; Impor CSV / Excel</h2>
  <ul class="clean">
    <li><strong>Label / Segmen Akun:</strong> Buat tag berwarna khusus untuk memfilter kontak atau dijadikan target broadcast/campaign.</li>
    <li><strong>Editor Manual &amp; Atribut Custom:</strong> Simpan nomor telepon, nama lengkap, catatan internal, status opt-out, multi-tag, serta pasangan <code>key=value</code> yang otomatis menjadi variabel template.</li>
    <li><strong>Impor CSV / Excel (<code>.xlsx</code>) dengan Dry-Run &amp; Column Mapper:</strong> Unggah file, petakan kolom nomor/nama/atribut via modal pemetaan kolom, jalankan validasi simulasi (dry-run) sebelum simpan, dan masukkan ke tag tujuan.</li>
    <li><strong>Aksi Massal, Sinkron WA &amp; Gabung Duplikat:</strong> Sinkronisasi kontak langsung dari akun WA tertaut, ekspor CSV UTF-8 BOM, aksi massal (tambah/lepas tag, opt-out, hapus), serta pemindai &amp; penggabung kontak duplikat (<code>#duplicateContactsModal</code>).</li>
  </ul>
  ${figureBlock(shots, '27_kontak_main', 27, 'Kontak & Segmen — Buku Kontak & Label Segmen', 'Menampilkan manajemen tag berwarna, editor kontak dengan atribut custom, filter FTS5, serta toolbar aksi massal.')}
</section>

<section class="page">
  ${figureBlock(shots, '28_kontak_import', 28, 'Kontak & Segmen — Sub-tab Impor Massal CSV / Excel', 'Mendukung file CSV, TXT, maupun Excel (.xlsx) lengkap dengan pilihan tag tujuan, uji Dry-Run, dan Column Mapper.')}
  <h2 class="sec-title">7.2 Sub-tab 2 &amp; 3: Grup WhatsApp &amp; Kontak Diblokir WA</h2>
  <p>Tab <strong>Grup WhatsApp</strong> menampilkan seluruh grup tersinkronisasi beserta jumlah anggota dan ID <code>@g.us</code>. Operator/Owner dapat menyinkron ulang, menghapus data grup lokal secara massal, atau membuka modal kelola grup (<code>#groupsModal</code>) untuk membuat grup baru, mengubah subjek/deskripsi/foto/izin admin, mengelola anggota, mereset invite link, serta menyetujui permintaan bergabung.</p>
  <p>Tab <strong>Diblokir WA</strong> memantau daftar nomor yang ditandai Opt-Out atau diblokir pada akun WhatsApp aktif beserta tombol buka blokir langsung.</p>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '29_kontak_groups', 29, 'Kontak & Segmen — Sub-tab Grup WhatsApp Tersinkronisasi', 'Pencarian nama atau ID grup @g.us, sinkronisasi ulang dari WhatsApp, serta aksi pengelolaan grup.')}
</section>

<section class="page fig-only">
  ${figureBlock(shots, '30_kontak_blocked', 30, 'Kontak & Segmen — Sub-tab Daftar Kontak Diblokir WA', 'Memantau nomor yang diblokir atau opt-out pada sesi WhatsApp terpilih untuk keperluan audit atau buka blokir.')}
</section>

<!-- PAGE 37-39: BAB 8 MODUL 4 RIWAYAT & LIVE INBOX -->
<section class="page">
  <div class="chap-kicker">BAB 8 — MODUL 4 DASHBOARD (PEMBARUAN UTAMA)</div>
  <h1 class="chap-title">Riwayat &amp; Live Inbox (<code>#view-riwayat</code>)</h1>
  <p class="chap-sub">Kendali antrean per sesi secara granular, riwayat &amp; penghapusan pesan keluar aplikasi/API, obrolan lanjutan (Team Inbox), serta pemantauan trafik REST API.</p>
  <h2 class="sec-title">8.1 Sub-tab 1: Kontrol Antrean &amp; Riwayat Audit Pesan Keluar</h2>
  <p>Panel atas menampilkan kartu <strong>Kontrol Antrean Per-Sesi</strong> secara independen (status antrean, jumlah job Menunggu/Proses/Selesai/Gagal, tombol <em>Jeda/Lanjutkan</em>, <em>Lihat Pekerjaan</em>, dan <em>Kosongkan Antrean / Drain</em>).</p>
  <p>Panel bawah kini berjudul <strong>Riwayat &amp; Audit Pesan Keluar</strong> dengan lencana <strong>Khusus Aplikasi &amp; API</strong>, menerapkan kebijakan privasi ketat:</p>
  <ul class="clean">
    <li><strong>Cakupan Data Privasi (Outbound-Only):</strong> Hanya menampilkan pesan keluar yang dikirim melalui <code>Dashboard Aplikasi</code>, <code>Otomasi, Jadwal &amp; Broadcast</code>, atau <code>REST API / API Key</code>. Filter <em>Arah Pesan</em>, opsi sumber <em>Pesan Masuk</em>, dan status <em>Masuk (received)</em> telah dihapus.</li>
    <li><strong>Mode Tampilan Ganda:</strong> Mode <em>Per Nomor</em> (cakupan <code>Per Nomor &amp; Akun WA</code> atau <code>Gabung Lintas Akun</code> dengan panel utas kanan dan tombol <code>Buka Live Inbox</code>) serta mode <em>Semua Log</em> (tabel kronologis dengan kotak centang).</li>
    <li><strong>Fitur Penghapusan Riwayat &amp; Retry Baru:</strong> Operator/Owner/Admin dapat menghapus satu catatan pesan (tombol <code>Hapus</code> di tabel, bubble, maupun modal detail), menghapus banyak pesan terpilih via <strong><code>Hapus Terpilih (N)</code></strong> (maks. 500), menghapus seluruh hasil filter via <strong><code>Hapus Filter</code></strong>, atau menghapus riwayat satu nomor/percakapan via <strong><code>Hapus Riwayat</code></strong> (<code>delete-peer</code>). Pesan yang masih berstatus <code>queued</code>/<code>processing</code> otomatis dilewati aman, media yatim dibersihkan, dan kuota harian tetap terjaga lewat tabel <code>deleted_outbound_quota_ledger</code>. Tombol retry kini berlabel <strong><code>Retry Semua Filter Gagal</code></strong> (mode Per Nomor) dan <strong><code>Kirim Ulang Gagal (N)</code></strong> (mode Semua Log).</li>
  </ul>
  ${figureBlock(shots, '31_riwayat_outbound', 31, 'Riwayat & Live Inbox — Kontrol Antrean & Riwayat Audit Pesan Keluar', 'Menampilkan lencana Khusus Aplikasi & API, tombol Hapus Filter dan Hapus Riwayat per nomor, tanpa filter arah masuk pribadi.')}
</section>

<section class="page">
  <h2 class="sec-title">8.2 Sub-tab 2: Kotak Masuk Obrolan (Live Inbox)</h2>
  <p>Workspace obrolan real-time untuk mengelola utas pesan keluar aplikasi/API per kontak atau grup, mengirim balasan lanjutan, dan menghapus riwayat percakapan:</p>
  <ul class="clean">
    <li><strong>Filter Operasional &amp; SLA:</strong> Filter <em>Belum Dibaca</em>, penugasan (<em>Semua / Tugas Saya / Belum Diklaim</em>), status tiket (<em>Open, Pending, Resolved</em>), arsip, serta Filter SLA (<em>Menunggu &gt;5m</em>, <em>Terlambat &gt;15m</em>, <em>Mode Petugas</em>).</li>
    <li><strong>Kolaborasi Operator &amp; Human Handoff:</strong> Klaim Tugas, pengalihan operator, <em>Mode Petugas (Jeda Bot)</em>, indikator presence antar operator, serta Catatan Internal Tim (berwarna kuning, tidak dikirim ke WA, mendukung <code>@mention</code>).</li>
    <li><strong>Aksi Pesan, Balasan Kaya &amp; Hapus Massal:</strong> Pencarian dalam utas, filter pesan berbintang, aksi pada bubble (Bintang, Balas/Quote, Reaksi Emoji, Edit, Teruskan, Tarik/Revoke, Hapus), sisip template via <code>/</code>, lampiran file/voice/GPS/vCard/Poll, serta tombol <strong><code>Hapus</code></strong> baru pada bilah <em>Pilih Massal</em> untuk operator/owner/admin.</li>
  </ul>
  ${figureBlock(shots, '32_riwayat_inbox', 32, 'Riwayat & Live Inbox — Kotak Masuk Obrolan (Live Inbox)', 'Menampilkan daftar utas aplikasi/API dengan kontrol SLA, penugasan operator, status tiket, Mode Petugas, dan panel percakapan interaktif.')}
</section>

<section class="page">
  <h2 class="sec-title">8.3 Sub-tab 3: Log Pemantauan Pengiriman Chat via API</h2>
  <p>Memantau seluruh request masuk ke endpoint pengiriman REST API (<code>/api/messages/send</code> &amp; <code>send-bulk</code>) lengkap dengan 4 kartu metrik ringkasan (<em>Total Request &amp; Rata-rata Latency</em>, <em>Diterima Antrean &amp; Deduplikasi Idempotency</em>, <em>Terkirim ke WhatsApp &amp; Gagal</em>, serta <em>Ditolak / Error API 4xx/5xx</em>), filter jenis kunci (<code>wa_sk_</code>, <code>wa_ak_</code>, Master Key, JWT, Tidak Valid), status HTTP, status WA, modal detail, dan ekspor CSV.</p>
  ${figureBlock(shots, '33_riwayat_apilogs', 33, 'Riwayat & Live Inbox — Log Pemantauan Pengiriman Chat via API', 'Memisahkan metrik penerimaan HTTP API (termasuk deteksi deduplikasi idempotency) dari status pengiriman aktual ke WhatsApp.')}
</section>

<!-- PAGE 40-43: BAB 9 MODUL 5 TEMPLATE & AUTO-REPLY -->
<section class="page">
  <div class="chap-kicker">BAB 9 — MODUL 5 DASHBOARD</div>
  <h1 class="chap-title">Template &amp; Auto-Reply (<code>#view-otomasi</code>)</h1>
  <p class="chap-sub">Ekosistem penyusunan pesan dinamis anti-bot, mesin penjawab otomatis berbasis Smart NLP Indonesia, token variabel cepat, serta builder Chatbot Flow multi-langkah.</p>
  <h2 class="sec-title">9.1 Sub-tab 1: Template Pesan Fleksibel</h2>
  <p>Operator dapat membuat pustaka template pesan berdasarkan kategori dengan cakupan global atau khusus satu akun WA, opsi <em>Bagikan ke operator tim</em>, sintaks Spintax <code>{a|b}</code>, variabel ber-default <code>{{nama|Bapak/Ibu}}</code>, multi-varian dipisah baris <code>---</code>, uji 3 variasi, dan tombol <em>Pakai di Kirim</em>.</p>
  ${figureBlock(shots, '34_otomasi_templates', 34, 'Template & Auto-Reply — Sub-tab Template Pesan Fleksibel', 'Editor template dilengkapi chip token cepat, pengaturan cakupan sesi, dan daftar template tersimpan dengan pintasan Pakai di Kirim.')}
</section>

<section class="page">
  <h2 class="sec-title">9.2 Sub-tab 2: Auto-Reply Kata Kunci &amp; Simulator NLP</h2>
  <p>Mengelola aturan balasan otomatis untuk pesan masuk personal dengan 4 mode pencocokan: <strong>Cerdas (Smart NLP)</strong> (memahami huruf berulang, typo ringan, imbuhan Bahasa Indonesia, slang umum, sinonim kamus, dan konteks percakapan), <strong>Mengandung (Contains)</strong>, <strong>Persis (Exact)</strong>, dan <strong>Regex aman</strong>. Dilengkapi prioritas, cooldown detik, hari &amp; jam aktif WIB, balas quote, grup, mode fallback, lampiran media, serta panel <em>Uji Konteks &amp; Simulasi Balasan</em>.</p>
  ${figureBlock(shots, '35_otomasi_autoreply', 35, 'Template & Auto-Reply — Sub-tab Auto-Reply & Simulator Konteks NLP', 'Memudahkan konfigurasi aturan pencocokan cerdas beserta simulasi riwayat percakapan langsung di dashboard.')}
</section>

<section class="page">
  <h2 class="sec-title">9.3 Sub-tab 3: Kata Kunci &amp; Token Cepat</h2>
  <p>Mengelola tombol chips sisipan cepat yang muncul di atas editor Kirim Tunggal, Broadcast, Campaign, Template, dan Auto-Reply. Sistem menyediakan token bawaan (<code>{{sapaan_waktu}}</code>, <code>{{nama|Bapak/Ibu}}</code>, <code>{{tanggal_hari_ini}}</code>, <code>{{hari}}</code>, <code>{{jam}}</code>, <code>{{nama_akun}}</code>) maupun variabel instansi kustom (seperti <code>{{nama_instansi}}</code>, <code>{{footer_layanan}}</code>, <code>{{alamat_kantor}}</code>) beserta nilai default otomatis dan tombol <em>Pulihkan Bawaan</em> untuk Admin.</p>
  ${figureBlock(shots, '36_otomasi_tokens', 36, 'Template & Auto-Reply — Sub-tab Kata Kunci & Token Cepat', 'Menyediakan preset cepat Spintax Salam, Variabel Unit, Penutup Layanan, serta pengurutan tampilan tombol chip.')}
</section>

<section class="page">
  <h2 class="sec-title">9.4 Sub-tab 4: Chatbot Flow Multi-Langkah &amp; Kamus Sinonim</h2>
  <p>Chatbot Flow Builder mendukung alur tanya-jawab berurutan dalam mode <strong>Builder Visual</strong> maupun <strong>JSON</strong> serta preset bawaan (<em>Preset Menu</em> dan <em>Preset SIMRS</em>). Tersedia 5 tipe langkah: <code>message</code>, <code>question</code>, <code>menu</code>, <code>http_lookup</code> (pemanggilan API internal berproteksi SSRF), dan <code>handoff</code> (eskalasi ke petugas Team Inbox). Dilengkapi tombol Simulasi (<code>#flowSimModal</code>), inspeksi State Aktif (<code>#flowStatesModal</code>), dan pengelola Kamus Sinonim Cerdas (<code>smart_synonyms</code>).</p>
  ${figureBlock(shots, '37_otomasi_flows', 37, 'Template & Auto-Reply — Sub-tab Chatbot Flow & Kamus Sinonim Cerdas', 'Builder visual/JSON untuk alur percakapan bertahap termasuk langkah http_lookup dan eskalasi petugas (handoff).')}
</section>

<!-- PAGE 44-46: BAB 10 MODUL 6 WEBHOOK & API -->
<section class="page">
  <div class="chap-kicker">BAB 10 — MODUL 6 DASHBOARD</div>
  <h1 class="chap-title">Webhook &amp; API (<code>#view-integrasi</code>)</h1>
  <p class="chap-sub">Workbench khusus pengembang untuk mengelola kredensial sesi, menguji webhook HMAC-SHA256, menghasilkan snippet 13 bahasa, dan menjelajahi OpenAPI 3.0.3.</p>
  <h2 class="sec-title">10.1 Kredensial Sesi, Penguji Webhook, Multi-Fan-Out &amp; Verifier HMAC</h2>
  <ul class="clean">
    <li><strong>API Key Sesi (<code>wa_sk_...</code>):</strong> Menyalin key sesi, mereset/memutar kunci (memutus koneksi socket lama), dan membuka Log Kirim API.</li>
    <li><strong>Penguji Webhook (<code>webhook.test</code>):</strong> Mengirim payload uji bertanda tangan ke URL target untuk memverifikasi respons HTTP 2xx.</li>
    <li><strong>Multi-Webhook Fan-Out:</strong> Menambahkan beberapa endpoint webhook tujuan per sesi (mis. ke backend utama dan CRM secara bersamaan) lengkap dengan secret HMAC opsional, filter event spesifik, batas retry, dan timeout ms.</li>
    <li><strong>Webhook Signature Verifier:</strong> Menghitung dan mencocokkan HMAC-SHA256 terhadap raw JSON body beserta contoh payload 4 event utama.</li>
  </ul>
  ${figureBlock(shots, '38_integrasi_webhooks', 38, 'Webhook & API — Kredensial Sesi, Penguji Webhook & Multi-Webhook Fan-Out', 'Panel kiri mengelola API Key sesi, ping uji webhook, fan-out multi-endpoint, serta verifier HMAC-SHA256.')}
</section>

<section class="page">
  <h2 class="sec-title">10.2 Penguji Kirim API, Generator Snippet 13 Bahasa &amp; OpenAPI Explorer</h2>
  <p>Kolom kanan menyediakan <strong>Penguji Kirim API &amp; Generator Snippet</strong> yang mendukung 9 tipe payload (<em>Teks</em>, <em>Upload File Multipart/Base64</em>, <em>URL / Multi-Media</em>, <em>Lokasi GPS</em>, <em>Polling</em>, <em>Kontak vCard</em>, <em>Acara</em>, <em>Template HSM</em>, dan <em>Interaktif Cloud</em>) dengan contoh kode otomatis dalam <strong>13 bahasa</strong>: cURL, Node.js, PHP, Python, Go, Java, Ruby, C# (.NET), Flutter/Dart, Rust, Kotlin, Swift, dan PowerShell. Di bawahnya terdapat Riwayat Pengiriman Webhook (dengan <em>Replay Gagal</em>) serta <strong>Interactive OpenAPI 3.0.3 Explorer</strong> + unduh OpenAPI JSON &amp; Postman Collection v2.1.</p>
  ${figureBlock(shots, '39_integrasi_snippets', 39, 'Webhook & API — Penguji Kirim API & Generator Snippet 13 Bahasa', 'Contoh payload dan kode siap pakai untuk 13 bahasa pemrograman serta tombol uji kirim langsung ke /api/messages/send.')}
</section>

<section class="page fig-only">
  ${figureBlock(shots, '40_integrasi_openapi', 40, 'Webhook & API — Interactive OpenAPI 3.0.3 Explorer', 'Menjelajahi seluruh 166 path endpoint REST API yang terkelompok rapi beserta ringkasan dan skema pengujian.')}
</section>

<!-- PAGE 47-50: BAB 11 MODUL 7 SISTEM & PENGGUNA -->
<section class="page">
  <div class="chap-kicker">BAB 11 — MODUL 7 DASHBOARD (ADMIN ONLY)</div>
  <h1 class="chap-title">Sistem &amp; Pengguna (<code>#view-sistem</code>)</h1>
  <p class="chap-sub">Menu tata kelola tingkat administrator untuk manajemen akses pengguna Pola A/B, kebijakan anti-ban global, backup database terenkripsi, keamanan TLS intranet, dan audit log.</p>
  <h2 class="sec-title">11.1 Sub-tab 1: Manajemen Pengguna &amp; Hak Akses Sesi (Pola A + Pola B)</h2>
  <p>Administrator dapat membuat, mengubah, menonaktifkan, atau menghapus akun pengguna konsol. Setiap akun dapat diatur peran konsolnya (<code>user</code> / <code>admin</code>), izin pembuatan akun WA mandiri (<strong>Pola B</strong> + kuota <code>max_sessions</code>), penugasan hak per sesi yang sudah ada (<strong>Pola A</strong>: <em>Tidak ada akses, Viewer, Agent, Operator, Owner</em>), serta kontrol darurat <em>Unlock Lockout</em> dan <em>Reset 2FA</em>.</p>
  ${figureBlock(shots, '41_sistem_users', 41, 'Sistem & Pengguna — Sub-tab Manajemen Pengguna (Pola A + Pola B)', 'Admin mengelola daftar pengguna, kuota pembuatan sesi pribadi, serta matriks penugasan peran per nomor WhatsApp.')}
</section>

<section class="page">
  <h2 class="sec-title">11.2 Sub-tab 2: Pengaturan Gateway, Pemeliharaan, TLS &amp; Blocklist</h2>
  <ul class="clean">
    <li><strong>Anti-Ban &amp; Jam Kirim Aman (WIB):</strong> Jeda min/maks global (ms), cooldown tiap N pesan, simulasi mengetik, Quiet Hours WIB, dan kuota harian default per sesi.</li>
    <li><strong>Auto Opt-Out, Resubscribe, Handoff &amp; AI Fallback:</strong> Kata kunci berhenti/aktifkan ulang, mode opt-out global lintas sesi, durasi default Human Handoff (60 menit), serta URL endpoint AI/LLM Webhook Fallback.</li>
    <li><strong>Kebijakan Pendaftaran Mandiri:</strong> Buka/tutup form <code>/register</code> secara dinamis beserta hak buat sesi &amp; kuota default pendaftar baru.</li>
    <li><strong>Retensi Log, Backup SQLite &amp; Watchdog:</strong> Retensi hari log, batas disk media, URL &amp; nomor WA alert admin, validasi ketat Magic Bytes upload, Auto-Backup SQLite (gzip + enkripsi AES-256 + retensi arsip + cron + restore aman via <code>PRAGMA integrity_check</code>), watchdog RAM Chromium, serta tombol Vacuum SQLite, Bersihkan Cache, Reset Circuit Webhook, dan Bersihkan Log Lama.</li>
    <li><strong>TLS Server Intranet LAN &amp; Global Blocklist:</strong> Host/IP LAN privat RFC1918 untuk pengecualian/uji sertifikat TLS (<em>Uji TLS</em>), serta pengelolaan Global Blocklist lintas semua akun WA.</li>
  </ul>
  ${figureBlock(shots, '42_sistem_settings_top', 42, 'Sistem & Pengguna — Pengaturan Anti-Ban, Jam Aman WIB, Opt-Out & Retensi', 'Pengaturan global kecepatan antrean, Quiet Hours WIB, kebijakan opt-out/handoff, serta kebijakan registrasi mandiri.')}
</section>

<section class="page">
  ${figureBlock(shots, '43_sistem_settings_bottom', 43, 'Sistem & Pengguna — Backup SQLite, TLS Intranet LAN & Global Blocklist', 'Tombol pemeliharaan database/cache/circuit breaker, pengelolaan host TLS intranet privat RFC1918, dan daftar blokir global.')}
  <h2 class="sec-title">11.3 Sub-tab 3: Metrik Sistem, Berkas Log &amp; Audit Keamanan</h2>
  <p>Menyajikan pemantauan infrastruktur langsung: versi Node.js &amp; uptime, konsumsi Memori RSS/Heap, jumlah browser aktif &amp; ukuran SQLite, penggunaan disk Media &amp; Auth/Cache, status BullMQ/Redis, metrik Webhook &amp; Circuit Breaker, dan grafik lalu lintas 7 hari. Di panel kanan, <strong>Audit Log Keamanan</strong> merekam aktivitas kritikal lengkap dengan filter aksi, aktor, rentang tanggal, ekspor CSV, dan pengunduhan berkas log harian (<code>LOG_DIR</code>).</p>
</section>

<section class="page fig-only">
  ${figureBlock(shots, '44_sistem_metrics', 44, 'Sistem & Pengguna — Sub-tab Metrik Sistem, Berkas Log & Audit Keamanan', 'Menampilkan telemetri runtime Node.js v24.16.0, penggunaan disk, daftar berkas log, dan jejak audit aktivitas pengguna.')}
</section>

<!-- PAGE 51-52: BAB 12 LAMPIRAN TEKNIS -->
<section class="page">
  <div class="chap-kicker">BAB 12 — LAMPIRAN TEKNIS</div>
  <h1 class="chap-title">Referensi Endpoint API, Webhook, Observabilitas &amp; Konfigurasi</h1>
  <p class="chap-sub">Ringkasan teknis untuk administrator server, tim DevOps, dan pengembang sistem eksternal yang terintegrasi dengan <code>wa-multi-gateway</code>.</p>
  <h2 class="sec-title">12.1 Peta Kelompok Endpoint REST API (${apiStats.pathCount} Path OpenAPI 3.0.3)</h2>

  <table class="doc-table compact-table">
    <thead>
      <tr><th style="width:20%;">Kelompok Modul</th><th style="width:42%;">Endpoint Utama</th><th style="width:38%;">Keterangan Fungsional</th></tr>
    </thead>
    <tbody>
      <tr>
        <td><strong>Health, Docs &amp; Geo</strong></td>
        <td><code>GET /livez</code>, <code>/readyz</code>, <code>/metrics</code>, <code>/api/health</code>, <code>/api/docs/openapi.json</code>, <code>/api/docs/postman.json</code>, <code>/api/geo/search|reverse</code></td>
        <td>Probe kesiapan container Kubernetes/Docker, metrik Prometheus, spesifikasi OpenAPI 3.0.3, koleksi Postman v2.1, serta pencarian geocode &amp; cache ubin peta <code>/geo-tiles/:z/:x/:file</code>.</td>
      </tr>
      <tr>
        <td><strong>Auth, 2FA &amp; Scoped Keys</strong></td>
        <td><code>POST /api/auth/login|login-key|register</code>, <code>2fa/setup|enable|disable|verify-login</code>, <code>GET/DELETE /api/auth/sessions|api-keys</code></td>
        <td>Autentikasi cookie JWT HttpOnly + CSRF, MFA TOTP + recovery code, manajemen sesi per perangkat (JTI), dan Scoped API Keys <code>wa_ak_*</code>.</td>
      </tr>
      <tr>
        <td><strong>Sessions &amp; Groups</strong></td>
        <td><code>GET/POST /api/sessions</code>, <code>PATCH/DELETE /:sessionId</code>, <code>start|stop|qr|pairing-code|logout|device-info|status|wa-profile|access|groups/*</code> (<code>sync-history</code>: <strong>Deprecated 410 Gone</strong>)</td>
        <td>Siklus hidup sesi <code>wwebjs</code> / <code>cloud_api</code>, status story, profil WA, akses Pola A, dan manajemen penuh grup WA. Penarikan riwayat WA pribadi via <code>sync-history</code> dinonaktifkan demi privasi.</td>
      </tr>
      <tr>
        <td><strong>Contacts &amp; Segments</strong></td>
        <td><code>GET/POST /api/sessions/:id/contacts</code>, <code>import-dry-run|import|export|sync|duplicates|merge|block|blocked|tags/*</code></td>
        <td>Buku kontak terisolasi per sesi berindeks FTS5, tag berwarna, impor CSV/JSON/Excel, deteksi duplikat, blokir kontak, dan ekspor CSV UTF-8 BOM.</td>
      </tr>
      <tr>
        <td><strong>Messages, History Delete, Inbox &amp; Queues</strong></td>
        <td><code>POST /api/messages/send|send-bulk|retry/*|react|star|revoke|edit|forward|check-numbers|probe-media-url</code>, <code>GET /logs|/logs/grouped|/logs/peer-thread|/logs/export|/api-logs/*|/analytics/*</code>, <strong><code>DELETE /logs/:logId</code></strong>, <strong><code>POST /logs/delete-bulk|delete-peer|delete-filtered</code></strong>, <code>/conversations/*</code>, <code>/queues/:id/pause|resume|drain</code></td>
        <td>Pengiriman tunggal/massal, kontrol antrean per sesi, riwayat pesan keluar aplikasi/API (tanpa chat masuk pribadi) lengkap dengan 4 endpoint penghapusan riwayat &amp; proteksi kuota harian, Team Inbox (klaim, tiket, catatan, handoff, hapus massal), dan Log API.</td>
      </tr>
      <tr>
        <td><strong>Automation &amp; Campaigns</strong></td>
        <td><code>/api/templates/*</code>, <code>/api/message-tokens/*</code>, <code>/api/auto-replies/*</code>, <code>/api/flows/*</code>, <code>/api/smart-synonyms/*</code>, <code>/api/schedules/*</code>, <code>/api/campaigns/*</code></td>
        <td>Template Spintax + pratinjau, token variabel cepat, auto-reply 4 mode + simulator, chatbot flow 5 tipe langkah + simulator, kamus sinonim, jadwal tunggal, dan campaign berulang/Cron WIB.</td>
      </tr>
      <tr>
        <td><strong>Users &amp; System (Admin)</strong></td>
        <td><code>/api/users/*</code>, <code>/api/system/settings|metrics|blocklist|audit-logs|logs/files</code>, <code>backups/run|restore</code>, <code>database/vacuum</code>, <code>cache/prune</code>, <code>webhooks/reset-circuits</code></td>
        <td>CRUD user Pola A/B, unlock &amp; reset 2FA, pengaturan anti-ban &amp; registrasi, TLS intranet, global blocklist, backup/restore SQLite terenkripsi, dan audit log keamanan.</td>
      </tr>
    </tbody>
  </table>
</section>

<section class="page">
  <h2 class="sec-title">12.2 Keamanan Webhook Outbound, Event &amp; Konfigurasi <code>.env</code></h2>
  <p>Setiap pengiriman webhook outbound dari <code>WebhookService</code> menyertakan header standar berikut untuk verifikasi integritas dan perlindungan anti-replay:</p>
  <ul class="clean">
    <li><code>X-Webhook-Event</code> — Nama event (17 event: <code>message.received</code>, <code>message.sent</code>, <code>message.ack</code>, <code>message.failed</code>, <code>message.reaction</code>, <code>message.edited</code>, <code>message.revoked</code>, <code>poll.vote</code>, <code>call.incoming</code>, <code>contact.opted_out</code>, <code>session.status</code>, <code>session.qr</code>, <code>session.authenticated</code>, <code>session.ready</code>, <code>session.auth_failure</code>, <code>session.disconnected</code>, <code>webhook.test</code>).</li>
    <li><code>X-Webhook-Delivery-Id</code> &amp; <code>X-Session-Id</code> — UUID unik pengiriman (untuk idempotensi di sisi penerima) dan ID sesi sumber.</li>
    <li><code>X-Webhook-Timestamp</code> — Unix timestamp (detik) saat pengiriman dibuat.</li>
    <li><code>X-Webhook-Signature</code> — Format klasik <code>sha256=&lt;HMAC-SHA256(rawBody, secret)&gt;</code>.</li>
    <li><code>X-Webhook-Signature-V2</code> — Format anti-replay <code>t=&lt;timestamp&gt;,v1=&lt;HMAC-SHA256(timestamp + "." + rawBody, secret)&gt;</code>.</li>
  </ul>

  <table class="doc-table compact-table">
    <thead>
      <tr><th style="width:32%;">Variabel <code>.env</code> Penting</th><th style="width:20%;">Nilai Anjuran</th><th style="width:48%;">Fungsi Operasional</th></tr>
    </thead>
    <tbody>
      <tr><td><code>MASTER_API_KEY</code>, <code>AUTH_TOKEN_SECRET</code>, <code>DATA_ENCRYPTION_KEY</code></td><td>Rahasia acak unik (&ge;32 char)</td><td>Kunci akses master API, penandatangan JWT cookie, serta kunci enkripsi AES-256-GCM database (wajib berbeda dari JWT secret; rotasi aman via <code>scripts/rotate-encryption-key.js</code>).</td></tr>
      <tr><td><code>DISABLE_AUTO_HISTORY_SYNC</code></td><td><code>true</code> (Default Privasi)</td><td>Memastikan aplikasi tidak menarik riwayat chat WhatsApp pribadi secara otomatis dan hanya mencatat pesan keluar dari aplikasi &amp; API.</td></tr>
      <tr><td><code>REDIS_ENABLED</code>, <code>GATEWAY_ROLE</code>, <code>GATEWAY_CLUSTER</code></td><td><code>true</code>, <code>all|api|worker</code></td><td>Mengaktifkan persistensi antrean BullMQ serta pemisahan opsional proses API dan Chromium worker untuk skalabilitas horizontal.</td></tr>
      <tr><td><code>COOKIE_SECURE</code>, <code>STRICT_CSRF_TOKEN</code></td><td><code>true</code> (saat HTTPS)</td><td>Menandai cookie sesi dengan flag <code>Secure</code> di balik reverse proxy TLS serta memperketat validasi token CSRF.</td></tr>
      <tr><td><code>SESSION_OUTBOUND_SEND_TIMEOUT_MS</code>, <code>MAX_BROWSER_RSS_MB</code></td><td><code>90000</code>, mis. <code>750</code></td><td>Batas waktu kirim outbound per pesan dan ambang watchdog restart Chromium otomatis guna mencegah kebocoran memori.</td></tr>
      <tr><td><code>ALLOW_INSECURE_TLS_HOSTS</code>, <code>ALLOW_INSECURE_INTERNAL_TLS</code></td><td>Host LAN RFC1918 saja</td><td>Pengecualian verifikasi TLS untuk server internal (tidak pernah berlaku pada domain publik) dan mendukung CA internal via <code>CUSTOM_CA_CERT_PATH</code>.</td></tr>
    </tbody>
  </table>

  <div class="callout">
    <strong>Checklist Deployment Produksi</strong>
    Sebelum beroperasi di server produksi, ubah seluruh rahasia default di <code>.env</code>, ganti kata sandi admin awal, aktifkan <code>COOKIE_SECURE=true</code> di balik HTTPS, aktifkan jadwal <em>Auto-Backup SQLite</em> terenkripsi AES-256-GCM, serta pantau endpoint <code>/api/readyz</code> dan <code>/metrics</code>.
  </div>
</section>

</body>
</html>`;
}

async function generatePdfFromHtml(htmlContent, outPdfPath) {
  const htmlPath = path.join(tmpDir, 'documentation.html');
  fs.writeFileSync(htmlPath, htmlContent, 'utf8');

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(`file://${htmlPath.replace(/\\/g, '/')}`, { waitUntil: 'load' });
    await sleep(300);
    fs.mkdirSync(path.dirname(outPdfPath), { recursive: true });
    await page.pdf({
      path: outPdfPath,
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="width:100%;font-family:\'Segoe UI\',sans-serif;font-size:7.5pt;color:#64748b;margin:0 13mm;padding-top:4px;border-top:1px solid #e2e8f0;display:flex;justify-content:space-between;">' +
        '<span>Dokumentasi Sistem Lengkap — wa-multi-gateway | http://localhost:3000</span>' +
        '<span>wa-multi-gateway v1.0.0 | OpenAPI 3.0.3 — Halaman <span class="pageNumber"></span> dari <span class="totalPages"></span></span>' +
        '</div>',
    });
  } finally {
    await browser.close();
  }
}

async function main() {
  console.log('[DocsGen] Menyiapkan server & database sandbox terisolasi...');
  loginLimiter.attempts.clear();

  // Mock driver & sender agar tidak membuka Chromium WA asli atau mengirim pesan keluar
  const origStart = SessionManager.startSession.bind(SessionManager);
  const origStop = SessionManager.stopSession.bind(SessionManager);
  const origLogout = SessionManager.logoutSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  const origGetBlocked = SessionManager.getBlockedContacts?.bind(SessionManager);
  const origSender = QueueService.sender;

  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected' });
    db.updateSessionStatus(sid, 'connected');
  };
  SessionManager.stopSession = async (sid) => {
    SessionManager._setState(sid, { status: 'stopped' });
    db.updateSessionStatus(sid, 'stopped');
  };
  SessionManager.logoutSession = async (sid) => {
    SessionManager._setState(sid, { status: 'logged_out' });
    db.updateSessionStatus(sid, 'logged_out');
  };
  SessionManager.deleteSession = async (sid) => db.deleteSessionById(sid);
  SessionManager.getBlockedContacts = async () => [
    { id: '6281999990001@c.us', number: '6281999990001', name: 'Nomor Uji Terblokir 1' },
    { id: '6281999990002@c.us', number: '6281999990002', name: 'Nomor Uji Terblokir 2' },
  ];
  QueueService.sender = async () => ({ waMessageId: `mock_wa_${Date.now()}` });

  let server;
  let io;

  try {
    seedGeoTilesForNeutralCoords();
    const created = createApp({ dbPath: sandboxDbPath });
    server = created.server;
    io = created.io;

    seedSandboxDatabase();
    SessionManager._setState('layanan-utama', { status: 'connected' });
    SessionManager._setState('notif-sistem', { status: 'connected' });
    SessionManager._setState('cloud-resmi', { status: 'connected' });
    SessionManager._setState('saluran-cadangan', { status: 'disconnected' });

    // Jalankan satu backup demo agar daftar arsip backup tampil pada panel Pengaturan
    try {
      await BackupService.runBackup({ trigger: 'manual', encrypt: true });
    } catch (err) {
      console.warn('[DocsGen] Backup demo dilewati:', err?.message || err);
    }
    await flushFileLogs().catch(() => {});

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`[DocsGen] Sandbox server aktif di ${baseUrl}`);

    console.log('[DocsGen] Mengambil tangkapan layar seluruh modul...');
    const shots = await captureAllScreenshots(baseUrl);

    const spec = buildOpenApiSpec('http://localhost:3000');
    const apiStats = {
      version: spec?.info?.version || '2.0.0',
      pathCount: Object.keys(spec?.paths || {}).length,
    };

    console.log('[DocsGen] Menyusun HTML & mencetak PDF...');
    const html = buildDocumentationHtml(shots, apiStats);
    await generatePdfFromHtml(html, OUTPUT_PDF_PATH);

    const stat = fs.statSync(OUTPUT_PDF_PATH);
    console.log(`[DocsGen] Selesai! PDF tertulis ke ${OUTPUT_PDF_PATH} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
  } finally {
    SchedulerService.stop();
    await QueueService.shutdown().catch(() => {});
    if (io) {
      try {
        io.close();
      } catch {}
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    SessionManager.startSession = origStart;
    SessionManager.stopSession = origStop;
    SessionManager.logoutSession = origLogout;
    SessionManager.deleteSession = origDelete;
    if (origGetBlocked) SessionManager.getBlockedContacts = origGetBlocked;
    QueueService.sender = origSender;
    await flushFileLogs().catch(() => {});
    db.closeDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error('[DocsGen] Gagal membuat dokumentasi PDF:', err);
  process.exit(1);
});
