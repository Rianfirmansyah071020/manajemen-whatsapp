const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'goal-verify-master-key';
process.env.AUTH_TOKEN_SECRET = 'goal-verify-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const SchedulerService = require('../src/services/SchedulerService');
const MessageComposer = require('../src/services/MessageComposerService');
const WebhookService = require('../src/services/WebhookService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('Goal Fixes: Queue sleep cancellation, SessionManager @lid/dedup, Scheduler numeric phone & quota split', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-goal-fix-svc-'));
  const dbPath = path.join(tmpDir, 'svc.db');
  db.initDb(dbPath);
  const originalSender = QueueService.sender;
  const origGetState = SessionManager.getState.bind(SessionManager);

  try {
    db.createSession({
      session_id: 's-fix-1',
      account_name: 'Akun Uji 1',
      api_key: 'test-fix-key-1',
      status: 'connected',
      daily_limit: 2,
    });
    db.setGatewaySettings({
      queue_min_delay_ms: '2500',
      queue_max_delay_ms: '2500',
    });

    // 1. QueueService drainSessionQueue cancels sleeping anti-ban timer immediately
    let sendCalls = 0;
    QueueService.setSender(async () => {
      sendCalls += 1;
      return { waMessageId: `wa-q-${sendCalls}` };
    });
    const logA = db.createMessageLog({
      session_id: 's-fix-1',
      direction: 'outbound',
      message_type: 'text',
      target_number: '6281111111111',
      content: 'Pesan A',
      status: 'queued',
    });
    const logB = db.createMessageLog({
      session_id: 's-fix-1',
      direction: 'outbound',
      message_type: 'text',
      target_number: '6281111111112',
      content: 'Pesan B',
      status: 'queued',
    });

    await QueueService.enqueue('s-fix-1', { logId: logA.id, to: '6281111111111', message: 'Pesan A' });
    await QueueService.enqueue('s-fix-1', { logId: logB.id, to: '6281111111112', message: 'Pesan B' });
    // Let the first job enter _applyAntiBanSpacing sleep, then drain immediately.
    await new Promise((r) => setTimeout(r, 40));
    const tStart = Date.now();
    await QueueService.drainSessionQueue('s-fix-1');
    const elapsedMs = Date.now() - tStart;
    assert.ok(elapsedMs < 600, `Expected quick cancellation on drain, took ${elapsedMs}ms`);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sendCalls, 1);
    assert.equal(db.getMessageLogById(logA.id).status, 'sent');
    assert.equal(db.getMessageLogById(logB.id).status, 'failed');
    QueueService.removeSessionQueue('s-fix-1');

    // 2. SessionManager _resolvePhoneFromJid resolves @lid via client.getContactById
    const resolvedLid = await SessionManager._resolvePhoneFromJid(
      {
        getContactById: async (jid) => ({ id: jid, number: '628551234567' }),
      },
      '987654321@lid'
    );
    assert.equal(resolvedLid, '628551234567');
    const directCus = await SessionManager._resolvePhoneFromJid({}, '628559876543@c.us');
    assert.equal(directCus, '628559876543');

    // 3. SchedulerService contacts mode accepts 8+ digit numeric phone strings AND retains 'once' across daily quota split
    db.createSession({
      session_id: 's-fix-2',
      account_name: 'Akun Kuota Split',
      api_key: 'test-fix-key-2',
      status: 'connected',
      daily_limit: 2,
    });
    db.setGatewaySettings({
      queue_min_delay_ms: '0',
      queue_max_delay_ms: '0',
    });
    SessionManager.getState = (sid) =>
      sid === 's-fix-1' || sid === 's-fix-2'
        ? { status: 'connected', phoneNumber: '628100000000', qrDataUrl: null, lastError: null, loadingPercent: 100 }
        : origGetState(sid);

    const dueNowSql = new Date(Date.now() - 60000).toISOString().slice(0, 19).replace('T', ' ');
    const camp = db.createScheduledCampaign({
      session_id: 's-fix-2',
      title: 'Campaign Kuota Split',
      message_body: 'Halo {{nama|Pelanggan}}',
      target_mode: 'contacts',
      static_targets: ['6281200000001', '6281200000002', '6281200000003'],
      scheduled_at: dueNowSql,
      recurrence: 'once',
      quiet_hours_respect: false,
    });

    await SchedulerService.processDueCampaigns();
    const afterQuota = db.getScheduledCampaignById(camp.id);
    assert.equal(afterQuota.status, 'pending', 'Once campaign with remaining quota targets must stay pending');
    assert.equal(afterQuota.dispatched_count, 2);
    assert.ok(String(afterQuota.error_message || '').includes('sisa 1 menunggu reset kuota harian'));

    const logs = db.queryMessageLogs({ session_id: 's-fix-2', triggered_by: `campaign:${camp.id}`, limit: 10 });
    assert.equal(logs.rows.length, 2);
    assert.ok(logs.rows.some((r) => r.target_number === '6281200000001'));
    assert.ok(logs.rows.some((r) => r.target_number === '6281200000002'));

    // 4. Quiet hours grace reset keeps first_due_at null so night hours do not expire grace window
    db.setGatewaySettings({
      quiet_hours_enabled: 'true',
      quiet_hours_start: '00:00',
      quiet_hours_end: '23:59',
    });
    const qCamp = db.createScheduledCampaign({
      session_id: 's-fix-1',
      title: 'Campaign Jam Tenang',
      message_body: 'Tes tenang',
      target_mode: 'csv',
      static_targets: [{ to: '6281200000099' }],
      scheduled_at: dueNowSql,
      recurrence: 'once',
      quiet_hours_respect: true,
    });
    db.updateScheduledCampaign(qCamp.id, { first_due_at: '2026-01-01 00:00:00' });
    await SchedulerService.processDueCampaigns();
    const afterQuiet = db.getScheduledCampaignById(qCamp.id);
    assert.equal(afterQuiet.status, 'pending');
    assert.equal(afterQuiet.first_due_at, null);
  } finally {
    QueueService.removeSessionQueue('s-fix-1');
    QueueService.removeSessionQueue('s-fix-2');
    QueueService.setSender(originalSender);
    SessionManager.getState = origGetState;
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Goal Fixes HTTP/API: RBAC api_key redaction, retry-bulk, inbox read/unread, tags PATCH, schedules PUT, webhook retry, OpenAPI parity & 413 limits', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-goal-fix-api-'));
  const dbPath = path.join(tmpDir, 'api.db');
  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  const { server, io } = createApp({ dbPath });
  server.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const origWebhookDispatch = WebhookService.dispatch;
  const origValidateUrl = WebhookService.validateResolvedUrl;
  WebhookService.validateResolvedUrl = async () => ({ ok: true });

  try {
    // 1. Login admin & create operator user with assigned operator session
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractCookie(adminLoginRes.headers.get('set-cookie'));

    const sessCreate = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'unit-igd',
        account_name: 'Unit IGD',
        webhook_url: 'https://example.com/hook',
        autoStart: false,
      }),
    });
    assert.equal(sessCreate.status, 201);
    const sessJson = await sessCreate.json();
    assert.ok(sessJson.data.api_key, 'Admin/owner should see session api_key');

    const opRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_igd_test',
        full_name: 'Petugas IGD',
        password: 'password123',
        role: 'user',
        can_create_sessions: false,
        max_sessions: 0,
        session_assignments: [{ session_id: 'unit-igd', permission: 'operator' }],
      }),
    });
    assert.equal(opRes.status, 201);

    const opLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_igd_test', password: 'password123' }),
    });
    assert.equal(opLoginRes.status, 200);
    const opCookie = extractCookie(opLoginRes.headers.get('set-cookie'));

    // Operator must receive null/redacted api_key on session list & detail
    const opListRes = await fetch(`${baseUrl}/api/sessions`, { headers: { Cookie: opCookie } });
    const opListJson = await opListRes.json();
    assert.equal(opListRes.status, 200);
    assert.equal(opListJson.data[0].session_id, 'unit-igd');
    assert.equal(opListJson.data[0].api_key, null);

    // Operator cannot fetch /api/system/settings or /api/system/metrics
    const opSysRes = await fetch(`${baseUrl}/api/system/settings`, { headers: { Cookie: opCookie } });
    assert.equal(opSysRes.status, 403);

    // 2. PATCH /api/sessions/:sessionId/tags/:tagId & duplicate 409 check
    const tag1Res = await fetch(`${baseUrl}/api/sessions/unit-igd/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Poli Anak' }),
    });
    const tag1 = (await tag1Res.json()).data;
    await fetch(`${baseUrl}/api/sessions/unit-igd/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Poli Bedah' }),
    });
    const renameOk = await fetch(`${baseUrl}/api/sessions/unit-igd/tags/${tag1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Poli Anak Terpadu' }),
    });
    assert.equal(renameOk.status, 200);
    assert.equal((await renameOk.json()).data.name, 'Poli Anak Terpadu');
    const renameDup = await fetch(`${baseUrl}/api/sessions/unit-igd/tags/${tag1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Poli Bedah' }),
    });
    assert.equal(renameDup.status, 409);

    // 3. PUT /api/schedules/:id interprets naive WIB string and updates schedule cleanly
    const schedCreate = await fetch(`${baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'unit-igd',
        to: '6281234567890',
        message: 'Jadwal awal',
        scheduled_at: '2026-12-20T10:00',
      }),
    });
    assert.equal(schedCreate.status, 201);
    const schedId = (await schedCreate.json()).data.id;
    const schedUpdate = await fetch(`${baseUrl}/api/schedules/${schedId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        to: '6281234567899',
        message: 'Jadwal revisi',
        scheduled_at: '2026-12-20T15:30',
      }),
    });
    assert.equal(schedUpdate.status, 200);
    const schedUpdJson = await schedUpdate.json();
    assert.equal(schedUpdJson.data.target_number, '6281234567899');
    assert.equal(schedUpdJson.data.content, 'Jadwal revisi');
    // 15:30 WIB == 08:30 UTC
    assert.equal(schedUpdJson.data.scheduled_at, '2026-12-20 08:30:00');

    // 4. Inbox read/unread stays private (no inbound persisted) while outbound conversation threads & mark-read work
    assert.equal(
      db.createMessageLog({
        session_id: 'unit-igd',
        direction: 'inbound',
        message_type: 'text',
        target_number: '6285500001111',
        content: 'Halo RSUD',
        status: 'received',
      }),
      null
    );
    const outConv1 = db.createMessageLog({
      session_id: 'unit-igd',
      direction: 'outbound',
      source_channel: 'dashboard',
      message_type: 'text',
      target_number: '6285500001111',
      content: 'Info jadwal poli pagi',
      status: 'sent',
    });
    const unreadRes1 = await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: { Cookie: adminCookie } });
    const unread1 = await unreadRes1.json();
    assert.equal(unreadRes1.status, 200);
    assert.equal(unread1.data['unit-igd']?.unreadMessages || 0, 0);

    const convList1 = await fetch(`${baseUrl}/api/messages/conversations?session_id=unit-igd`, {
      headers: { Cookie: adminCookie },
    });
    const convJson1 = await convList1.json();
    assert.equal(convJson1.data.length, 1);
    assert.equal(convJson1.data[0].unreadCount, 0);

    const markRes = await fetch(`${baseUrl}/api/messages/inbox/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'unit-igd', peer: '6285500001111', lastReadLogId: outConv1.id }),
    });
    assert.equal(markRes.status, 200);

    const unreadRes2 = await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: { Cookie: adminCookie } });
    const unread2 = await unreadRes2.json();
    assert.equal(unread2.data['unit-igd']?.unreadMessages || 0, 0);

    // 5. POST /api/messages/retry-bulk skips ineligible logs and retries failed outbound safely
    const failLog = db.createMessageLog({
      session_id: 'unit-igd',
      direction: 'outbound',
      message_type: 'text',
      target_number: '6285500002222',
      content: 'Gagal sementara',
      status: 'failed',
      error_message: 'Timeout',
    });
    // Offline session fails retry without forceQueue, returns 0 queued + skip reason or succeeds when forceQueue=true
    const retryBulkRes = await fetch(`${baseUrl}/api/messages/retry-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ logIds: [failLog.id, outConv1.id], forceQueue: true }),
    });
    assert.equal(retryBulkRes.status, 202);
    const retryBulkJson = await retryBulkRes.json();
    assert.equal(retryBulkJson.data.queuedCount, 1);
    assert.equal(retryBulkJson.data.skippedCount, 1);

    // 6. POST /api/sessions/:sessionId/webhook-logs/:logId/retry
    const wLog = db.createWebhookLog({
      session_id: 'unit-igd',
      event: 'message.received',
      target_url: 'https://example.com/hook',
      http_status: 500,
      success: false,
      error_message: '500 Internal',
    });
    WebhookService.validateResolvedUrl = async () => ({ ok: true });
    WebhookService.dispatch = async (_sess, evt) => ({ success: true, event: evt, http_status: 200 });
    const whRetryRes = await fetch(`${baseUrl}/api/sessions/unit-igd/webhook-logs/${wLog.id}/retry`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(whRetryRes.status, 200);
    assert.equal((await whRetryRes.json()).data.success, true);

    // 7. OpenAPI spec lists all new endpoints cleanly
    const openapiRes = await fetch(`${baseUrl}/api/docs/openapi.json`, { headers: { Cookie: adminCookie } });
    assert.equal(openapiRes.status, 200);
    const spec = await openapiRes.json();
    for (const expectedPath of [
      '/api/messages/retry-bulk',
      '/api/messages/inbox/read',
      '/api/messages/inbox/unread',
      '/api/messages/react',
      '/api/messages/revoke',
      '/api/schedules/{id}',
      '/api/sessions/{sessionId}/webhook-logs/{logId}/retry',
      '/api/sessions/{sessionId}/tags/{tagId}',
    ]) {
      assert.ok(spec.paths[expectedPath], `OpenAPI spec missing ${expectedPath}`);
    }

    // 8. Standard JSON routes enforce 2mb limit with clean 413 error while media routes allow larger bodies
    const hugeStandardBody = JSON.stringify({ title: 'T', category: 'general', body: 'x'.repeat(2_200_000) });
    const res413 = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: hugeStandardBody,
    });
    assert.equal(res413.status, 413);
    const json413 = await res413.json();
    assert.equal(json413.success, false);
  } finally {
    WebhookService.dispatch = origWebhookDispatch;
    WebhookService.validateResolvedUrl = origValidateUrl;
    QueueService.removeSessionQueue('unit-igd');
    await new Promise((resolve) => io.close(() => server.close(resolve)));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Goal Fixes Frontend: WIB utils, zero em-dash/10px/32px, modal viewport my-auto & all interactive controls exist', () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(rootDir, 'src', 'styles', 'tailwind.css'), 'utf8');
  const cssBuilt = fs.readFileSync(path.join(rootDir, 'public', 'vendor', 'tailwind.min.css'), 'utf8');
  const utilsSrc = fs.readFileSync(path.join(rootDir, 'public', 'js', 'utils.js'), 'utf8');
  const liveSelectSrc = fs.readFileSync(path.join(rootDir, 'public', 'js', 'live-select.js'), 'utf8');

  // 1. Evaluate GwUtils WIB timezone conversions via vm
  const sandbox = { window: {}, Date, Intl, Math, Number, String, Array, Object, RegExp };
  vm.runInNewContext(utilsSrc, sandbox);
  const { parseIsoOrSqliteUtc, formatWibDatetimeLocal, formatStatusLabel, formatTime } = sandbox.window.GwUtils;
  assert.ok(parseIsoOrSqliteUtc('2026-12-01 05:00:00Z') instanceof Date);
  assert.equal(formatWibDatetimeLocal('2026-12-01 05:30:00'), '2026-12-01T12:30');
  assert.equal(formatStatusLabel('played'), 'Diputar');
  assert.equal(formatStatusLabel('dispatched'), 'Dikirim ke Antrean');
  assert.ok(formatTime('2026-12-01 05:00:00').includes('12.00.00') || formatTime('2026-12-01 05:00:00').includes('12:00:00'));

  // 2. Modal viewport centering & zero tiny 32px targets
  assert.ok(cssSrc.includes('.app-modal-panel {\n    margin-top: auto;\n    margin-bottom: auto;') || cssSrc.includes('margin-top: auto;'));
  assert.ok(!html.includes('items-center justify-center app-modal-backdrop'));
  assert.ok(html.includes('items-start justify-center app-modal-backdrop'));
  assert.ok(cssBuilt.includes('.app-modal-panel'));

  // Scan public/index.html & public/js/*.js for forbidden em dash, text-[10px], min-h-[32px]
  const filesToScan = [path.join(rootDir, 'public', 'index.html')];
  const collectJs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) collectJs(full);
      else if (ent.name.endsWith('.js')) filesToScan.push(full);
    }
  };
  collectJs(path.join(rootDir, 'public', 'js'));
  for (const filePath of filesToScan) {
    const src = fs.readFileSync(filePath, 'utf8');
    assert.ok(!src.includes('\u2014'), `Forbidden em-dash in ${filePath}`);
    assert.ok(!src.includes('text-[10px]'), `Forbidden text-[10px] in ${filePath}`);
    assert.ok(!src.includes('min-h-[32px]'), `Sub-44px tap target min-h-[32px] in ${filePath}`);
  }

  // 3. New UI controls & LiveSelect aria-activedescendant present
  for (const expectedId of [
    'scheduleForm',
    'schedSessionSelect',
    'schedSessionFilter',
    'batchWaCheckForm',
    'batchWaNumbersInput',
    'singleAdvancedDetails',
    'bulkAdvancedDetails',
    'campClearMediaCheck',
    'contactNotesInput',
    'btnBulkRemoveTag',
    'btnBulkRetryHistory',
    'btnNewInboxChat',
    'inboxMediaChips',
    'arIsActiveCheck',
    'userActiveFilter',
  ]) {
    assert.ok(html.includes(`id="${expectedId}"`), `Missing HTML control #${expectedId}`);
  }
  assert.ok(liveSelectSrc.includes('aria-activedescendant'));
  assert.ok(liveSelectSrc.includes('id="ls-opt-${idx}"'));
});
