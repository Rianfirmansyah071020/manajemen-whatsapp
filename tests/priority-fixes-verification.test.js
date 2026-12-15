const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'priority-verify-master-key';
process.env.AUTH_TOKEN_SECRET = 'priority-verify-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const AuthService = require('../src/services/AuthService');
const MessageComposer = require('../src/services/MessageComposerService');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const WebhookService = require('../src/services/WebhookService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('Priority 1-3: Auth lockout/unlock, JTI sessions, Scoped API Keys, Spintax safety, Idempotency, Clone & Observability', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-priority-verify-'));
  const dbPath = path.join(tmpDir, 'priority.db');
  db.initDb(dbPath);
  const { app, server } = await createApp({ skipRestore: true, dbPath });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const origSender = QueueService.sender;
  const origGetState = SessionManager.getState.bind(SessionManager);

  try {
    // Clear rate limiter for clean isolated test run
    loginLimiter.attempts?.clear();

    // 1. Admin login + JWT session tracking (jti + list + revoke + logout-all)
    const loginAdminRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginAdminRes.status, 200);
    const adminCookie1 = extractCookie(loginAdminRes.headers.get('set-cookie'));
    assert.ok(adminCookie1.includes('wa_gw_token='));

    const loginAdminRes2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'UnitTest-Device-2' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginAdminRes2.status, 200);
    const adminCookie2 = extractCookie(loginAdminRes2.headers.get('set-cookie'));

    const sessionsListRes = await fetch(`${baseUrl}/api/auth/sessions`, {
      headers: { Cookie: adminCookie2 },
    });
    assert.equal(sessionsListRes.status, 200);
    const sessionsData = await sessionsListRes.json();
    assert.ok(Array.isArray(sessionsData.data) && sessionsData.data.length >= 2);
    const currentDevice = sessionsData.data.find((s) => s.isCurrent === true);
    const otherDevice = sessionsData.data.find((s) => s.isCurrent === false);
    assert.ok(currentDevice && otherDevice);

    const revokeOneRes = await fetch(`${baseUrl}/api/auth/sessions/${encodeURIComponent(otherDevice.jti)}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie2 },
    });
    assert.equal(revokeOneRes.status, 200);

    // Revoked device cookie1 should now get 401
    const rejectedCookie1Res = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Cookie: adminCookie1 },
    });
    assert.equal(rejectedCookie1Res.status, 401);

    // Cookie2 still valid
    const validCookie2Res = await fetch(`${baseUrl}/api/sessions`, {
      headers: { Cookie: adminCookie2 },
    });
    assert.equal(validCookie2Res.status, 200);

    // 2. Async scrypt hashing + strong password validation check
    const hashedAsync = await AuthService.hashPasswordAsync('S3curePass!');
    assert.ok(hashedAsync.startsWith('scrypt$'));
    assert.equal(await AuthService.verifyPasswordAsync('S3curePass!', hashedAsync), true);
    assert.equal(await AuthService.verifyPasswordAsync('WrongPass!', hashedAsync), false);

    process.env.REQUIRE_STRONG_PASSWORD = 'true';
    assert.equal(AuthService.validatePasswordStrength('weak1').ok, false);
    assert.equal(AuthService.validatePasswordStrength('StrongPass1').ok, true);
    delete process.env.REQUIRE_STRONG_PASSWORD;

    // 3. Account creation, 5-failure lockout, and Admin unlock
    const createOpRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie2 },
      body: JSON.stringify({
        username: 'operator_lock',
        full_name: 'Operator Lockout',
        password: 'password123',
        role: 'user',
        can_create_sessions: true,
        max_sessions: 3,
      }),
    });
    assert.equal(createOpRes.status, 201);
    const opUser = (await createOpRes.json()).data;

    for (let i = 0; i < 5; i += 1) {
      loginLimiter.attempts?.clear();
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'operator_lock', password: 'wrongpass' }),
      });
    }
    loginLimiter.attempts?.clear();
    const lockedLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'operator_lock', password: 'password123' }),
    });
    assert.equal(lockedLoginRes.status, 429);
    const lockedBody = await lockedLoginRes.json();
    assert.ok(lockedBody.error.includes('dikunci'));

    const unlockRes = await fetch(`${baseUrl}/api/users/${opUser.id}/unlock`, {
      method: 'POST',
      headers: { Cookie: adminCookie2 },
    });
    assert.equal(unlockRes.status, 200);
    loginLimiter.attempts?.clear();

    const unlockedLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'operator_lock', password: 'password123' }),
    });
    assert.equal(unlockedLoginRes.status, 200);
    const opCookie = extractCookie(unlockedLoginRes.headers.get('set-cookie'));

    // 4. Create session + Scoped API Keys (scope enforcement + IP allowlist + revoke)
    const createSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        session_id: 'prio-sess-1',
        account_name: 'Priority Sesi',
        autoStart: false,
      }),
    });
    assert.equal(createSessRes.status, 201);

    const createKeyRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        name: 'Read Only Key',
        session_id: 'prio-sess-1',
        scopes: ['messages:read', 'sessions:read'],
      }),
    });
    assert.equal(createKeyRes.status, 201);
    const scopedKeyData = (await createKeyRes.json()).data;
    assert.ok(scopedKeyData.key && scopedKeyData.key.startsWith('wa_ak_'));

    // Read permitted
    const readWithScopedRes = await fetch(`${baseUrl}/api/messages/logs?session_id=prio-sess-1`, {
      headers: { 'X-API-Key': scopedKeyData.key },
    });
    assert.equal(readWithScopedRes.status, 200);

    // Send rejected (403 missing scope messages:send)
    const sendDeniedScopedRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': scopedKeyData.key },
      body: JSON.stringify({ session_id: 'prio-sess-1', to: '628123456789', message: 'Denied' }),
    });
    assert.equal(sendDeniedScopedRes.status, 403);

    // Revoke scoped key
    const delKeyRes = await fetch(`${baseUrl}/api/auth/api-keys/${scopedKeyData.id}`, {
      method: 'DELETE',
      headers: { Cookie: opCookie },
    });
    assert.equal(delKeyRes.status, 200);

    const revokedKeyUseRes = await fetch(`${baseUrl}/api/messages/logs?session_id=prio-sess-1`, {
      headers: { 'X-API-Key': scopedKeyData.key },
    });
    assert.equal(revokedKeyUseRes.status, 401);

    // 5. Spintax variable delimiter injection protection
    const composedSpintaxSafe = MessageComposer.composeMessage({
      body: 'Halo {{nama}}, kode Anda {OK|SIAP}.',
      variables: { nama: '{Jangan|Pilih} Budi' },
      variantMode: 'random',
    });
    assert.ok(composedSpintaxSafe.startsWith('Halo {Jangan|Pilih} Budi, kode Anda '));

    // 6. Template is_shared isolation
    const privTplRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        title: 'Template Pribadi Op',
        category: 'pribadi',
        body: 'Isi pribadi {{nama}}',
        is_shared: false,
      }),
    });
    assert.equal(privTplRes.status, 201);
    const privTpl = (await privTplRes.json()).data;

    // Create a second unrelated user
    const createOp2Res = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie2 },
      body: JSON.stringify({
        username: 'operator_other',
        full_name: 'Operator Other',
        password: 'password123',
        role: 'user',
      }),
    });
    assert.equal(createOp2Res.status, 201);
    const loginOp2Res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'operator_other', password: 'password123' }),
    });
    const op2Cookie = extractCookie(loginOp2Res.headers.get('set-cookie'));

    const listTplOp2 = await fetch(`${baseUrl}/api/templates`, { headers: { Cookie: op2Cookie } });
    const tplRowsOp2 = (await listTplOp2.json()).data || [];
    assert.equal(tplRowsOp2.some((t) => t.id === privTpl.id), false);

    // 7. Send Idempotency + Queue Cancel + Inbox Mark All Read
    SessionManager.getState = () => ({ status: 'connected' });
    QueueService.setSender(async () => {
      await new Promise((r) => setTimeout(r, 120));
      return { waMessageId: `wa-id-${Date.now()}` };
    });

    const idemPayload = {
      session_id: 'prio-sess-1',
      to: '628111222333',
      message: 'Idempotent check',
      idempotency_key: 'idem-key-001',
    };
    const send1 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify(idemPayload),
    });
    assert.equal(send1.status, 202);
    const s1Body = await send1.json();

    const send2 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify(idemPayload),
    });
    assert.equal(send2.status, 200);
    const s2Body = await send2.json();
    assert.equal(s2Body.deduplicated, true);
    assert.equal(s2Body.data.logId, s1Body.data.logId);

    // Pause queue so queued message stays cancellable, inspect jobs, then cancel it
    await fetch(`${baseUrl}/api/messages/queues/prio-sess-1/pause`, {
      method: 'POST',
      headers: { Cookie: opCookie },
    });
    const sendQ = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({ session_id: 'prio-sess-1', to: '628111222444', message: 'Cancelable' }),
    });
    const cancelLogId = (await sendQ.json()).data.logId;

    const jobsRes = await fetch(`${baseUrl}/api/messages/queues/prio-sess-1/jobs`, {
      headers: { Cookie: opCookie },
    });
    assert.equal(jobsRes.status, 200);
    const jobsBody = await jobsRes.json();
    assert.ok(jobsBody.data.some((j) => j.id === cancelLogId));

    const cancelRes = await fetch(`${baseUrl}/api/messages/logs/${cancelLogId}/cancel`, {
      method: 'POST',
      headers: { Cookie: opCookie },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(db.getMessageLogById(cancelLogId).status, 'failed');

    // Inbox mark all read (outbound thread only; inbound not stored)
    db.createMessageLog({
      session_id: 'prio-sess-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      message_type: 'text',
      target_number: '628999000111',
      content: 'Pesan keluar admin',
      status: 'sent',
    });
    const markAllRes = await fetch(`${baseUrl}/api/messages/inbox/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({ session_id: 'prio-sess-1', all: true }),
    });
    assert.equal(markAllRes.status, 200);

    // 8. Campaign Clone
    const campCreateRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        session_id: 'prio-sess-1',
        title: 'Campaign Asli',
        scheduled_at: new Date(Date.now() + 3600_000).toISOString(),
        recurrence: 'once',
        target_mode: 'csv',
        static_targets: [{ to: '6281234500001', nama: 'Test' }],
        message_body: 'Pesan {{nama}}',
      }),
    });
    assert.equal(campCreateRes.status, 201);
    const createdCamp = (await campCreateRes.json()).data;
    const cloneRes = await fetch(`${baseUrl}/api/campaigns/${createdCamp.id}/clone`, {
      method: 'POST',
      headers: { Cookie: opCookie },
    });
    assert.equal(cloneRes.status, 201);
    const clonedCamp = (await cloneRes.json()).data;
    assert.notEqual(clonedCamp.id, createdCamp.id);
    assert.equal(clonedCamp.status, 'pending');

    // 9. Observability: /livez, /readyz, /metrics, /api/docs/openapi.json, /api/system/audit-logs/export
    const liveRes = await fetch(`${baseUrl}/livez`);
    assert.equal(liveRes.status, 200);
    const readyRes = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyRes.status, 200);

    // Metrics requires auth when METRICS_PUBLIC !== 'true'
    const unauthMetrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(unauthMetrics.status, 401);
    const authMetrics = await fetch(`${baseUrl}/metrics`, {
      headers: { 'X-API-Key': 'priority-verify-master-key' },
    });
    assert.equal(authMetrics.status, 200);
    const metricsText = await authMetrics.text();
    assert.ok(metricsText.includes('wa_gateway_'));

    const auditCsvRes = await fetch(`${baseUrl}/api/system/audit-logs/export?actor=admin`, {
      headers: { Cookie: adminCookie2 },
    });
    assert.equal(auditCsvRes.status, 200);
    const auditCsvBuf = Buffer.from(await auditCsvRes.arrayBuffer());
    assert.ok(auditCsvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'Audit CSV must start with UTF-8 BOM');

    // 10. WebhookService HMAC webhook_secret + webhook_events filtering + SSRF metadata & DNS fail-closed
    assert.equal(WebhookService._isEventSubscribed({ webhook_events: ['message.ack'] }, 'message.ack'), true);
    assert.equal(WebhookService._isEventSubscribed({ webhook_events: ['message.ack'] }, 'session.qr'), false);
    const ssrfMetaBlocked = await WebhookService.validateResolvedUrl('http://169.254.169.254/latest/meta-data');
    assert.equal(ssrfMetaBlocked.ok, false);
    const ssrfLoopbackBlocked = await WebhookService.validateResolvedUrl('http://127.0.0.1:9999/hook', { blockPrivate: true });
    assert.equal(ssrfLoopbackBlocked.ok, false);
    const dnsFailClosed = await WebhookService.validateResolvedUrl('https://nonexistent.invalid/hook', {
      lookupFn: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    assert.equal(dnsFailClosed.ok, false);

    let capturedSig = '';
    let capturedRawBody = '';
    const whServer = http.createServer((req, res) => {
      capturedSig = req.headers['x-webhook-signature'] || '';
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        capturedRawBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => whServer.listen(0, '127.0.0.1', r));
    const whPort = whServer.address().port;
    const origBlockPriv = process.env.BLOCK_PRIVATE_WEBHOOKS;
    delete process.env.BLOCK_PRIVATE_WEBHOOKS;
    try {
      const bodyPayload = { ack: 3 };
      const testSendRes = await WebhookService.dispatch(
        {
          session_id: 'prio-sess-1',
          webhook_url: `http://127.0.0.1:${whPort}/cb`,
          webhook_secret: 'custom-wh-secret-xyz',
          api_key: 'unused-fallback',
        },
        'message.ack',
        bodyPayload,
        { retries: 0, blockPrivate: false }
      );
      assert.equal(testSendRes.delivered, true);
      const expectedDigest = crypto
        .createHmac('sha256', 'custom-wh-secret-xyz')
        .update(capturedRawBody)
        .digest('hex');
      assert.equal(capturedSig, `sha256=${expectedDigest}`);
    } finally {
      if (origBlockPriv !== undefined) process.env.BLOCK_PRIVATE_WEBHOOKS = origBlockPriv;
      await new Promise((r) => whServer.close(r));
    }

    // 11. QueueService Quiet Hours auto-defer (00:00-23:59 window defers instead of permanent failure)
    db.setGatewaySettings({
      quiet_hours_enabled: 'true',
      quiet_hours_start: '00:00',
      quiet_hours_end: '23:59',
    });
    const deferLog = db.createMessageLog({
      session_id: 'prio-sess-1',
      direction: 'outbound',
      message_type: 'text',
      target_number: '628111999888',
      content: 'Quiet hours defer test',
      status: 'queued',
    });
    const deferExec = await QueueService._executeJob(
      'prio-sess-1',
      { logId: deferLog.id, to: '628111999888', message: 'Quiet hours defer test', respectQuietHours: true },
      'job-quiet-defer',
      {}
    );
    assert.equal(deferExec.deferredUntilQuietEnd, true);
    assert.equal(db.getMessageLogById(deferLog.id).status, 'queued');
    db.setGatewaySettings({ quiet_hours_enabled: 'false' });

    // 12. Auto-Reply local:// base64 upload resolution
    const arUploadRes = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        session_id: 'prio-sess-1',
        match_type: 'contains',
        keyword: 'brosur',
        reply_text: 'Berikut brosur kami',
        mediaBase64: Buffer.from('%PDF-1.4 dummy-content').toString('base64'),
        mimetype: 'application/pdf',
        filename: 'brosur.pdf',
      }),
    });
    assert.equal(arUploadRes.status, 201);
    const createdAr = (await arUploadRes.json()).data;
    assert.ok(String(createdAr.media_url || '').startsWith('local://'), 'Auto-reply upload should store local:// ref');
    await fetch(`${baseUrl}/api/auto-replies/${createdAr.id}`, {
      method: 'DELETE',
      headers: { Cookie: opCookie },
    });

    // 13. OpenAPI 3.0.3 parity check
    const openApiRes = await fetch(`${baseUrl}/api/docs/openapi.json`);
    assert.equal(openApiRes.status, 200);
    const openApiSpec = await openApiRes.json();
    assert.equal(openApiSpec.openapi, '3.0.3');
    assert.ok(openApiSpec.components?.securitySchemes?.CookieAuth?.name === 'wa_gw_token');
    [
      '/livez',
      '/readyz',
      '/metrics',
      '/api/auth/sessions',
      '/api/auth/logout-all',
      '/api/auth/api-keys',
      '/api/users/{userId}/unlock',
      '/api/sessions/{sessionId}/pairing-code',
      '/api/sessions/{sessionId}/sync-history',
      '/api/sessions/{sessionId}/device-info',
      '/api/messages/queues/{sessionId}/jobs',
      '/api/messages/logs/{logId}/cancel',
      '/api/campaigns/{id}/clone',
      '/api/system/audit-logs/export',
    ].forEach((apiPath) => {
      assert.ok(openApiSpec.paths?.[apiPath], `OpenAPI spec missing path: ${apiPath}`);
    });

    // 14. Frontend Priority Elements Presence Check
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    [
      'qrPairingPanel',
      'singleLocationBox',
      'singlePollBox',
      'singleContactBox',
      'profileTabsTray',
      'queueJobsModal',
      'apiExplorerList',
      'btnExportAuditCsv',
      'btnToggleUnreadFilter',
      'btnMarkAllInboxRead',
      'btnDownloadBulkCsvSample',
      'btnDownloadContactCsvSample',
      'templateSessionSelect',
      'arMediaFileInput',
      'schedTemplateSelect',
    ].forEach((domId) => {
      assert.ok(html.includes(`id="${domId}"`), `Missing upgraded DOM id: ${domId}`);
    });
  } finally {
    QueueService.setSender(origSender);
    SessionManager.getState = origGetState;
    QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
