const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'audit-fixes-master-key';
process.env.AUTH_TOKEN_SECRET = 'audit-fixes-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const WebhookService = require('../src/services/WebhookService');
const AutoReplySmartEngine = require('../src/services/AutoReplySmartEngine');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const SchedulerService = require('../src/services/SchedulerService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0].trim();
}

test('Audit Fixes Unit: WebhookService IPv6 SSRF + Node 24 lookup & SmartEngine nasal stemmer', async () => {
  // 1. Extended IPv6 blocked ranges (multicast, 6to4, Teredo, NAT64) + allowed public IPs
  assert.equal(WebhookService.isBlockedIpAddress('ff02::1', true), true);
  assert.equal(WebhookService.isBlockedIpAddress('2002:7f00:0001::1', true), true);
  assert.equal(WebhookService.isBlockedIpAddress('2001:0000::1', true), true);
  assert.equal(WebhookService.isBlockedIpAddress('64:ff9b::127.0.0.1', true), true);
  assert.equal(WebhookService.isBlockedIpAddress('142.250.185.78', true), false);
  assert.equal(WebhookService.isBlockedIpAddress('2606:4700:4700::1111', true), false);

  // 2. Node 24 lookup callback handling opts.all === true vs false on pinned requests
  const echoServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((resolve) => echoServer.listen(0, '127.0.0.1', resolve));
  try {
    const port = echoServer.address().port;
    const pinnedRes = await WebhookService._buildPinnedRequestResponse(
      `http://local.example.test:${port}/hook`,
      {
        method: 'GET',
        resolvedRecord: { address: '127.0.0.1', family: 4 },
      }
    );
    assert.equal(pinnedRes.status, 200);
    const body = JSON.parse(await pinnedRes.text());
    assert.equal(body.ok, true);
  } finally {
    await new Promise((resolve) => echoServer.close(resolve));
  }

  // 3. AutoReplySmartEngine Indonesian nasal prefix stemming & repeated char matching
  const examRes = AutoReplySmartEngine.evaluateSmartKeywordMatch('periksa', 'kapan jadwal pemeriksaan poli anak?');
  assert.equal(examRes.matched, true, 'pemeriksaan should match periksa via pem->p nasal restoration');

  const askRes = AutoReplySmartEngine.evaluateSmartKeywordMatch('tanya', 'saya ingin menanyakan biaya');
  assert.equal(askRes.matched, true, 'menanyakan should match tanya via men->t nasal restoration');

  const repeatRes = AutoReplySmartEngine.evaluateSmartKeywordMatch('hai', 'haiiiii');
  assert.equal(repeatRes.matched, true, 'haiiiii should match hai');
});

