const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'master-secret-key-for-api-logs-test';
process.env.AUTH_TOKEN_SECRET = 'jwt-secret-for-api-logs-test';
process.env.DATA_ENCRYPTION_KEY = 'data-enc-secret-for-api-logs-test';
process.env.INITIAL_ADMIN_USERNAME = 'superadmin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPassword123!';

const db = require('../src/config/db');
const AuthService = require('../src/services/AuthService');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');

function extractCookieValue(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

async function waitUntil(fn, timeoutMs = 1500, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return fn();
}

test('API Send Logs: tracking wa_sk_, wa_ak_, MASTER_API_KEY, rejections, RBAC, filters, CSV export & OpenAPI', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-api-send-logs-'));
  const dbPath = path.join(tmpDir, 'api-logs.db');
  loginLimiter.attempts.clear();

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);
  const originalReact = SessionManager.reactToMessage.bind(SessionManager);
  const originalEdit = SessionManager.editMessage.bind(SessionManager);
  const originalRevoke = SessionManager.revokeMessage.bind(SessionManager);
  const originalForward = SessionManager.forwardMessage.bind(SessionManager);

  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111000111' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  SessionManager.reactToMessage = async (_sid, waMessageId, emoji) => ({ waMessageId, emoji });
  SessionManager.editMessage = async (_sid, waMessageId, content) => ({ waMessageId, content });
  SessionManager.revokeMessage = async (_sid, waMessageId) => ({ waMessageId, revoked: true });
  SessionManager.forwardMessage = async (_sid, waMessageId, target) => ({ waMessageId, forwardedTo: target });

  QueueService.setSender(async (sid, payload) => ({
    waMessageId: `wa_msg_${sid}_${payload.logId}`,
    to: `${payload.to}@c.us`,
  }));

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Admin login & verify migration 007 + create 2 sessions (sess-a with quota=5, sess-b) + operator op_a
    const migVersions = db.listSchemaMigrations().map((m) => m.version);
    assert.ok(migVersions.includes('007'), 'Migration 007 for api_send_logs must be applied');
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'superadmin', password: 'AdminPassword123!' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookieValue(adminLogin.headers.get('set-cookie'));

    const resSessA = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'sess-a', account_name: 'Unit A', daily_limit: 5 }),
    });
    assert.equal(resSessA.status, 201);
    const sessAApiKey = (await resSessA.json()).data.api_key;
    assert.ok(sessAApiKey.startsWith('wa_sk_'));

    const resSessB = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'sess-b', account_name: 'Unit B' }),
    });
    assert.equal(resSessB.status, 201);
    const sessBApiKey = (await resSessB.json()).data.api_key;

    await SessionManager.startSession('sess-a');
    await SessionManager.startSession('sess-b');

    const createOp = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_a',
        full_name: 'Operator A',
        password: 'OpPassword123!',
        role: 'user',
        can_create_sessions: false,
      }),
    });
    assert.equal(createOp.status, 201);
    const opAId = (await createOp.json()).data.id;

    const assignRes = await fetch(`${baseUrl}/api/users/${opAId}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ assignments: [{ session_id: 'sess-a', permission: 'operator' }] }),
    });
    assert.equal(assignRes.status, 200);

    const opLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_a', password: 'OpPassword123!' }),
    });
    assert.equal(opLogin.status, 200);
    const opACookie = extractCookieValue(opLogin.headers.get('set-cookie'));

    // Create Scoped API Key (wa_ak_)
    const scopedRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: 'SIMRS Integrasi',
        session_id: 'sess-a',
        scopes: ['messages:send', 'messages:read'],
      }),
    });
    assert.equal(scopedRes.status, 201);
    const scopedKey = (await scopedRes.json()).data.key;
    assert.ok(scopedKey.startsWith('wa_ak_'));

    // 2. Send single message via X-API-Key (wa_sk_)
    const send1 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': sessAApiKey,
        'User-Agent': 'SIMRS-Tester/1.0',
      },
      body: JSON.stringify({
        to: '628123450001',
        message: 'Pesan antrean poli 1',
        idempotency_key: 'idem-api-log-1',
        delayMs: 0,
      }),
    });
    assert.equal(send1.status, 202);
    const send1Json = await send1.json();
    const send1LogId = send1Json.data.logId;

    // Duplicate retry with same Idempotency-Key -> HTTP 200 deduplicated
    const sendDup = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${sessAApiKey}`,
      },
      body: JSON.stringify({
        to: '628123450001',
        message: 'Pesan antrean poli 1',
        idempotency_key: 'idem-api-log-1',
        delayMs: 0,
      }),
    });
    assert.equal(sendDup.status, 200);

    // Send using Scoped Key (wa_ak_) and Master Key
    const sendScoped = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': scopedKey },
      body: JSON.stringify({ session_id: 'sess-a', to: '628123450002', message: 'Dari scoped key', delayMs: 0 }),
    });
    assert.equal(sendScoped.status, 202);

    const sendMaster = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': process.env.MASTER_API_KEY },
      body: JSON.stringify({ session_id: 'sess-b', to: '628123450003', message: 'Dari master key', delayMs: 0 }),
    });
    assert.equal(sendMaster.status, 202);

    // Send bulk (2 recipients) on sess-a -> consumes 2 more quota (total 4 of 5 on sess-a)
    const sendBulk = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': sessAApiKey },
      body: JSON.stringify({
        recipients: ['628123450004', '628123450005'],
        message: 'Broadcast API',
        delayMs: 0,
      }),
    });
    assert.equal(sendBulk.status, 202);
    const bulkJson = await sendBulk.json();
    assert.equal(bulkJson.data.queuedCount, 2);

    // 3. Rejections: invalid wa_sk_ (401), missing 'to' (400), opt-out (409), rate/quota (429)
    const fakeInvalidKey = 'wa_sk_invalidkey1234567890abcdef1234567890abcd';
    const fail401 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': fakeInvalidKey },
      body: JSON.stringify({ session_id: 'sess-a', to: '628123450009', message: 'Unauthorized probe' }),
    });
    assert.equal(fail401.status, 401);

    const fail400 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': sessAApiKey },
      body: JSON.stringify({ message: 'Tanpa nomor tujuan' }),
    });
    assert.equal(fail400.status, 400);

    // Opt-out block test (409)
    db.upsertSessionContact({ session_id: 'sess-a', phone_number: '628123450099', name: 'Opt Out', is_opted_out: true });
    const fail409 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': sessAApiKey },
      body: JSON.stringify({ to: '628123450099', message: 'Ke kontak opt-out' }),
    });
    assert.equal(fail409.status, 409);

    // Read-only scoped key rejected 403
    const roRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Read Only Key', session_id: 'sess-a', scopes: ['messages:read'] }),
    });
    assert.equal(roRes.status, 201);
    const roKey = (await roRes.json()).data.key;
    const fail403 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': roKey },
      body: JSON.stringify({ to: '628123450001', message: 'Scope ditolak' }),
    });
    assert.equal(fail403.status, 403);

    // 4. Operator dashboard user send (cookie auth) -> must NOT enter api_send_logs
    const opDashSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opACookie },
      body: JSON.stringify({ session_id: 'sess-a', to: '628123450006', message: 'Dari operator UI', delayMs: 0 }),
    });
    assert.equal(opDashSend.status, 202);

    // 5. Message mutation endpoints via API key (react / edit / revoke / forward)
    const reactRes = await fetch(`${baseUrl}/api/messages/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': sessAApiKey },
      body: JSON.stringify({ waMessageId: 'wa_msg_test_1', emoji: '✅' }),
    });
    assert.equal(reactRes.status, 200);

    // Wait for queue worker & finish hooks
    await waitUntil(async () => {
      const m = db.getMessageLogById(send1LogId);
      const apiRows = db.queryApiSendLogs({ limit: 50 }).rows;
      return m && m.status === 'sent' && apiRows.length >= 10;
    });

    // 6. Verify Admin GET /api/messages/api-logs & no raw keys leaked
    const adminApiLogsRes = await fetch(`${baseUrl}/api/messages/api-logs?limit=50`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminApiLogsRes.status, 200);
    const adminApiLogs = await adminApiLogsRes.json();
    assert.ok(adminApiLogs.data.length >= 10);
    assert.ok(adminApiLogs.summary.totalRequests >= 10);
    assert.ok(adminApiLogs.summary.deduplicatedCount >= 1);
    assert.ok(adminApiLogs.summary.rejectedCount >= 4);
    assert.ok(adminApiLogs.summary.waDeliveredCount >= 3);

    const rawDump = JSON.stringify(adminApiLogs);
    assert.equal(rawDump.includes(sessAApiKey), false, 'Raw wa_sk_ key must never appear in api_send_logs');
    assert.equal(rawDump.includes(scopedKey), false, 'Raw wa_ak_ key must never appear in api_send_logs');
    assert.equal(rawDump.includes(process.env.MASTER_API_KEY), false, 'Raw MASTER_API_KEY must never appear');
    assert.equal(rawDump.includes(fakeInvalidKey), false, 'Raw invalid API key must never appear');
    assert.equal(rawDump.includes('Dari operator UI'), false, 'Cookie dashboard send must not enter api_send_logs');

    const firstApiRow = adminApiLogs.data.find((r) => r.log_id === send1LogId && r.outcome === 'accepted');
    assert.ok(firstApiRow);
    assert.equal(firstApiRow.key_type, 'session_key');
    assert.equal(firstApiRow.key_prefix, AuthService.maskApiKey(sessAApiKey));
    assert.equal(firstApiRow.auth_channel, 'x_api_key');
    assert.equal(firstApiRow.http_status, 202);
    assert.equal(firstApiRow.outcome, 'accepted');
    assert.equal(firstApiRow.wa_status, 'sent');
    assert.equal(firstApiRow.user_agent, 'SIMRS-Tester/1.0');

    const dupRow = adminApiLogs.data.find((r) => r.log_id === send1LogId && r.outcome === 'deduplicated');
    assert.ok(dupRow);
    assert.equal(dupRow.http_status, 200);
    assert.equal(dupRow.auth_channel, 'bearer');

    const reactRow = adminApiLogs.data.find((r) => r.endpoint === 'POST /api/messages/react');
    assert.ok(reactRow);
    assert.equal(reactRow.http_status, 200);
    assert.equal(reactRow.message_type, 'react');

    const scopedRow = adminApiLogs.data.find((r) => r.key_type === 'scoped_key' && r.outcome === 'accepted');
    assert.ok(scopedRow);
    assert.equal(scopedRow.api_key_name, 'SIMRS Integrasi');
    assert.equal(scopedRow.key_prefix, AuthService.maskApiKey(scopedKey));

    const masterRow = adminApiLogs.data.find((r) => r.key_type === 'master_key');
    assert.ok(masterRow);
    assert.equal(masterRow.key_prefix, 'master••••');
    assert.equal(masterRow.session_id, 'sess-b');

    const invalidKeyRow = adminApiLogs.data.find((r) => r.key_type === 'invalid_key');
    assert.ok(invalidKeyRow);
    assert.equal(invalidKeyRow.http_status, 401);
    assert.equal(invalidKeyRow.outcome, 'rejected');
    assert.equal(invalidKeyRow.key_prefix, AuthService.maskApiKey(fakeInvalidKey));

    const bulkRow = adminApiLogs.data.find((r) => r.endpoint === 'POST /api/messages/send-bulk');
    assert.ok(bulkRow);
    assert.equal(bulkRow.recipient_count, 2);
    assert.equal(bulkRow.log_ids.length, 2);
    assert.ok(bulkRow.bulk_status_counts);

    // 7. Verify Detail endpoint with bulk linked_messages
    const detailRes = await fetch(`${baseUrl}/api/messages/api-logs/${bulkRow.id}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(detailRes.status, 200);
    const detailJson = await detailRes.json();
    assert.equal(detailJson.data.linked_messages.length, 2);

    // 8. Verify message_logs source_channel & api_key_prefix + ?source=api filter
    const apiFilteredMsgs = await (
      await fetch(`${baseUrl}/api/messages/logs?source=api&session_id=sess-a`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.ok(apiFilteredMsgs.data.length >= 4);
    assert.ok(apiFilteredMsgs.data.every((m) => m.source_channel === 'api'));
    assert.ok(apiFilteredMsgs.data.some((m) => m.api_key_prefix === AuthService.maskApiKey(sessAApiKey)));
    assert.equal(apiFilteredMsgs.data.some((m) => m.content === 'Dari operator UI'), false);

    const dashFilteredMsgs = await (
      await fetch(`${baseUrl}/api/messages/logs?source=dashboard&session_id=sess-a`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.equal(dashFilteredMsgs.data.length, 1);
    assert.equal(dashFilteredMsgs.data[0].content, 'Dari operator UI');
    assert.equal(dashFilteredMsgs.data[0].source_channel, 'dashboard');
    assert.equal(dashFilteredMsgs.data[0].api_key_prefix, null);

    // Searching q=wa_sk_ in message_logs finds API messages
    const searchByPrefix = await (
      await fetch(`${baseUrl}/api/messages/logs?q=wa_sk_&session_id=sess-a`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.ok(searchByPrefix.data.length >= 3);

    // 9. Verify RBAC isolation on api-logs (op_a sees only sess-a, not sess-b or invalid_key; sessB key sees only sess-b)
    const opApiLogs = await (
      await fetch(`${baseUrl}/api/messages/api-logs`, { headers: { Cookie: opACookie } })
    ).json();
    assert.ok(opApiLogs.data.length > 0);
    assert.ok(opApiLogs.data.every((r) => r.session_id === 'sess-a'));
    assert.equal(opApiLogs.data.some((r) => r.id === masterRow.id), false);

    const opMasterDetailRes = await fetch(`${baseUrl}/api/messages/api-logs/${masterRow.id}`, {
      headers: { Cookie: opACookie },
    });
    assert.equal(opMasterDetailRes.status, 403);

    const sessBKeyLogs = await (
      await fetch(`${baseUrl}/api/messages/api-logs`, { headers: { 'X-API-Key': sessBApiKey } })
    ).json();
    assert.ok(sessBKeyLogs.data.length >= 1);
    assert.ok(sessBKeyLogs.data.every((r) => r.session_id === 'sess-b'));

    // 10. CSV Export check
    const csvRes = await fetch(`${baseUrl}/api/messages/api-logs/export`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('endpoint'));
    assert.ok(csvText.includes('key_prefix'));
    assert.ok(csvText.includes(AuthService.maskApiKey(sessAApiKey)));
    assert.equal(csvText.includes(sessAApiKey), false);

    // 11. OpenAPI parity & UI HTML checks
    const spec = await (await fetch(`${baseUrl}/api/docs/openapi.json`)).json();
    assert.ok(spec.paths['/api/messages/api-logs']);
    assert.ok(spec.paths['/api/messages/api-logs/{logId}']);
    assert.ok(spec.paths['/api/messages/api-logs/export']);

    const htmlRes = await fetch(`${baseUrl}/`);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="tabRiwayatApiLogs"'));
    assert.ok(html.includes('id="riwayatApiLogsPanel"'));
    assert.ok(html.includes('id="histSourceSelect"'));
    assert.ok(html.includes('id="apiLogDetailModal"'));
    assert.ok(html.includes('id="btnIntegOpenApiLogs"'));

    // 12. pruneOldLogs cleans aged api_send_logs rows too
    db.getDb()
      .prepare("UPDATE api_send_logs SET created_at = datetime('now', '-120 days') WHERE id = ?")
      .run(invalidKeyRow.id);
    const pruneStats = db.pruneOldLogs(90);
    assert.ok(pruneStats.apiSendLogsDeleted >= 1);
    assert.equal(db.getApiSendLogById(invalidKeyRow.id), null);
  } finally {
    loginLimiter.attempts.clear();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    SessionManager.reactToMessage = originalReact;
    SessionManager.editMessage = originalEdit;
    SessionManager.revokeMessage = originalRevoke;
    SessionManager.forwardMessage = originalForward;
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
