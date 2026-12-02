const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'improvement-phases-master-key';
process.env.AUTH_TOKEN_SECRET = 'improvement-phases-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const AuthService = require('../src/services/AuthService');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const WebhookService = require('../src/services/WebhookService');
const mediaStore = require('../src/utils/mediaStore');
const { streamCsvExport } = require('../src/utils/csvStream');
const { sendServerError } = require('../src/utils/errorSanitizer');
const { flushFileLogs } = require('../src/utils/logger');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('Phases 1-5 Improvements: Quick wins, RBAC/Scoped Keys, Queue/Scheduler, Streaming/DB/Probes, Webhooks/Features/OpenAPI/A11y', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-improvement-phases-'));
  const dbPath = path.join(tmpDir, 'phases.db');
  const mediaDir = path.join(tmpDir, 'media');
  const prevMediaPath = process.env.MEDIA_STORAGE_PATH;
  const prevCbThreshold = process.env.WEBHOOK_CB_THRESHOLD;
  const prevCbCooldown = process.env.WEBHOOK_CB_COOLDOWN_MS;
  const prevBlockPrivateWebhooks = process.env.BLOCK_PRIVATE_WEBHOOKS;
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  process.env.WEBHOOK_CB_THRESHOLD = '2';
  process.env.WEBHOOK_CB_COOLDOWN_MS = '30000';
  process.env.BLOCK_PRIVATE_WEBHOOKS = 'false';

  db.initDb(dbPath);
  const { app, server } = await createApp({ skipRestore: true, dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Spin up local webhook receiver for end-to-end delivery, circuit breaker, & OOM cap verification
  const receivedHooks = [];
  let webhookMode = 'ok';
  const hookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(rawBody);
      } catch {}
      receivedHooks.push({
        url: req.url,
        event: req.headers['x-webhook-event'] || parsed?.event || null,
        signature: req.headers['x-webhook-signature'] || null,
        body: parsed,
      });

      if (webhookMode === 'fail') {
        res.statusCode = 500;
        return res.end('boom');
      }
      if (webhookMode === 'huge') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain');
        res.write('X'.repeat(600 * 1024));
        res.write('Y'.repeat(700 * 1024));
        return res.end();
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookBaseUrl = `http://127.0.0.1:${hookServer.address().port}`;

  const origSender = QueueService.sender;
  const origStartSession = SessionManager.startSession.bind(SessionManager);
  const origReactToMessage = SessionManager.reactToMessage.bind(SessionManager);
  const origEditMessage = SessionManager.editMessage.bind(SessionManager);
  const origForwardMessage = SessionManager.forwardMessage.bind(SessionManager);
  const origRequestPairingCode = SessionManager.requestPairingCode.bind(SessionManager);
  const origSyncSessionHistory = SessionManager.syncSessionHistory.bind(SessionManager);

  const masterHeaders = {
    'X-API-Key': process.env.MASTER_API_KEY,
    'Content-Type': 'application/json',
  };

  try {
    loginLimiter.attempts?.clear();
    WebhookService.circuitState.clear();

    // Admin login cookie
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractCookie(adminLoginRes.headers.get('set-cookie'));
    const adminCookieHeaders = {
      Cookie: adminCookie,
      'Content-Type': 'application/json',
    };

    // Create two isolated test sessions with webhooks pointing at hookServer
    const createSessA = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({
        session_id: 'sess-p5-a',
        account_name: 'Unit Phase A',
        hourly_limit: 2,
        daily_limit: 100,
        webhook_url: `${hookBaseUrl}/hook-a`,
        webhook_secret: 'secret-alpha',
        autoStart: false,
      }),
    });
    assert.equal(createSessA.status, 201);
    const sessAData = await createSessA.json();
    assert.equal(sessAData.data.hourly_limit, 2);
    assert.equal(sessAData.data.webhook_secret_configured, true);

    const createSessB = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({
        session_id: 'sess-p5-b',
        account_name: 'Unit Phase B',
        autoStart: false,
      }),
    });
    assert.equal(createSessB.status, 201);

    // Clear webhook secret via PATCH + clear_webhook_secret
    const patchClearSecretRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a`, {
      method: 'PATCH',
      headers: adminCookieHeaders,
      body: JSON.stringify({ clear_webhook_secret: true, hourly_limit: 1 }),
    });
    assert.equal(patchClearSecretRes.status, 200);
    const patchedSessA = await patchClearSecretRes.json();
    assert.equal(patchedSessA.data.webhook_secret_configured, false);
    assert.equal(patchedSessA.data.hourly_limit, 1);

    // ---------------------------------------------------------
    // FASE 1 CHECKS: payload aliases, media headers, auto-reply size, OpenAPI
    // ---------------------------------------------------------
    const pngTiny = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );
    const storedPngA = mediaStore.storeBase64Media({
      base64: `data:image/png;base64,${pngTiny.toString('base64')}`,
      mimetype: 'image/png',
      filename: 'Laporan "Uji" (RSUD) 2026.png',
    });
    assert.ok(storedPngA?.mediaRef);
    const storedLogA = db.createMessageLog({
      session_id: 'sess-p5-a',
      direction: 'outbound',
      target_number: '628111111111',
      message_type: 'image',
      content: 'Lampiran',
      media_url: storedPngA.mediaRef,
      media_mime: 'image/png',
      media_name: 'Laporan "Uji" (RSUD) 2026.png',
      status: 'sent',
      wa_message_id: 'shared_wa_msg_001',
    });

    // RFC5987 Content-Disposition & Cache-Control: private
    const disp = mediaStore.buildContentDisposition('attachment', 'Laporan "Uji" (RSUD).pdf');
    assert.ok(disp.includes('attachment; filename='));
    assert.ok(disp.includes("filename*=UTF-8''"));

    const mediaRes = await fetch(`${baseUrl}/api/messages/media/${storedLogA.id}?download=1`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get('cache-control'), 'private, max-age=86400, immutable');
    assert.equal(mediaRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(String(mediaRes.headers.get('content-disposition') || '').includes("filename*=UTF-8''"));
    await mediaRes.arrayBuffer();

    // Auto-reply large JSON (>128KB but valid media) accepted cleanly
    const largeArPayload = {
      session_id: 'sess-p5-a',
      keyword: 'brosur_besar',
      reply_text: 'Terlampir brosur unit',
      mediaBase64: `data:image/png;base64,${pngTiny.toString('base64')}`,
      mimetype: 'image/png',
      filename: 'brosur.png',
      padding: 'P'.repeat(250 * 1024),
    };
    const arLargeRes = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify(largeArPayload),
    });
    assert.equal(arLargeRes.status, 201);
    const arCreated = await arLargeRes.json();
    assert.ok(arCreated.data.media_url.startsWith('local://'));

    // Alias checks: react (reaction), pairing-code (phoneNumber), sync-history (maxChats)
    let capturedReact = null;
    SessionManager.reactToMessage = async (sid, msgId, emoji) => {
      capturedReact = { sid, msgId, emoji };
      return { ok: true };
    };
    const reactAliasRes = await fetch(`${baseUrl}/api/messages/react`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ session_id: 'sess-p5-a', waMessageId: 'shared_wa_msg_001', reaction: '🙏' }),
    });
    assert.equal(reactAliasRes.status, 200);
    assert.deepEqual(capturedReact, { sid: 'sess-p5-a', msgId: 'shared_wa_msg_001', emoji: '🙏' });

    let capturedPairPhone = null;
    SessionManager.requestPairingCode = async (sid, phone) => {
      capturedPairPhone = { sid, phone };
      return { code: '1234-5678' };
    };
    const pairAliasRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a/pairing-code`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ phoneNumber: '6281234567890' }),
    });
    assert.equal(pairAliasRes.status, 200);
    assert.deepEqual(capturedPairPhone, { sid: 'sess-p5-a', phone: '6281234567890' });

    let capturedSyncOpts = null;
    SessionManager.syncSessionHistory = async (sid, opts) => {
      capturedSyncOpts = { sid, opts };
      return { syncedMessages: 0, chatsScanned: 0 };
    };
    const syncAliasRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a/sync-history`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ maxChats: 7 }),
    });
    assert.equal(syncAliasRes.status, 200);
    assert.equal(capturedSyncOpts.opts.chatLimit, 7);

    // OpenAPI parity checks
    const openapiRes = await fetch(`${baseUrl}/api/docs/openapi.json`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(openapiRes.status, 200);
    const spec = await openapiRes.json();
    assert.ok(spec.paths['/api/livez']);
    assert.ok(spec.paths['/api/readyz']);
    assert.ok(spec.paths['/api/auth/profile']);
    assert.ok(spec.paths['/api/messages/edit']);
    assert.ok(spec.paths['/api/messages/forward']);
    assert.ok(spec.paths['/api/sessions/{sessionId}/contacts/import-dry-run']);
    assert.ok(spec.paths['/api/sessions'].post.responses['201']);
    assert.ok(spec.paths['/api/messages/send'].post.responses['202']);

    // ---------------------------------------------------------
    // FASE 2 CHECKS: Scoped API keys, requireScope, demotion, IP check, OOM cap, CSV opt_out
    // ---------------------------------------------------------
    // Empty or invalid scopes rejected
    const emptyScopeRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ name: 'bad-empty', scopes: [] }),
    });
    assert.equal(emptyScopeRes.status, 400);

    const badScopeRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ name: 'bad-unknown', scopes: ['nonexistent:scope'] }),
    });
    assert.equal(badScopeRes.status, 400);

    // Admin creates a non-admin scoped API key (messages:read only) and tests requireScope on /api/users & /api/system/metrics
    const adminReadKeyRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ name: 'read-only-key', scopes: ['messages:read'] }),
    });
    assert.equal(adminReadKeyRes.status, 201);
    const adminReadKeySecret = (await adminReadKeyRes.json()).data.key;

    const usersForbiddenRes = await fetch(`${baseUrl}/api/users`, {
      headers: { 'X-API-Key': adminReadKeySecret },
    });
    assert.equal(usersForbiddenRes.status, 403);

    const metricsForbiddenRes = await fetch(`${baseUrl}/api/system/metrics`, {
      headers: { 'X-API-Key': adminReadKeySecret },
    });
    assert.equal(metricsForbiddenRes.status, 403);

    // Operator user tests: cannot request admin:* or *; loses access when demoted
    const opUserRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({
        username: 'op_phase5',
        full_name: 'Operator Phase 5',
        password: 'OpPassword123',
        role: 'admin',
        can_create_sessions: true,
        max_sessions: 3,
      }),
    });
    assert.equal(opUserRes.status, 201);
    const opUser = (await opUserRes.json()).data;

    const opLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_phase5', password: 'OpPassword123' }),
    });
    assert.equal(opLoginRes.status, 200);
    const opCookie = extractCookie(opLoginRes.headers.get('set-cookie'));

    // Operator (currently admin) creates key bound to sess-p5-a with IP allowlist
    const opIpKeyRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: { Cookie: opCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'op-ip-key',
        session_id: 'sess-p5-a',
        scopes: ['sessions:read', 'admin:users'],
        allowed_ips: '203.0.113.77',
      }),
    });
    assert.equal(opIpKeyRes.status, 201);
    const opIpSecret = (await opIpKeyRes.json()).data.key;

    // Wrong source IP blocked (127.0.0.1 != 203.0.113.77)
    const ipMismatchRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a`, {
      headers: { 'X-API-Key': opIpSecret },
    });
    assert.equal(ipMismatchRes.status, 401);

    // Operator (currently admin) creates an admin-scoped key without IP filter before demotion
    const opAdminKeyBeforeDemoteRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: { Cookie: opCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'op-admin-key', scopes: ['admin:users', 'sessions:read'] }),
    });
    assert.equal(opAdminKeyBeforeDemoteRes.status, 201);
    const opAdminKeySecret = (await opAdminKeyBeforeDemoteRes.json()).data.key;

    // Demote operator from admin -> user and confirm non-admin cannot mint admin:* key or use admin routes via existing key
    const demoteRes = await fetch(`${baseUrl}/api/users/${opUser.id}`, {
      method: 'PATCH',
      headers: adminCookieHeaders,
      body: JSON.stringify({ role: 'user' }),
    });
    assert.equal(demoteRes.status, 200);

    const demotedAdminKeyRes = await fetch(`${baseUrl}/api/users`, {
      headers: { 'X-API-Key': opAdminKeySecret },
    });
    assert.equal(demotedAdminKeyRes.status, 403);

    // Assign sess-p5-a to opUser as owner, create a non-IP key, and check non-admin cannot mint admin:system or *
    await fetch(`${baseUrl}/api/sessions/sess-p5-a/access`, {
      method: 'PUT',
      headers: adminCookieHeaders,
      body: JSON.stringify({ user_id: opUser.id, permission: 'owner' }),
    });
    const opReloginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_phase5', password: 'OpPassword123' }),
    });
    const opUserCookie = extractCookie(opReloginRes.headers.get('set-cookie'));

    const escalateScopeRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: { Cookie: opUserCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'bad-esc', session_id: 'sess-p5-a', scopes: ['admin:system'] }),
    });
    assert.equal(escalateScopeRes.status, 403);

    // WebhookService streaming response OOM cap (>1MB aborted cleanly)
    webhookMode = 'huge';
    const hugeHookRes = await WebhookService.dispatch(
      { session_id: 'sess-p5-a', webhook_url: `${hookBaseUrl}/huge` },
      'session.status',
      { ping: 1 },
      { retries: 0, bypassCircuitBreaker: true }
    );
    assert.equal(hugeHookRes.delivered, true);
    assert.equal(hugeHookRes.success, true);
    assert.ok(String(hugeHookRes.responseSnippet || '').length <= 300);
    webhookMode = 'ok';

    // CSV import: BOM + multiline quoted notes + preserve existing is_opted_out when omitted
    db.upsertSessionContact({
      session_id: 'sess-p5-a',
      phone_number: '628155550001',
      name: 'Opted Lama',
      is_opted_out: true,
    });
    const bomMultilineCsv =
      '\uFEFFnomor;nama;notes;opt_out\n08155550002;"Pasien Multi\nBaris";"Catatan;Penting";ya\n';
    const importBomRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a/contacts/import`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ csvText: bomMultilineCsv }),
    });
    assert.equal(importBomRes.status, 201);
    const importNoOptColumnRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a/contacts/import`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ csvText: 'nomor,nama\n628155550001,Opted Diupdate Nama' }),
    });
    assert.equal(importNoOptColumnRes.status, 201);
    const cOptPreserved = db.listSessionContacts('sess-p5-a', { q: '628155550001' }).rows[0];
    assert.equal(cOptPreserved.name, 'Opted Diupdate Nama');
    assert.equal(cOptPreserved.is_opted_out, true);
    const cMulti = db.listSessionContacts('sess-p5-a', { q: '628155550002' }).rows[0];
    assert.equal(cMulti.name, 'Pasien Multi\nBaris');
    assert.equal(cMulti.notes, 'Catatan;Penting');

    // ---------------------------------------------------------
    // FASE 3 CHECKS: Session-scoped WA dedup + Hourly Limit Warmup Deferral
    // ---------------------------------------------------------
    const storedLogB = db.createMessageLog({
      session_id: 'sess-p5-b',
      direction: 'inbound',
      target_number: '628222222222',
      message_type: 'text',
      content: 'Same WA ID on session B',
      status: 'received',
      wa_message_id: 'shared_wa_msg_001',
    });
    assert.notEqual(storedLogA.id, storedLogB.id);
    assert.equal(db.getMessageLogByWaId('shared_wa_msg_001', 'sess-p5-a').id, storedLogA.id);
    assert.equal(db.getMessageLogByWaId('shared_wa_msg_001', 'sess-p5-b').id, storedLogB.id);

    // QueueService hourly_limit=2 check via _executeJob (1 sent earlier -> 2nd allowed -> 3rd deferred) + message.sent webhook
    await fetch(`${baseUrl}/api/sessions/sess-p5-a`, {
      method: 'PATCH',
      headers: adminCookieHeaders,
      body: JSON.stringify({ hourly_limit: 2 }),
    });
    const hooksBeforeSend = receivedHooks.length;
    QueueService.sender = async () => ({ waMessageId: 'wa_sent_hourly_1' });
    const sentLogPending = db.createMessageLog({
      session_id: 'sess-p5-a',
      direction: 'outbound',
      target_number: '628111111111',
      content: 'Within hour cap',
      status: 'queued',
    });
    const execOk = await QueueService._executeJob('sess-p5-a', {
      to: '628111111111',
      message: 'Within hour cap',
      logId: sentLogPending.id,
      delayMs: 0,
    });
    assert.equal(execOk.waMessageId, 'wa_sent_hourly_1');
    await new Promise((resolve) => setTimeout(resolve, 60));
    const sentHooks = receivedHooks.slice(hooksBeforeSend).filter((h) => h.event === 'message.sent');
    assert.ok(sentHooks.some((h) => h.body?.data?.logId === sentLogPending.id));
    // Now storedLogA + execOk = 2 outbound logs in this hour -> next job triggers deferredByHourlyCap!
    const execDeferred = await QueueService._executeJob('sess-p5-a', {
      to: '628111111111',
      message: 'Over hour cap',
      logId: db.createMessageLog({
        session_id: 'sess-p5-a',
        direction: 'outbound',
        target_number: '628111111111',
        content: 'Over hour cap',
        status: 'queued',
      }).id,
      delayMs: 0,
    });
    assert.equal(execDeferred.deferredByHourlyCap, true);
    assert.equal(execDeferred.hourlyLimit, 2);

    // ---------------------------------------------------------
    // FASE 4 CHECKS: Media ref lookup, CSV stream abort cursor cleanup, Backup mutex, /livez /readyz, deleteSession orphan cleanup
    // ---------------------------------------------------------
    assert.equal(db.isLocalMediaRefReferencedAnywhere(storedPngA.mediaRef), true);
    assert.equal(db.isLocalMediaRefReferencedAnywhere('local://missing-file.png'), false);

    // Concurrent backupDatabase mutex
    const bk1 = path.join(tmpDir, 'bk1.db');
    const bk2 = path.join(tmpDir, 'bk2.db');
    await Promise.all([db.backupDatabase(bk1), db.backupDatabase(bk2)]);
    assert.ok(fs.existsSync(bk1));
    assert.ok(fs.existsSync(bk2));

    // CSV streaming early abort closes SQLite cursor cleanly
    let iteratorClosed = false;
    const mockRes = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    mockRes.setHeader = () => {};
    const fakeIter = {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        mockRes.destroy();
        return { value: { a: '1' }, done: false };
      },
      return() {
        iteratorClosed = true;
        return { value: undefined, done: true };
      },
    };
    await streamCsvExport(mockRes, {
      iterator: fakeIter,
      headerLine: 'a\r\n',
      batchSize: 1,
      formatBatch: (b) => b.map((r) => r.a),
    });
    assert.equal(iteratorClosed, true);

    // /livez & /readyz
    const livezRes = await fetch(`${baseUrl}/api/livez`);
    assert.equal(livezRes.status, 200);
    assert.equal((await livezRes.json()).status, 'alive');

    const readyzRes = await fetch(`${baseUrl}/api/readyz`);
    assert.equal(readyzRes.status, 200);
    const readyzData = await readyzRes.json();
    assert.equal(readyzData.db, 'ok');

    // deleteSession removes exclusive local media of sess-p5-b while preserving nothing referenced elsewhere
    const pngExclusive = Buffer.concat([pngTiny, Buffer.from('unique-sess-b')]);
    const exclusivePng = mediaStore.storeBase64Media({
      base64: `data:image/png;base64,${pngExclusive.toString('base64')}`,
      mimetype: 'image/png',
      filename: 'exclusive-delete-test.png',
    });
    db.createMessageLog({
      session_id: 'sess-p5-b',
      direction: 'outbound',
      target_number: '628333333333',
      message_type: 'image',
      content: 'Excl',
      media_url: exclusivePng.mediaRef,
      status: 'sent',
    });
    const absExclusivePath = mediaStore.resolveLocalMediaPath(exclusivePng.mediaRef);
    assert.ok(fs.existsSync(absExclusivePath));
    await SessionManager.deleteSession('sess-p5-b');
    assert.equal(mediaStore.resolveLocalMediaPath(exclusivePng.mediaRef), null);
    assert.equal(fs.existsSync(absExclusivePath), false);

    // ---------------------------------------------------------
    // FASE 5 CHECKS: Edit/Forward, Dry-run, Profile Name, Webhook CB + Retry, Metrics & UI A11y
    // ---------------------------------------------------------
    // Edit & Forward endpoints + Audit logs
    let capturedEdit = null;
    let capturedForward = null;
    SessionManager.editMessage = async (sid, waId, content) => {
      capturedEdit = { sid, waId, content };
      return { waMessageId: waId, content, editedAt: new Date().toISOString() };
    };
    SessionManager.forwardMessage = async (sid, waId, to) => {
      capturedForward = { sid, waId, to };
      return { waMessageId: 'fwd_001', to };
    };
    const editMsgRes = await fetch(`${baseUrl}/api/messages/edit`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ session_id: 'sess-p5-a', waMessageId: 'shared_wa_msg_001', content: 'Teks Baru' }),
    });
    assert.equal(editMsgRes.status, 200);
    assert.deepEqual(capturedEdit, { sid: 'sess-p5-a', waId: 'shared_wa_msg_001', content: 'Teks Baru' });

    const fwdMsgRes = await fetch(`${baseUrl}/api/messages/forward`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({ session_id: 'sess-p5-a', waMessageId: 'shared_wa_msg_001', to: '628999999999' }),
    });
    assert.equal(fwdMsgRes.status, 200);
    assert.deepEqual(capturedForward, { sid: 'sess-p5-a', waId: 'shared_wa_msg_001', to: '628999999999' });

    // Contacts CSV Dry-Run doesn't mutate DB
    const countBeforeDry = db.listSessionContacts('sess-p5-a', {}).total;
    const dryRunRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a/contacts/import-dry-run`, {
      method: 'POST',
      headers: adminCookieHeaders,
      body: JSON.stringify({
        csvText: 'nomor,nama,poli\n628777777001,Dry Baru,Gigi\n628777777001,Dry Duplikat,Gigi\n123,InvalidPendek,Umum',
      }),
    });
    assert.equal(dryRunRes.status, 200);
    const dryData = (await dryRunRes.json()).data;
    assert.equal(dryData.totalRows, 3);
    assert.equal(dryData.validCount, 1);
    assert.equal(dryData.duplicateCount, 1);
    assert.equal(dryData.invalidCount, 1);
    assert.equal(db.listSessionContacts('sess-p5-a', {}).total, countBeforeDry);

    // Operator Profile full_name update
    const patchProfileBadRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: { Cookie: opUserCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'A' }),
    });
    assert.equal(patchProfileBadRes.status, 400);

    const patchProfileRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: { Cookie: opUserCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'Petugas Poli Baru' }),
    });
    assert.equal(patchProfileRes.status, 200);
    assert.equal((await patchProfileRes.json()).data.full_name, 'Petugas Poli Baru');

    // Webhook Circuit Breaker open -> skip -> bypass on retry + /metrics gauge
    webhookMode = 'fail';
    const sessRowA = db.getSessionById('sess-p5-a');
    await WebhookService.dispatch(sessRowA, 'message.sent', { test: 1 }, { retries: 0 });
    await WebhookService.dispatch(sessRowA, 'message.sent', { test: 2 }, { retries: 0 });
    const blockedRes = await WebhookService.dispatch(sessRowA, 'message.sent', { test: 3 }, { retries: 0 });
    assert.equal(blockedRes.skipped, true);
    assert.equal(blockedRes.reason, 'circuit_open');

    const promMetricsRes = await fetch(`${baseUrl}/metrics`, { headers: masterHeaders });
    assert.equal(promMetricsRes.status, 200);
    const promText = await promMetricsRes.text();
    assert.ok(promText.includes('wa_gateway_webhooks_circuit_open 1'));

    // Find failed webhook log, change session URL to prove retry uses historical log.target_url (/hook-a), then retry cleanly!
    const failedHookLogs = db.listWebhookLogs({ session_id: 'sess-p5-a', limit: 10 });
    const failedLog = failedHookLogs.find((l) => !l.success);
    assert.ok(failedLog);
    await fetch(`${baseUrl}/api/sessions/sess-p5-a`, {
      method: 'PATCH',
      headers: adminCookieHeaders,
      body: JSON.stringify({ webhook_url: `${hookBaseUrl}/hook-b` }),
    });
    webhookMode = 'ok';
    const hooksBeforeRetry = receivedHooks.length;
    const retryHookRes = await fetch(`${baseUrl}/api/sessions/sess-p5-a/webhook-logs/${failedLog.id}/retry`, {
      method: 'POST',
      headers: adminCookieHeaders,
    });
    assert.equal(retryHookRes.status, 200);
    assert.equal(WebhookService.getMetrics().openCircuits, 0);
    assert.ok(receivedHooks.slice(hooksBeforeRetry).some((h) => h.url === '/hook-a'));

    // Frontend HTML/JS ARIA & Step 5D controls structural checks
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const tabMatches = [...indexHtml.matchAll(/role="tab"[^>]*>/g)];
    assert.ok(tabMatches.length >= 25);
    for (const m of tabMatches) {
      const ctrlMatch = m[0].match(/aria-controls="([^"]+)"/);
      assert.ok(ctrlMatch, `Missing aria-controls on tab: ${m[0]}`);
      const targetId = ctrlMatch[1];
      const panelRe = new RegExp(`id="${targetId}"[^>]*role="tabpanel"|role="tabpanel"[^>]*id="${targetId}"`);
      assert.ok(panelRe.test(indexHtml), `Missing role="tabpanel" for id="${targetId}"`);
    }
    for (const reqId of [
      'inputHourlyLimit',
      'checkClearWebhookSecret',
      'btnDryRunContactImport',
      'contactDryRunResultBox',
      'btnDownloadCampCsvSample',
      'campCsvPreviewBox',
      'btnInboxScrollBottom',
      'profileEditNameForm',
      'inputProfileFullName',
    ]) {
      assert.ok(indexHtml.includes(`id="${reqId}"`), `Missing #${reqId} in public/index.html`);
    }
    assert.ok(indexHtml.includes('value="contacts:read"'));
    assert.ok(indexHtml.includes('value="automation:read"'));
    assert.ok(indexHtml.includes('value="poll.vote"'));
    assert.ok(indexHtml.includes('value="contact.opted_out"'));

    // Production hardening: default 7-day JWT TTL, placeholder fail-fast, & HTTP 500 sanitization
    assert.equal(AuthService.TOKEN_TTL_SECONDS, 604800);
    const prevNodeEnv = process.env.NODE_ENV;
    const prevMasterKeyEnv = process.env.MASTER_API_KEY;
    const prevJwtEnv = process.env.AUTH_TOKEN_SECRET;
    const prevLogDirEnv = process.env.LOG_DIR;
    try {
      process.env.NODE_ENV = 'production';
      process.env.LOG_DIR = path.join(tmpDir, 'logs');
      process.env.MASTER_API_KEY = 'change-this-master-api-key';
      process.env.AUTH_TOKEN_SECRET = 'change-this-jwt';
      assert.throws(() => AuthService.warnMissingAuthSecrets(), { code: 'ERR_INSECURE_PRODUCTION_SECRET' });

      let capturedJson = null;
      const mockErrRes = {
        headersSent: false,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(body) {
          capturedJson = body;
          return this;
        },
      };
      sendServerError(mockErrRes, new Error('SQLITE_ERROR: near secret_column'));
      assert.equal(mockErrRes.statusCode, 500);
      assert.equal(capturedJson.error, 'Terjadi kesalahan internal server');
      assert.equal(capturedJson.error.includes('SQLITE_ERROR'), false);
    } finally {
      await flushFileLogs();
      process.env.NODE_ENV = prevNodeEnv;
      process.env.MASTER_API_KEY = prevMasterKeyEnv;
      process.env.AUTH_TOKEN_SECRET = prevJwtEnv;
      if (prevLogDirEnv === undefined) delete process.env.LOG_DIR;
      else process.env.LOG_DIR = prevLogDirEnv;
    }

    // /api/readyz returns 503 when database is closed
    db.closeDb();
    const readyzClosedRes = await fetch(`${baseUrl}/api/readyz`);
    assert.equal(readyzClosedRes.status, 503);
    assert.equal((await readyzClosedRes.json()).status, 'not_ready');
  } finally {
    if (prevMediaPath === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaPath;
    if (prevCbThreshold === undefined) delete process.env.WEBHOOK_CB_THRESHOLD;
    else process.env.WEBHOOK_CB_THRESHOLD = prevCbThreshold;
    if (prevCbCooldown === undefined) delete process.env.WEBHOOK_CB_COOLDOWN_MS;
    else process.env.WEBHOOK_CB_COOLDOWN_MS = prevCbCooldown;
    if (prevBlockPrivateWebhooks === undefined) delete process.env.BLOCK_PRIVATE_WEBHOOKS;
    else process.env.BLOCK_PRIVATE_WEBHOOKS = prevBlockPrivateWebhooks;

    QueueService.sender = origSender;
    SessionManager.startSession = origStartSession;
    SessionManager.reactToMessage = origReactToMessage;
    SessionManager.editMessage = origEditMessage;
    SessionManager.forwardMessage = origForwardMessage;
    SessionManager.requestPairingCode = origRequestPairingCode;
    SessionManager.syncSessionHistory = origSyncSessionHistory;
    SessionManager.clients.clear();
    SessionManager.states.clear();

    await QueueService.shutdown();
    await new Promise((resolve) => hookServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