test('Audit Fixes Integration: DB bugs, Security/RBAC, QueueService.totals.paused & SchedulerService quota/opt-out/quiet override', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-int-'));
  const dbPath = path.join(tmpDir, 'audit.db');
  loginLimiter.attempts.clear();

  const { server, io } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const originalSender = QueueService.sender;
  const origStart = SessionManager.startSession;
  SessionManager.startSession = async (id) => {
    SessionManager._setState(id, { status: 'connected', qrDataUrl: null });
    return { session_id: id, status: 'connected' };
  };

  try {
    // 1. Security Headers: Permissions-Policy & /metrics RBAC
    const pageRes = await fetch(`${baseUrl}/`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=(self)');

    const unauthMetrics = await fetch(`${baseUrl}/metrics`);
    assert.equal(unauthMetrics.status, 401);

    // Login as Admin
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractCookie(adminLoginRes.headers.get('set-cookie'));

    // Create limited operator with totp + test GET /api/users/:userId & POST /reset-2fa
    const opRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        username: 'op_audit',
        password: 'opPassword123',
        full_name: 'Operator Audit',
        role: 'user',
        can_create_sessions: false,
        max_sessions: 1,
      }),
    });
    assert.equal(opRes.status, 201);
    const opUser = (await opRes.json()).data;

    db.setUserTotpConfig(opUser.id, { enabled: true, secretEnc: 'enc:dummy-totp' });

    const getUserRes = await fetch(`${baseUrl}/api/users/${opUser.id}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(getUserRes.status, 200);
    const getUserJson = await getUserRes.json();
    assert.equal(getUserJson.data.username, 'op_audit');
    assert.equal(getUserJson.data.totp_enabled, true);

    // Reset 2FA as Admin
    const reset2faRes = await fetch(`${baseUrl}/api/users/${opUser.id}/reset-2fa`, {
      method: 'POST',
      headers: { Origin: baseUrl, Cookie: adminCookie },
    });
    assert.equal(reset2faRes.status, 200);
    assert.equal(db.getUserById(opUser.id).totp_enabled, false);

    // Operator without admin:system scope must get 403 on /metrics
    const opLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_audit', password: 'opPassword123' }),
    });
    assert.equal(opLoginRes.status, 200);
    const opCookie = extractCookie(opLoginRes.headers.get('set-cookie'));

    const opMetricsRes = await fetch(`${baseUrl}/metrics`, {
      headers: { Cookie: opCookie },
    });
    assert.equal(opMetricsRes.status, 403);

    // Non-admin cannot reset another user's 2FA
    const opReset2faRes = await fetch(`${baseUrl}/api/users/${opUser.id}/reset-2fa`, {
      method: 'POST',
      headers: { Origin: baseUrl, Cookie: opCookie },
    });
    assert.equal(opReset2faRes.status, 403);

    // 2. Session creation validation & null delay / warmup persistence
    const badDelayRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-bad-delay',
        account_name: 'Bad Delay',
        queue_min_delay_ms: 200,
      }),
    });
    assert.equal(badDelayRes.status, 400);

    const createSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-audit-1',
        account_name: 'Audit Session 1',
        api_key: 'audit-sess-key-1',
        webhook_secret: 'whsec_test_audit_123',
        autoStart: false,
        daily_limit: 5,
        queue_min_delay_ms: null,
        queue_max_delay_ms: null,
        warmup_enabled: true,
        warmup_initial_limit: 5,
        warmup_daily_increment: 2,
        warmup_max_limit: 20,
      }),
    });
    assert.equal(createSessRes.status, 201);
    const createdSess = (await createSessRes.json()).data;
    assert.equal(createdSess.webhook_secret_configured, true);

    // Session API key must never receive plaintext webhook_secret in GET /api/sessions/:id
    const sessSelfRes = await fetch(`${baseUrl}/api/sessions/s-audit-1`, {
      headers: { 'X-API-Key': 'audit-sess-key-1' },
    });
    assert.equal(sessSelfRes.status, 200);
    const sessSelfJson = await sessSelfRes.json();
    assert.equal(sessSelfJson.data.webhook_secret, null, 'webhook_secret must be redacted for session API key');
    assert.equal(sessSelfJson.data.webhook_secret_configured, true);
    const initialWarmupStart = db.getSessionById('s-audit-1').warmup_start_date;
    assert.ok(initialWarmupStart, 'warmup_start_date initialized on enable');

    // Partial update must preserve warmup_start_date instead of resetting daily
    db.updateSessionMeta('s-audit-1', {
      account_name: 'Audit Session 1 Updated',
      warmup_start_date: '2026-01-10',
    });
    assert.equal(db.getSessionById('s-audit-1').warmup_start_date, '2026-01-10');
    db.updateSessionMeta('s-audit-1', { account_name: 'Audit Session 1 Again', queue_min_delay_ms: 650, warmup_start_date: '' });
    assert.equal(db.getSessionById('s-audit-1').warmup_start_date, '2026-01-10');
    assert.equal(db.getSessionById('s-audit-1').queue_min_delay_ms, 650);
    db.updateSessionMeta('s-audit-1', { queue_min_delay_ms: null });
    assert.equal(db.getSessionById('s-audit-1').queue_min_delay_ms, null);

    // 3. Session API key cannot escalate message_tokens to is_shared: true with session_id: null
    const tokCreateRes = await fetch(`${baseUrl}/api/message-tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'audit-sess-key-1' },
      body: JSON.stringify({
        label: 'Cek Poli',
        token_text: 'Poli buka hari ini',
        category: 'umum',
      }),
    });
    assert.equal(tokCreateRes.status, 201);
    const tokCreated = (await tokCreateRes.json()).data;
    assert.equal(tokCreated.session_id, 's-audit-1');

    const tokEscalateRes = await fetch(`${baseUrl}/api/message-tokens/${tokCreated.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'audit-sess-key-1' },
      body: JSON.stringify({
        is_shared: true,
        session_id: null,
      }),
    });
    assert.equal(tokEscalateRes.status, 200);
    const tokEscalated = (await tokEscalateRes.json()).data;
    assert.equal(Boolean(tokEscalated.is_shared), false, 'Non-admin cannot make session_id=null token globally shared');

    // 4. Contacts: upsert preserves is_opted_out, deleteSessionContactsBulk escapes %, blocked list endpoint
    db.upsertSessionContact({
      session_id: 's-audit-1',
      phone_number: '628111111111',
      name: 'Pasien 100%',
      is_opted_out: true,
    });
    db.upsertSessionContact({
      session_id: 's-audit-1',
      phone_number: '628222222222',
      name: 'Pasien 1000',
      is_opted_out: false,
    });
    // Upsert without is_opted_out preserves existing opt-out flag
    db.upsertSessionContact({
      session_id: 's-audit-1',
      phone_number: '628111111111',
      name: 'Pasien 100% Edit',
    });
    assert.equal(
      db.getSessionContactsMapByPhones('s-audit-1', ['628111111111']).get('628111111111').is_opted_out,
      true
    );

    SessionManager._setState('s-audit-1', { status: 'connected', qrDataUrl: null });
    SessionManager.clients.set('s-audit-1', {
      getBlockedContacts: async () => [
        { id: { _serialized: '628111111111@c.us', user: '628111111111' }, number: '628111111111', name: 'Blocked WA' },
      ],
    });
    const blockedRes = await fetch(`${baseUrl}/api/sessions/s-audit-1/contacts/blocked`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(blockedRes.status, 200);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.data.length, 1);
    assert.equal(blockedJson.data[0].number, '628111111111');
    assert.equal(blockedJson.data[0].phone_number, '628111111111');
    assert.equal(blockedJson.data[0].is_opted_out, true);
    assert.equal(blockedJson.data[0].wa_blocked, true);
    assert.equal(blockedJson.data[0].source, 'opt_out_and_wa');

    // Disconnected session MUST NOT throw 409 Conflict; returns 200 with DB Opt-Out contacts + meta
    db.createSession({
      session_id: 's-audit-disc',
      account_name: 'Sesi Terputus',
      api_key: 'audit-key-disc',
      status: 'disconnected',
    });
    db.upsertSessionContact({
      session_id: 's-audit-disc',
      phone_number: '628777888999',
      name: 'Kontak Opt-Out Offline',
      is_opted_out: true,
    });
    const discBlockedRes = await fetch(`${baseUrl}/api/sessions/s-audit-disc/contacts/blocked`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(discBlockedRes.status, 200);
    const discBlockedJson = await discBlockedRes.json();
    assert.equal(discBlockedJson.data.length, 1);
    assert.equal(discBlockedJson.data[0].phone_number, '628777888999');
    assert.equal(discBlockedJson.data[0].source, 'opt_out');
    assert.ok(discBlockedJson.data[0].contact_id > 0);
    assert.equal(discBlockedJson.data[0].wa_blocked, false);
    assert.equal(discBlockedJson.meta.waSynced, false);

    // Search q='100%' must match literal 100% and NOT 'Pasien 1000'
    db.upsertSessionContact({
      session_id: 's-audit-1',
      phone_number: '628333333333',
      name: 'Diskon 100% Promo',
      is_opted_out: false,
    });
    const deletedRes = db.deleteSessionContactsBulk('s-audit-1', { all: true, q: '100%', optedOut: false });
    assert.equal(deletedRes.deletedCount, 1);
    assert.ok(db.getSessionContactsMapByPhones('s-audit-1', ['628222222222']).has('628222222222'));

    // 5. Analytics autoRepliesTriggered counts autoreply:<id> & auto_reply
    db.createMessageLog({
      session_id: 's-audit-1',
      direction: 'outbound',
      target_number: '628222222222',
      content: 'Balasan otomatis',
      status: 'sent',
      triggered_by: 'autoreply:42',
    });
    const analytics = db.getMessageAnalytics({ sessionId: 's-audit-1', days: 7 });
    assert.equal(analytics.funnel.autoRepliesTriggered, 1);

    // 6. react on non-existent session returns 404
    const reactRes = await fetch(`${baseUrl}/api/messages/fake-wa-id/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'nonexistent-session', emoji: '👍' }),
    });
    assert.equal(reactRes.status, 404);

    // 7. SchedulerService.processDueCampaigns: @c.us opt-out skip, atomic daily quota, quiet_hours_respect_override=false
    db.setGatewaySettings({
      quiet_hours_enabled: 'true',
      quiet_hours_start: '00:00',
      quiet_hours_end: '23:59',
    });
    db.updateSessionMeta('s-audit-1', {
      daily_limit: 2, // Today already has 1 outbound ('autoreply:42'), so 1 slot remains!
      warmup_enabled: false,
      quiet_hours_respect_override: false,
    });
    SessionManager._setState('s-audit-1', { status: 'connected', qrDataUrl: null });

    const sentTargets = [];
    QueueService.setSender(async (_sid, jobPayload) => {
      sentTargets.push(jobPayload);
      return { wa_message_id: `wa-camp-${sentTargets.length}` };
    });

    const duePast = new Date(Date.now() - 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const camp = db.createScheduledCampaign({
      session_id: 's-audit-1',
      title: 'Campaign Audit Kuota & OptOut',
      message_body: 'Halo pasien {{nama}}',
      target_mode: 'csv',
      static_targets: [
        { to: '628111111111@c.us', nama: 'OptOutJid' }, // Must be skipped due to 628111111111 opt-out
        { to: '628444444444', nama: 'Pasien Pertama' },   // Uses remaining 1 quota slot
        { to: '628555555555', nama: 'Pasien Kedua' },     // Blocked by atomic daily_limit (2)
      ],
      recurrence: 'once',
      scheduled_at: duePast,
      quiet_hours_respect: true, // Overridden by session.quiet_hours_respect_override = false!
      total_targets: 3,
    });

    await SchedulerService.processDueCampaigns();
    await QueueService.drainSessionQueue('s-audit-1');
    const updatedCamp = db.getScheduledCampaignById(camp.id);
    assert.deepEqual(
      sentTargets.map((p) => p.to),
      ['628444444444']
    );
    assert.equal(sentTargets[0].respectQuietHours, false);
    assert.equal(updatedCamp.dispatched_count, 1);
    assert.equal(updatedCamp.status, 'pending');
    assert.ok(updatedCamp.active_batch_id);
    assert.match(String(updatedCamp.error_message || ''), /kuota harian/i);

    // 8. QueueService.getStats includes totals.paused for queued jobs while paused
    await QueueService.pauseSessionQueue('s-audit-1', { auto: false });
    const pausedLog = db.createMessageLog({
      session_id: 's-audit-1',
      direction: 'outbound',
      target_number: '628999999999',
      content: 'Paused job',
      status: 'queued',
    });
    await QueueService.enqueue('s-audit-1', { to: '628999999999', message: 'Paused job', logId: pausedLog.id });
    const qStats = await QueueService.getStats();
    assert.ok(qStats.totals && typeof qStats.totals.paused === 'number');
    assert.equal(qStats.queues['s-audit-1'].paused, true);
    assert.equal(qStats.totals.paused >= 1, true);
    await QueueService.resumeSessionQueue('s-audit-1');
    await QueueService.drainSessionQueue('s-audit-1');

    SessionManager.states.delete('s-audit-1');
  } finally {
    SessionManager.startSession = origStart;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    if (typeof SessionManager.stopIdleSweeper === 'function') SessionManager.stopIdleSweeper();
    QueueService.setSender(originalSender);
    await QueueService.shutdown();
    io?.close?.();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Audit Fixes Frontend UI Contracts: modals, rich broadcast controls, keep-media toggles, reset-2FA, group features', () => {
  const rootDir = path.join(__dirname, '..');
  const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'app.js'), 'utf8');
  const msgJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'messaging.js'), 'utf8');
  const autoJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'automation.js'), 'utf8');
  const sessJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'sessions.js'), 'utf8');
  const sysJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'system.js'), 'utf8');

  // App MODAL_IDS + popstate hash sync
  assert.ok(appJs.includes("'waStatusProfileModal'"));
  assert.ok(appJs.includes("'inboxContactModal'"));
  assert.ok(appJs.includes("'duplicateContactsModal'"));
  assert.ok(appJs.includes('applyDashboardHashState'));

  // Mobile socket badge + modals + broadcast rich controls + keep/clear media + simulator + group controls
  const requiredIds = [
    'mobileSocketStatusBadge',
    'bulkLocationBox',
    'bulkPollBox',
    'bulkEventBox',
    'bulkVideoAsGifCheck',
    'schedMediaKeepNote',
    'schedClearMediaCheck',
    'arMediaKeepNote',
    'arClearMediaCheck',
    'arTestContextInput',
    'arTestOnlyDraftCheck',
    'arTestIsGroupCheck',
    'createGroupAdminsEditCheck',
    'createGroupAdminsAddCheck',
    'createGroupApprovalCheck',
    'homeApiSampleCode',
    'btnHomeCopyApiSample',
    'homeFeaturesHeading',
    'homeSpotlightHeading',
    'homeProcessHeading',
    'homeRolesHeading',
  ];
  requiredIds.forEach((id) => {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing #${id} in public/index.html`);
  });

  const cssBuilt = fs.readFileSync(path.join(rootDir, 'public', 'vendor', 'tailwind.min.css'), 'utf8');
  for (const cls of [
    '.app-home-stage',
    '.app-ref-hero-band',
    '.app-ref-band-soft',
    '.app-ref-footer',
    '.app-glass-hero',
    '.app-glass-card',
    '.app-glass-subcard',
    '.app-floating-pill',
    '.app-glass-cta',
  ]) {
    assert.ok(cssBuilt.includes(cls), `Compiled CSS bundle missing ${cls}`);
  }
  assert.ok(indexHtml.includes('app-home-stage'));
  assert.ok(indexHtml.includes('app-glass-card'));
  assert.ok(indexHtml.includes('/images/home-team-ops.jpg'));
  assert.ok(fs.existsSync(path.join(rootDir, 'public', 'images', 'home-team-ops.jpg')));

  assert.ok(msgJs.includes('syncBulkContentModeUi'));
  assert.ok(msgJs.includes('schedClearMediaCheck'));
  assert.ok(msgJs.includes('existingCamp?.variants'));
  assert.ok(autoJs.includes('only_draft'));
  assert.ok(autoJs.includes('arClearMediaCheck'));
  assert.ok(sessJs.includes('data-grp-req-action'));
  assert.ok(sessJs.includes('data-grp-upload-pic'));
  assert.ok(sessJs.includes('adminsOnlyAdd'));
  assert.ok(sessJs.includes('membershipApproval'));
  assert.ok(sysJs.includes('data-user-reset-2fa'));
});
