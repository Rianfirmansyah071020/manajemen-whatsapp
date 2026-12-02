const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'phase4-master-key';
process.env.AUTH_TOKEN_SECRET = 'phase4-jwt-secret';
process.env.DATA_ENCRYPTION_KEY = 'phase4-aes-key-material-for-tests';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const cryptoStore = require('../src/utils/cryptoStore');
const mediaStore = require('../src/utils/mediaStore');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const WebhookService = require('../src/services/WebhookService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Phase 4: AES-256-GCM plaintext migration, api_key_hash lookup & FTS5 trigram rebuild', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p4-mig-'));
  const dbPath = path.join(tmpDir, 'legacy4.db');

  const raw = new Database(dbPath);
  raw.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      account_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      phone_number TEXT,
      status TEXT NOT NULL DEFAULT 'disconnected',
      api_key TEXT NOT NULL UNIQUE,
      webhook_url TEXT,
      webhook_secret TEXT,
      messages_sent INTEGER NOT NULL DEFAULT 0,
      last_active TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE message_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'outbound',
      target_number TEXT NOT NULL,
      peer_key TEXT,
      message_type TEXT NOT NULL DEFAULT 'text',
      content TEXT,
      status TEXT NOT NULL DEFAULT 'sent',
      job_id TEXT,
      wa_message_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO sessions (session_id, account_name, api_key, webhook_secret)
      VALUES ('s-enc-1', 'Encrypted Sess', 'plain_api_key_999', 'plain_wh_secret_abc');
    INSERT INTO message_logs (session_id, direction, target_number, content)
      VALUES ('s-enc-1', 'outbound', '6281239876543', 'Hasil laboratorium pasien poli gigi siap');
  `);
  raw.close();

  try {
    db.initDb(dbPath);
    const rawStored = db.getDb().prepare('SELECT api_key, api_key_hash, webhook_secret FROM sessions WHERE session_id = ?').get('s-enc-1');
    assert.ok(cryptoStore.isEncryptedSecret(rawStored.api_key));
    assert.ok(cryptoStore.isEncryptedSecret(rawStored.webhook_secret));
    assert.equal(rawStored.api_key_hash, cryptoStore.hmacSha256Hex('plain_api_key_999'));

    const hydrated = db.getSessionById('s-enc-1');
    assert.equal(hydrated.api_key, 'plain_api_key_999');
    assert.equal(hydrated.webhook_secret, 'plain_wh_secret_abc');

    const byKey = db.getSessionByApiKey('plain_api_key_999');
    assert.equal(byKey?.session_id, 's-enc-1');

    // FTS5 trigram matches substring of rebuilt row & fallback LIKE works for <3 chars
    const ftsLogs = db.queryMessageLogs({ session_id: 's-enc-1', q: 'laboratorium gigi' });
    assert.equal(ftsLogs.total, 1);
    const ftsPhoneSub = db.queryMessageLogs({ session_id: 's-enc-1', q: '9876' });
    assert.equal(ftsPhoneSub.total, 1);
    const shortLike = db.queryMessageLogs({ session_id: 's-enc-1', q: '62' });
    assert.equal(shortLike.total, 1);
  } finally {
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4: 2FA TOTP full flow, FTS5 contacts, Strict Media Magic, Disk Metrics/Cap & Admin Alert Webhook', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phase4-'));
  const dbPath = path.join(tmpDir, 'phase4.db');
  const prevMediaDir = process.env.MEDIA_STORAGE_PATH;
  const mediaDir = path.join(tmpDir, 'media');
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (sid) => db.deleteSession(sid);

  let server;
  let io;
  let alertServer;
  const receivedAlerts = [];

  try {
    await new Promise((resolve) => {
      alertServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          try {
            receivedAlerts.push({
              headers: req.headers,
              body: JSON.parse(body || '{}'),
            });
          } catch {}
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        });
      });
      alertServer.listen(0, '127.0.0.1', resolve);
    });
    const alertPort = alertServer.address().port;

    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // Login Admin initially without 2FA
    const login1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(login1.status, 200);
    const adminCookie = extractCookie(login1.headers.get('set-cookie'));
    const adminHeaders = { Cookie: adminCookie, 'Content-Type': 'application/json' };

    // 1. Enable 2FA TOTP
    const setupRes = await (await fetch(`${baseUrl}/api/auth/2fa/setup`, { method: 'POST', headers: adminHeaders })).json();
    assert.ok(setupRes.data.secret);
    assert.ok(setupRes.data.setupToken);
    assert.ok(setupRes.data.qrDataUrl.startsWith('data:image/png;base64,'));

    const validCode = cryptoStore.generateTotpCode(setupRes.data.secret, Math.floor(Date.now() / 1000 / 30));
    const enableRes = await (
      await fetch(`${baseUrl}/api/auth/2fa/enable`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ setupToken: setupRes.data.setupToken, code: validCode }),
      })
    ).json();
    assert.equal(enableRes.data.user.totp_enabled, true);
    assert.equal(enableRes.data.user.totp_secret_enc, undefined);
    assert.equal(enableRes.data.recoveryCodes.length, 6);

    // 2. Login now requires 2FA step and rejects using tempToken on protected endpoints
    const login2Res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(login2Res.headers.get('set-cookie'), null);
    const login2Json = await login2Res.json();
    assert.equal(login2Json.requires2fa, true);
    const tempToken = login2Json.data.tempToken;

    const hijackAttempt = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Authorization: `Bearer ${tempToken}` },
    });
    assert.equal(hijackAttempt.status, 401);

    // Verify 2FA with TOTP
    const verifyRes = await fetch(`${baseUrl}/api/auth/2fa/verify-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tempToken, code: validCode }),
    });
    assert.equal(verifyRes.status, 200);
    assert.ok(extractCookie(verifyRes.headers.get('set-cookie')));

    // Recovery code login works once and rejects reuse
    const recCode = enableRes.data.recoveryCodes[0];
    const loginRecOk = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345', recoveryCode: recCode }),
    });
    assert.equal(loginRecOk.status, 200);
    const loginRecReuse = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345', recoveryCode: recCode }),
    });
    assert.equal(loginRecReuse.status, 401);

    // Disable 2FA
    const disRes = await fetch(`${baseUrl}/api/auth/2fa/disable`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ password: 'admin12345', code: validCode }),
    });
    assert.equal(disRes.status, 200);
    assert.equal(db.getUserByUsername('admin').totp_enabled, false);

    // 3. FTS5 Contact search
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ session_id: 's-p4', account_name: 'Unit IT' }),
    });
    SessionManager.states.set('s-p4', { status: 'connected', phoneNumber: '6281110001' });
    SessionManager.clients.set('s-p4', { info: { wid: { _serialized: '6281110001@c.us' } } });

    db.upsertSessionContact({
      session_id: 's-p4',
      phone_number: '628112233445',
      name: 'Dr. Rahmawati',
      notes: 'Jadwal Poli Jantung',
      custom_fields: { gedung: 'PaviliunB' },
    });
    const ftsContactRes = await (
      await fetch(`${baseUrl}/api/sessions/s-p4/contacts?q=Paviliun`, { headers: adminHeaders })
    ).json();
    assert.equal(ftsContactRes.data.length, 1);
    assert.equal(ftsContactRes.data[0].name, 'Dr. Rahmawati');

    // 4. STRICT_MEDIA_MAGIC rejects spoofed PNG when enabled
    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        strict_media_magic: true,
        max_media_disk_mb: 1,
      }),
    });
    const fakePngSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-p4',
        to: '628112233445',
        mediaBase64: Buffer.from('NOT_A_REAL_PNG_FILE').toString('base64'),
        mimetype: 'image/png',
        filename: 'spoof.png',
      }),
    });
    assert.equal(fakePngSend.status, 400);

    const realPngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const validPngSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-p4',
        to: '628112233445',
        mediaBase64: realPngHeader.toString('base64'),
        mimetype: 'image/png',
        filename: 'valid.png',
      }),
    });
    assert.equal(validPngSend.status, 202);

    // 5. Disk metrics & Disk cap pruning & Admin Alert Webhook
    const outDir = path.join(mediaDir, 'outbound');
    fs.mkdirSync(outDir, { recursive: true });
    const bigOldFile = path.join(outDir, 'old-bloat.bin');
    fs.writeFileSync(bigOldFile, Buffer.alloc(1.5 * 1024 * 1024, 65));
    const oldTime = new Date(Date.now() - 3600_000);
    fs.utimesSync(bigOldFile, oldTime, oldTime);

    const metricsRes = await (await fetch(`${baseUrl}/api/system/metrics`, { headers: adminHeaders })).json();
    assert.ok(metricsRes.data.disk.mediaBytes >= 1.5 * 1024 * 1024);

    const quotaPruned = mediaStore.enforceMediaDiskLimit(1, db.getProtectedLocalMediaRefs());
    assert.equal(quotaPruned.removed, 1);
    assert.equal(fs.existsSync(bigOldFile), false);

    // Admin Alert Webhook dispatch (loopback allowed unless ALLOW/BLOCK restricts; note BLOCK_PRIVATE_WEBHOOKS default is false)
    const alertRes = await WebhookService.dispatchAdminAlert(
      'admin.session_auth_failure',
      { severity: 'critical', session_id: 's-p4', reason: 'test_alert' },
      { overrideUrl: `http://127.0.0.1:${alertPort}/alert`, force: true }
    );
    assert.equal(alertRes.delivered, true);
    assert.equal(receivedAlerts.length, 1);
    assert.equal(receivedAlerts[0].body.event, 'admin.session_auth_failure');
    assert.ok(receivedAlerts[0].headers['x-webhook-signature']);
  } finally {
    if (prevMediaDir === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaDir;
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    if (typeof SessionManager.stopIdleSweeper === 'function') SessionManager.stopIdleSweeper();
    await QueueService.shutdown();
    io?.close?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (alertServer) await new Promise((resolve) => alertServer.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
