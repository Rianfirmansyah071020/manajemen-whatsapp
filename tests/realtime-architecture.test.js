'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const puppeteer = require('puppeteer');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'rt-arch-master-key';
process.env.AUTH_TOKEN_SECRET = 'rt-arch-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';
process.env.COOKIE_SECURE = 'false';

const db = require('../src/config/db');
const RealtimeBus = require('../src/services/RealtimeBus');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const FlowEngineService = require('../src/services/FlowEngineService');
const WebhookService = require('../src/services/WebhookService');
const { loginLimiter } = require('../src/controllers/authController');
const { resolveExecutablePath } = require('../src/services/drivers/WwebjsDriver');
const { createApp } = require('../src/app');

const WORKSPACE_ROOT = path.resolve(__dirname, '..');

function connectRawSocket(baseUrl, { token = '', apiKey = '', cookie = '' } = {}) {
  return new Promise((resolve, reject) => {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
    const ws = cookie ? new WebSocket(wsUrl, { headers: { Cookie: cookie } }) : new WebSocket(wsUrl);
    const events = [];
    const waiters = [];
    const timer = setTimeout(() => reject(new Error('Socket connect timeout')), 5000);

    const notifyWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        const match = events.find((item, idx) => idx >= w.fromIndex && w.predicate(item));
        if (match) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(match);
        }
      }
    };

    ws.addEventListener('message', (ev) => {
      const msg = String(ev.data || '');
      if (msg.startsWith('0')) {
        const authPayload = {};
        if (token) authPayload.token = token;
        if (apiKey) authPayload.apiKey = apiKey;
        ws.send('40' + JSON.stringify(authPayload));
      } else if (msg.startsWith('40')) {
        clearTimeout(timer);
        resolve({
          ws,
          events,
          waitForEvent: (predicate, label = 'event', timeoutMs = 4000, fromIndex = 0) => {
            const existing = events.find((item, idx) => idx >= fromIndex && predicate(item));
            if (existing) return Promise.resolve(existing);
            return new Promise((resWait, rejWait) => {
              const t = setTimeout(() => {
                const idx = waiters.findIndex((x) => x.resolve === resWait);
                if (idx >= 0) waiters.splice(idx, 1);
                rejWait(
                  new Error(
                    `Timed out waiting for [${label}] (seen ${events.length}: ${events.map((e) => e.evt).join(', ')})`
                  )
                );
              }, timeoutMs);
              waiters.push({ predicate, resolve: resWait, timer: t, fromIndex });
            });
          },
          emit: (eventName, payload) => ws.send('42' + JSON.stringify([eventName, payload])),
          close: () => {
            waiters.forEach((w) => clearTimeout(w.timer));
            ws.close();
          },
        });
      } else if (msg === '2') {
        ws.send('3');
      } else if (msg.startsWith('42')) {
        try {
          const [evt, data] = JSON.parse(msg.slice(2));
          events.push({ evt, data });
          notifyWaiters();
        } catch {}
      }
    });

    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

async function apiJson(baseUrl, urlPath, { method = 'GET', body = undefined, headers = {}, cookie = '' } = {}) {
  const finalHeaders = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
    ...headers,
  };
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: finalHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, ok: res.ok, json, text, headers: res.headers };
}

function assertNoSensitiveSecrets(obj, label) {
  const text = JSON.stringify(obj || {});
  const forbiddenKeys = [
    '"api_key"',
    '"api_key_hash"',
    '"webhook_secret"',
    '"driver_config_enc"',
    '"password_hash"',
    '"totp_secret_enc"',
    '"totp_recovery_codes_json"',
    '"token_version"',
    '"key_hash"',
    '"cloudAccessToken"',
    '"cloudVerifyToken"',
    '"cloudAppSecret"',
    '"admin_alert_webhook_secret"',
    '"admin_alert_webhook_url"',
    '"ai_fallback_webhook_url"',
    '"admin_alert_wa_number"',
    '"context_json"',
  ];
  for (const needle of forbiddenKeys) {
    assert.equal(text.includes(needle), false, `${label} leaked sensitive field ${needle}: ${text}`);
  }
}

test('1. RealtimeBus Unit: redaction, room resolution, audit coalesce & metrics throttling', async () => {
  const raw = {
    session_id: 's1',
    api_key: 'wa_sk_secret123',
    api_key_hash: 'hash_val',
    webhook_secret: 'wh_sec_123',
    driver_config_enc: 'enc_blob',
    password_hash: 'argon2hash',
    totp_secret_enc: 'totp_enc',
    token_version: 9,
    http: { headers: { Authorization: 'Bearer secret' }, timeoutMs: 5000 },
    nested: { secret: 'ep_secret', target_url: 'https://internal.local/hook', id: 42 },
  };
  const safe = RealtimeBus.sanitizePayload(raw);
  assert.equal(safe.session_id, 's1');
  assert.equal(safe.webhook_secret_configured, true);
  assert.equal(safe.nested.secret_configured, true);
  assert.equal(safe.http.timeoutMs, 5000);
  assert.equal(safe.http.headers, undefined);
  assert.equal('driver_config' in safe, false, 'Must preserve driver_config === undefined when absent');
  assertNoSensitiveSecrets(safe, 'sanitizePayload');

  const safeWithDriver = RealtimeBus.sanitizePayload({
    session_id: 's2',
    driver_config: { cloudPhoneNumberId: '123', cloudAccessToken: 'tok_raw' },
  });
  assert.equal(safeWithDriver.driver_config.cloudPhoneNumberId, '123');
  assert.equal(safeWithDriver.driver_config.cloud_access_token_configured, true);
  assert.equal(safeWithDriver.driver_config.cloudAccessToken, undefined);

  const safeCfg = RealtimeBus.redactSettingsForSocket({
    allow_public_registration: true,
    admin_alert_webhook_url: 'https://secret.local/alert',
    admin_alert_webhook_secret: 'top_secret',
    ai_fallback_webhook_url: 'https://ai.local/hook',
    admin_alert_wa_number: '628111222333',
  });
  assert.equal(safeCfg.allow_public_registration, true);
  assert.equal(safeCfg.admin_alert_webhook_url_configured, true);
  assert.equal(safeCfg.admin_alert_webhook_secret_configured, true);
  assert.equal(safeCfg.ai_fallback_webhook_url_configured, true);
  assert.equal(safeCfg.admin_alert_wa_number_configured, true);
  assertNoSensitiveSecrets(safeCfg, 'redactSettingsForSocket');

  assert.deepEqual(RealtimeBus.resolveEmitTargets('audit:logged', {}, { scope: 'master' }), {
    rooms: ['master'],
    broadcastAll: false,
  });
  assert.deepEqual(RealtimeBus.resolveEmitTargets('inbox:read_updated', { userId: 7 }, { scope: 'user', userId: 7 }), {
    rooms: ['user:7'],
    broadcastAll: false,
  });
  assert.deepEqual(
    RealtimeBus.resolveEmitTargets('apikeys:changed', {}, { scope: 'user', userId: 7, includeMaster: true }),
    { rooms: ['master', 'user:7'], broadcastAll: false }
  );
  assert.deepEqual(
    RealtimeBus.resolveEmitTargets('message:status', { session_id: 's1' }, { scope: 'session', sessionId: 's1' }),
    { rooms: ['master', 'session:s1'], broadcastAll: false }
  );
  assert.deepEqual(RealtimeBus.resolveEmitTargets('settings:changed', {}, { scope: 'all' }), {
    rooms: [],
    broadcastAll: true,
  });

  const emitted = [];
  const pub = (ev, payload, meta) => emitted.push({ ev, payload, meta });
  RealtimeBus.resetTimers();
  RealtimeBus.setPublisher(pub, { roleFn: () => 'all' });
  try {
    RealtimeBus.scheduleAuditEmit({ id: 1, action: 'test.1' }, { minIntervalMs: 160 });
    RealtimeBus.scheduleAuditEmit({ id: 2, action: 'test.2' }, { minIntervalMs: 160 });
    RealtimeBus.scheduleAuditEmit({ id: 3, action: 'test.3' }, { minIntervalMs: 160 });
    await new Promise((r) => setTimeout(r, 240));
    const audits = emitted.filter((x) => x.ev === 'audit:logged');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].payload.count, 3);
    assert.equal(audits[0].payload.latest.id, 3);
    assert.deepEqual(audits[0].meta.rooms, ['master']);
  } finally {
    RealtimeBus.clearPublisherIfMatch(pub);
    RealtimeBus.resetTimers();
  }
});

test('2. Split Worker + API Redis Pub/Sub Bridge: .to(room).emit & publishWorkerCommand forwarding', () => {
  const script = `
    const assert = require('node:assert/strict');
    const EventEmitter = require('node:events');
    const path = require('node:path');

    const bus = new EventEmitter();
    const published = [];
    const makeRedisClient = () => {
      const ee = new EventEmitter();
      const subs = new Set();
      ee.subscribe = async (...channels) => {
        channels.forEach((c) => {
          if (subs.has(c)) return;
          subs.add(c);
          bus.on(c, (raw) => ee.emit('message', c, raw));
        });
      };
      ee.publish = async (channel, raw) => {
        published.push({ channel, msg: JSON.parse(raw) });
        bus.emit(channel, raw);
        return 1;
      };
      ee.quit = async () => {};
      ee.disconnect = () => {};
      return ee;
    };
    const sharedCmd = makeRedisClient();
    const redisPath = require.resolve(path.join(process.cwd(), 'src/config/redis.js'));
    require.cache[redisPath] = {
      id: redisPath,
      filename: redisPath,
      loaded: true,
      exports: {
        initRedis: async () => ({ available: true, reason: 'mock' }),
        isRedisAvailable: () => true,
        getRedisStatus: () => ({ available: true, reason: 'mock' }),
        createBullMQConnection: () => makeRedisClient(),
        getSharedCommandClient: () => sharedCmd,
        pingRedis: async () => true,
        closeRedis: async () => {},
      },
    };

    const RealtimeBus = require(path.join(process.cwd(), 'src/services/RealtimeBus.js'));
    const SessionManager = require(path.join(process.cwd(), 'src/services/SessionManager.js'));
    const { attachRedisPubSubBridge } = require(path.join(process.cwd(), 'src/app.js'));

    const workerCalls = [];
    SessionManager.startSession = async (id) => { workerCalls.push(['start', id]); };
    SessionManager.stopSession = async (id) => { workerCalls.push(['stop', id]); return true; };
    SessionManager.logoutSession = async (id) => { workerCalls.push(['logout', id]); return true; };
    SessionManager.deleteSession = async (id) => { workerCalls.push(['delete', id]); return true; };

    const apiBridgeEmits = [];
    const mockIoBridge = {
      emit: (ev, payload, opts) => apiBridgeEmits.push({ ev, payload, opts }),
      disconnectUserSockets: () => {},
      disconnectUserSocketsByJti: () => {},
      disconnectOtherUserSockets: () => {},
      disconnectSessionKeySockets: () => {},
      disconnectApiKeySockets: () => {},
      syncUserRooms: () => {},
    };

    const apiBridge = attachRedisPubSubBridge({ ioBridge: mockIoBridge, role: 'api' });
    const workerBridge = attachRedisPubSubBridge({ ioBridge: null, role: 'worker' });

    // Worker uses .to(room).emit and chained .to(r1).to(r2).emit as well as RealtimeBus.emitRealtime
    SessionManager.io.to('session:s1').emit('message:status', { id: 10, session_id: 's1', api_key: 'LEAK' });
    SessionManager.io.to('user:9').to('session:s2').emit('inbox:read_updated', { session_id: 's2', peer: '6281@c.us', userId: 9 });
    RealtimeBus.emitRealtime('campaign:updated', { id: 5, session_id: 's1', status: 'running' }, { scope: 'session', sessionId: 's1' });
    RealtimeBus.emitRealtime('users:changed', { action: 'created', password_hash: 'LEAK' }, { scope: 'master' });

    assert.equal(apiBridgeEmits.length, 4);
    assert.deepEqual(apiBridgeEmits[0].opts.rooms, ['session:s1']);
    assert.equal(apiBridgeEmits[0].payload.api_key, undefined);
    assert.deepEqual(apiBridgeEmits[1].opts.rooms, ['user:9', 'session:s2']);
    assert.deepEqual(apiBridgeEmits[2].opts.rooms, ['master', 'session:s1']);
    assert.deepEqual(apiBridgeEmits[3].opts.rooms, ['master']);
    assert.equal(apiBridgeEmits[3].payload.password_hash, undefined);

    apiBridge.publishWorkerCommand('session:start_request', { sessionId: 's1' });
    apiBridge.publishWorkerCommand('session:stop_request', { sessionId: 's1' });
    apiBridge.publishWorkerCommand('session:logout_request', { sessionId: 's1' });
    apiBridge.publishWorkerCommand('session:delete_request', { sessionId: 's1' });

    setImmediate(async () => {
      assert.deepEqual(workerCalls, [
        ['start', 's1'],
        ['stop', 's1'],
        ['logout', 's1'],
        ['delete', 's1'],
      ]);
      await apiBridge.close();
      await workerBridge.close();
      console.log('MOCK_REDIS_BRIDGE_OK');
    });
  `;
  const stdout = execFileSync(process.execPath, ['-e', script], {
    cwd: WORKSPACE_ROOT,
    env: { ...process.env, REDIS_ENABLED: 'true', GATEWAY_ROLE: 'api' },
    encoding: 'utf8',
  });
  assert.match(stdout, /MOCK_REDIS_BRIDGE_OK/);
});

test('3. Full RBAC Realtime Lifecycle + API-role Worker Commands + Browser E2E Verification', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-rt-arch-'));
  const dbPath = path.join(tmpDir, 'rt-arch.db');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origStop = SessionManager.stopSession.bind(SessionManager);
  const origLogout = SessionManager.logoutSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  const origSendMessage = SessionManager.sendMessage.bind(SessionManager);
  const origValidateUrl = WebhookService.validateResolvedUrl.bind(WebhookService);
  const origFetchSsrf = WebhookService._fetchBufferWithSsrfGuard.bind(WebhookService);
  const origDispatchWebhook = WebhookService.dispatch.bind(WebhookService);
  const origGatewayRole = process.env.GATEWAY_ROLE;

  let server = null;
  let app = null;
  let adminSock = null;
  let op1Sock = null;
  let op2Sock = null;
  let browser = null;

  try {
    process.env.GATEWAY_ROLE = 'all';
    const createdApp = await createApp({ dbPath, restoreSessions: false, startScheduler: false });
    app = createdApp.app;
    server = createdApp.server;

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Mock SessionManager transport methods so tests run deterministically without Chrome/Baileys
    SessionManager.startSession = async (id) => ({ session_id: id, status: 'connected' });
    SessionManager.stopSession = async () => true;
    SessionManager.logoutSession = async () => true;
    SessionManager.deleteSession = async () => true;
    SessionManager.sendMessage = async (sessionId, to, opts = {}) => {
      if (opts.logId) {
        const updated = db.updateMessageLogStatus(opts.logId, {
          status: 'sent',
          wa_message_id: `wa_mock_${opts.logId}`,
        });
        if (updated) RealtimeBus.emitRealtime('message:status', updated, { scope: 'session', sessionId });
      }
      return { id: `wa_mock_${opts.logId || 1}`, wa_message_id: `wa_mock_${opts.logId || 1}` };
    };
    WebhookService.validateResolvedUrl = async (url) => ({ ok: true, resolvedIp: '93.184.216.34', url });
    WebhookService._fetchBufferWithSsrfGuard = async (url) => ({
      buffer: Buffer.from('%PDF-1.4\n%mock-pdf\n'),
      mimetype: 'application/pdf',
      filename: 'Resume Medis Uji.pdf',
      url,
    });
    WebhookService.dispatch = async (session, eventName, payload) => {
      WebhookService._recordWebhookLog({
        session_id: session.session_id,
        event: eventName,
        target_url: 'https://private-hospital.local/hook',
        payload_json: JSON.stringify(payload || {}),
        status: 'success',
        http_status: 200,
        attempt: 1,
        max_attempts: 3,
      });
      return { delivered: true };
    };

    // Login as admin
    const adminLogin = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password: 'admin12345' },
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookie(adminLogin.headers.get('set-cookie'));
    assert.ok(adminCookie);

    // Create two sessions rt-s1, rt-s2 (autoStart: false)
    const createS1 = await apiJson(baseUrl, '/api/sessions', {
      method: 'POST',
      cookie: adminCookie,
      body: { session_id: 'rt-s1', account_name: 'Sesi Realtime 1', autoStart: false, webhook_secret: 'sec-s1' },
    });
    assert.equal(createS1.status, 201, createS1.text);
    const s1Key = createS1.json.data.api_key;
    db.updateSessionStatus('rt-s1', 'connected', { phone_number: '62811100001' });
    SessionManager.clients.set('rt-s1', { sendMessage: async () => ({ id: { _serialized: 'wa_s1_1' } }) });
    SessionManager.states.set('rt-s1', { status: 'connected', phoneNumber: '62811100001' });

    const createS2 = await apiJson(baseUrl, '/api/sessions', {
      method: 'POST',
      cookie: adminCookie,
      body: { session_id: 'rt-s2', account_name: 'Sesi Realtime 2', autoStart: false, webhook_secret: 'sec-s2' },
    });
    assert.equal(createS2.status, 201, createS2.text);
    db.updateSessionStatus('rt-s2', 'connected', { phone_number: '62811100002' });
    SessionManager.clients.set('rt-s2', { sendMessage: async () => ({ id: { _serialized: 'wa_s2_1' } }) });
    SessionManager.states.set('rt-s2', { status: 'connected', phoneNumber: '62811100002' });

    // Create operator users op1 (rt-s1 only) and op2 (rt-s2 only)
    const op1Res = await apiJson(baseUrl, '/api/users', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        username: 'op1',
        full_name: 'Operator Satu',
        password: 'password123',
        role: 'user',
        session_assignments: [{ session_id: 'rt-s1', permission: 'owner' }],
      },
    });
    assert.equal(op1Res.status, 201, op1Res.text);
    const op1Id = op1Res.json.data.id;

    const op2Res = await apiJson(baseUrl, '/api/users', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        username: 'op2',
        full_name: 'Operator Dua',
        password: 'password123',
        role: 'user',
        session_assignments: [{ session_id: 'rt-s2', permission: 'operator' }],
      },
    });
    assert.equal(op2Res.status, 201, op2Res.text);

    const op1Login = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'op1', password: 'password123' },
    });
    assert.equal(op1Login.status, 200, op1Login.text);
    const op1Cookie = extractCookie(op1Login.headers.get('set-cookie'));
    assert.ok(op1Cookie);

    const op2Login = await apiJson(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { username: 'op2', password: 'password123' },
    });
    assert.equal(op2Login.status, 200, op2Login.text);
    const op2Cookie = extractCookie(op2Login.headers.get('set-cookie'));
    assert.ok(op2Cookie);

    adminSock = await connectRawSocket(baseUrl, { cookie: adminCookie });
    op1Sock = await connectRawSocket(baseUrl, { cookie: op1Cookie });
    op2Sock = await connectRawSocket(baseUrl, { cookie: op2Cookie });

    // --- A. Session Created / Updated / Deleted & API-mode Worker Commands ---
    const workerCmds = [];
    app.set('publishWorkerCommand', (cmd, data) => workerCmds.push({ cmd, data }));
    process.env.GATEWAY_ROLE = 'api';

    const s3Create = await apiJson(baseUrl, '/api/sessions', {
      method: 'POST',
      cookie: adminCookie,
      body: { session_id: 'rt-s3', account_name: 'Sesi Realtime 3', autoStart: true, webhook_secret: 'secret-s3' },
    });
    assert.equal(s3Create.status, 201, s3Create.text);
    const s3Ev = await adminSock.waitForEvent(
      (e) => e.evt === 'session:created' && e.data?.session_id === 'rt-s3',
      'session:created s3'
    );
    assertNoSensitiveSecrets(s3Ev.data, 'session:created');
    assert.equal(s3Ev.data.webhook_secret_configured, true);
    assert.ok(workerCmds.some((c) => c.cmd === 'session:start_request' && c.data.sessionId === 'rt-s3'));

    const s3Logout = await apiJson(baseUrl, '/api/sessions/rt-s3/logout', { method: 'POST', cookie: adminCookie });
    assert.equal(s3Logout.status, 200, s3Logout.text);
    assert.ok(workerCmds.some((c) => c.cmd === 'session:logout_request' && c.data.sessionId === 'rt-s3'));

    const s3Delete = await apiJson(baseUrl, '/api/sessions/rt-s3', { method: 'DELETE', cookie: adminCookie });
    assert.equal(s3Delete.status, 200, s3Delete.text);
    assert.ok(workerCmds.some((c) => c.cmd === 'session:delete_request' && c.data.sessionId === 'rt-s3'));
    await adminSock.waitForEvent(
      (e) => e.evt === 'session:deleted' && e.data?.session_id === 'rt-s3',
      'session:deleted s3'
    );
    process.env.GATEWAY_ROLE = 'all';

    // --- B. Message lifecycle (queued -> processing -> sent), API send log, bulk batch, delete & RBAC ---
    const msgSend = await apiJson(baseUrl, '/api/messages/send', {
      method: 'POST',
      headers: { 'X-API-Key': s1Key },
      body: { to: '6282384896865', message: 'Halo Resume Medis' },
    });
    assert.equal(msgSend.status, 202, msgSend.text);
    const sentLogId = msgSend.json.data.logId;

    const apiLogEvOp1 = await op1Sock.waitForEvent(
      (e) => e.evt === 'api:send_logged' && Number(e.data?.log_id) === Number(sentLogId),
      'api:send_logged'
    );
    assertNoSensitiveSecrets(apiLogEvOp1.data, 'api:send_logged');

    await op1Sock.waitForEvent(
      (e) => e.evt === 'message:status' && Number(e.data?.id) === Number(sentLogId) && e.data?.status === 'queued',
      'op1 message:status queued'
    );
    await op1Sock.waitForEvent(
      (e) => e.evt === 'message:status' && Number(e.data?.id) === Number(sentLogId) && e.data?.status === 'sent',
      'op1 message:status sent'
    );
    await adminSock.waitForEvent(
      (e) => e.evt === 'message:status' && Number(e.data?.id) === Number(sentLogId) && e.data?.status === 'sent',
      'admin message:status sent'
    );

    // Media download populates cache and emits message:status
    const mediaSeed = db.createMessageLog({
      session_id: 'rt-s1',
      target_number: '6282384896865',
      message_type: 'document',
      content: 'Lampiran Uji',
      media_url: 'http://example.invalid/doc.pdf',
      filename: 'doc.pdf',
      status: 'sent',
      wa_message_id: 'wa_doc_mock_1',
    });
    const mediaGet = await apiJson(baseUrl, `/api/messages/media/${mediaSeed.id}`, { cookie: op1Cookie });
    assert.equal(mediaGet.status, 200, mediaGet.text);
    const cacheEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'message:status' && Number(e.data?.id) === Number(mediaSeed.id),
      'media cache message:status'
    );
    assert.ok(String(cacheEv.data.media_url || '').startsWith('local://') || cacheEv.data.media_available === true);

    // Batch > 20 recipients emits summary message:batch_queued (prevents storm)
    const bulkNumbers = Array.from({ length: 25 }, (_, i) => `628550000${String(i).padStart(3, '0')}`);
    const bulkRes = await apiJson(baseUrl, '/api/messages/send-bulk', {
      method: 'POST',
      cookie: op1Cookie,
      body: { session_id: 'rt-s1', recipients: bulkNumbers, message: 'Uji Bulk Batch' },
    });
    assert.equal(bulkRes.status, 202, bulkRes.text);
    const batchEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'message:batch_queued' && e.data?.session_id === 'rt-s1',
      'message:batch_queued'
    );
    assert.equal(batchEv.data.count, 25);

    // Delete single message log -> message:deleted
    const delOne = await apiJson(baseUrl, `/api/messages/logs/${mediaSeed.id}`, {
      method: 'DELETE',
      cookie: op1Cookie,
    });
    assert.equal(delOne.status, 200, delOne.text);
    const delOneEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'message:deleted' && Array.isArray(e.data?.logIds) && e.data.logIds.includes(mediaSeed.id),
      'message:deleted'
    );
    assert.equal(delOneEv.data.session_id, 'rt-s1');

    // --- C. Inbox read state (user room) & Handoff toggle ---
    const markReadRes = await apiJson(baseUrl, '/api/messages/inbox/read', {
      method: 'POST',
      cookie: op1Cookie,
      body: { session_id: 'rt-s1', peer: '6282384896865', lastReadLogId: sentLogId },
    });
    assert.equal(markReadRes.status, 200, markReadRes.text);
    const readEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'inbox:read_updated' && e.data?.session_id === 'rt-s1',
      'inbox:read_updated'
    );
    assert.equal(Number(readEv.data.userId), Number(op1Id));

    const handoffRes = await apiJson(baseUrl, '/api/messages/conversations/6282384896865@c.us/handoff', {
      method: 'POST',
      cookie: op1Cookie,
      body: { session_id: 'rt-s1', active: true, minutes: 20 },
    });
    assert.equal(handoffRes.status, 200, handoffRes.text);
    const handoffEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'inbox:handoff' && e.data?.session_id === 'rt-s1' && e.data?.active === true,
      'inbox:handoff'
    );
    assert.ok(handoffEv.data.human_handled_until || handoffEv.data.humanHandledUntil);

    // --- D. Campaigns & Schedules ---
    const pastIso = new Date(Date.now() - 1000).toISOString();
    const campCreate = await apiJson(baseUrl, '/api/campaigns', {
      method: 'POST',
      cookie: op1Cookie,
      body: {
        session_id: 'rt-s1',
        title: 'Campaign Realtime Uji',
        message_body: 'Halo peserta',
        target_mode: 'static',
        static_targets: ['628123000111', '628123000222'],
        scheduled_at: pastIso,
      },
    });
    assert.equal(campCreate.status, 201, campCreate.text);
    const campId = campCreate.json.data.id;
    await op1Sock.waitForEvent(
      (e) => e.evt === 'campaign:updated' && Number(e.data?.id) === Number(campId),
      'campaign:updated created'
    );

    await SchedulerService.processDueCampaigns();
    const campExecEv = await op1Sock.waitForEvent(
      (e) =>
        e.evt === 'campaign:updated' &&
        Number(e.data?.id) === Number(campId) &&
        Number(e.data?.dispatched_count || 0) >= 2,
      'campaign:updated dispatched'
    );
    assert.equal(Number(campExecEv.data.sent_count), 2);

    const schedFuture = new Date(Date.now() + 60000).toISOString();
    const schedCreate = await apiJson(baseUrl, '/api/schedules', {
      method: 'POST',
      cookie: op1Cookie,
      body: {
        session_id: 'rt-s1',
        target_number: '628123000333',
        message: 'Pesan Terjadwal',
        scheduled_at: schedFuture,
      },
    });
    assert.equal(schedCreate.status, 201, schedCreate.text);
    const schedId = schedCreate.json.data.id;
    await op1Sock.waitForEvent(
      (e) => e.evt === 'schedule:updated' && Number(e.data?.id) === Number(schedId),
      'schedule:updated created'
    );

    await apiJson(baseUrl, `/api/schedules/${schedId}`, { method: 'DELETE', cookie: op1Cookie });
    await op1Sock.waitForEvent(
      (e) => e.evt === 'schedule:updated' && Number(e.data?.id) === Number(schedId) && e.data?.action === 'deleted',
      'schedule:updated deleted'
    );

    // --- E. Contacts CRUD, Global Blocklist (master only) & Inbound STOP/MULAI Opt-Out ---
    const contactCreate = await apiJson(baseUrl, '/api/sessions/rt-s1/contacts', {
      method: 'POST',
      cookie: op1Cookie,
      body: { phone_number: '62812999888', name: 'Kontak Uji' },
    });
    assert.equal(contactCreate.status, 201, contactCreate.text);
    await op1Sock.waitForEvent(
      (e) => e.evt === 'contacts:changed' && e.data?.session_id === 'rt-s1' && e.data?.kind === 'contact',
      'contacts:changed contact'
    );

    // Simulated personal inbound STOP -> contacts:changed(optout), and inbound msg NOT saved into message_logs!
    const inboundBefore = db.queryMessageLogs({ session_id: 'rt-s1', direction: 'inbound', page: 1, limit: 200 }).total;
    await SessionManager._handleInboundAutomation('rt-s1', '628777888999@c.us', 'STOP', {
      resolvedPhone: '628777888999',
      isGroup: false,
      hasText: true,
    });
    await op1Sock.waitForEvent(
      (e) => e.evt === 'contacts:changed' && e.data?.session_id === 'rt-s1' && e.data?.kind === 'optout' && e.data?.action === 'blocked',
      'contacts:changed optout blocked'
    );
    await SessionManager._handleInboundAutomation('rt-s1', '628777888999@c.us', 'MULAI', {
      resolvedPhone: '628777888999',
      isGroup: false,
      hasText: true,
    });
    await op1Sock.waitForEvent(
      (e) => e.evt === 'contacts:changed' && e.data?.session_id === 'rt-s1' && e.data?.kind === 'optout' && e.data?.action === 'unblocked',
      'contacts:changed optout unblocked'
    );
    const inboundAfter = db.queryMessageLogs({ session_id: 'rt-s1', direction: 'inbound', page: 1, limit: 200 }).total;
    assert.equal(inboundAfter, inboundBefore, 'Personal inbound messages must stay in-memory only');

    const blockAdd = await apiJson(baseUrl, '/api/system/blocklist', {
      method: 'POST',
      cookie: adminCookie,
      body: { phone_number: '628999000111', reason: 'Spam test' },
    });
    assert.equal(blockAdd.status, 201, blockAdd.text);
    await adminSock.waitForEvent(
      (e) => e.evt === 'contacts:changed' && e.data?.kind === 'global_blocklist',
      'contacts:changed global_blocklist'
    );

    // --- F. Automation & Flow State ---
    const arCreate = await apiJson(baseUrl, '/api/auto-replies', {
      method: 'POST',
      cookie: op1Cookie,
      body: { session_id: 'rt-s1', keyword: 'halo-uji', reply_text: 'Balasan otomatis' },
    });
    assert.equal(arCreate.status, 201, arCreate.text);
    await op1Sock.waitForEvent(
      (e) => e.evt === 'automation:changed' && e.data?.type === 'auto_reply' && e.data?.session_id === 'rt-s1',
      'automation:changed auto_reply'
    );

    const tplShared = await apiJson(baseUrl, '/api/templates', {
      method: 'POST',
      cookie: adminCookie,
      body: { title: 'Template Bersama', category: 'umum', body: 'Isi pesan', is_shared: true },
    });
    assert.equal(tplShared.status, 201, tplShared.text);
    await op2Sock.waitForEvent(
      (e) => e.evt === 'automation:changed' && e.data?.type === 'template' && e.data?.action === 'created',
      'automation:changed template shared'
    );

    const flowCreate = await apiJson(baseUrl, '/api/flows', {
      method: 'POST',
      cookie: op1Cookie,
      body: {
        session_id: 'rt-s1',
        name: 'Flow Uji',
        trigger_keyword: 'mulai_flow',
        steps: [{ id: 'step1', type: 'question', message: 'Pilih menu' }],
      },
    });
    assert.equal(flowCreate.status, 201, flowCreate.text);
    const flowId = flowCreate.json.data.id;
    await FlowEngineService.processInboundMessage({
      sessionId: 'rt-s1',
      fromJid: '628111999000@c.us',
      resolvedPhone: '628111999000',
      body: 'mulai_flow',
    });
    const flowEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'flow:session_updated' && Number(e.data?.flow_id) === Number(flowId),
      'flow:session_updated'
    );
    assertNoSensitiveSecrets(flowEv.data, 'flow:session_updated');

    // --- G. Webhook Delivery, API Key, Settings (redacted), Audit & System Metrics ---
    await WebhookService.dispatch({ session_id: 'rt-s1', webhook_url: 'https://private.local/cb' }, 'message.ack', {
      id: 'wa_x',
    });
    const whEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'webhook:delivery_updated' && e.data?.session_id === 'rt-s1',
      'webhook:delivery_updated'
    );
    assert.equal(whEv.data.target_url, undefined);
    assertNoSensitiveSecrets(whEv.data, 'webhook:delivery_updated');

    const op1KeyRes = await apiJson(baseUrl, '/api/auth/api-keys', {
      method: 'POST',
      cookie: op1Cookie,
      body: { name: 'Kunci Uji Op1', session_id: 'rt-s1', scopes: ['sessions:read'] },
    });
    assert.equal(op1KeyRes.status, 201, op1KeyRes.text);
    const apiKeyEv = await op1Sock.waitForEvent(
      (e) => e.evt === 'apikeys:changed' && e.data?.action === 'created',
      'apikeys:changed'
    );
    assertNoSensitiveSecrets(apiKeyEv.data, 'apikeys:changed');

    const setRes = await apiJson(baseUrl, '/api/system/settings', {
      method: 'PUT',
      cookie: adminCookie,
      body: {
        allow_public_registration: false,
        admin_alert_webhook_url: 'https://secret-alert.internal/notify',
      },
    });
    assert.equal(setRes.status, 200, setRes.text);
    const setEv = await adminSock.waitForEvent((e) => e.evt === 'settings:changed', 'settings:changed');
    assertNoSensitiveSecrets(setEv.data, 'settings:changed');
    assert.equal(setEv.data.settings.admin_alert_webhook_url_configured, true);
    assert.equal(setEv.data.registrationPolicyChanged, true);

    await adminSock.waitForEvent((e) => e.evt === 'audit:logged', 'audit:logged');
    RealtimeBus.emitMetricsNow();
    const metricsEv = await adminSock.waitForEvent((e) => e.evt === 'system:metrics_updated', 'system:metrics_updated');
    assert.ok(metricsEv.data.summary);

    // Let any async queue drain settle then verify op2 RBAC room isolation!
    await new Promise((r) => setTimeout(r, 350));

    const op2LeakedS1 = op2Sock.events.filter((e) => e.data && e.data.session_id === 'rt-s1');
    assert.equal(
      op2LeakedS1.length,
      0,
      `RBAC leak: op2 received events for s1: ${JSON.stringify(op2LeakedS1)}`
    );

    const op2MasterOnly = op2Sock.events.filter((e) =>
      ['users:changed', 'audit:logged', 'system:metrics_updated'].includes(e.evt) ||
      (e.evt === 'contacts:changed' && e.data?.kind === 'global_blocklist')
    );
    assert.equal(
      op2MasterOnly.length,
      0,
      `RBAC leak: op2 received master-only events: ${JSON.stringify(op2MasterOnly)}`
    );

    const op2ReadLeak = op2Sock.events.filter((e) => e.evt === 'inbox:read_updated' || e.evt === 'apikeys:changed');
    assert.equal(
      op2ReadLeak.length,
      0,
      `RBAC leak: op2 received op1 user-scoped events: ${JSON.stringify(op2ReadLeak)}`
    );

    // --- H. Real Browser ESM Execution of Socket & Incremental Frontend Handlers ---
    const executablePath = resolveExecutablePath();
    browser = await puppeteer.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#loginUsername', { timeout: 5000 });
    await page.type('#loginUsername', 'admin');
    await page.type('#loginPassword', 'admin12345');
    await Promise.all([
      page.click('#btnLoginSubmit'),
      page.waitForFunction(() => location.pathname === '/dashboard', { timeout: 10000 }),
    ]);

    // Wait until browser Socket.IO connects
    await page.waitForFunction(
      () => Boolean(document.querySelector('#socketStatusText')?.textContent?.includes('Socket Aktif')),
      { timeout: 8000 }
    );

    // Track QR polling requests while Socket.IO is active vs when socket QR events arrive
    const qrPollUrls = [];
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/sessions/rt-s1/qr') || url.includes('/api/sessions/rt-s1/status')) {
        qrPollUrls.push({ url, ts: Date.now() });
      }
    });

    await page.evaluate(async () => {
      const sessionsMod = await import('/js/modules/sessions.js');
      sessionsMod.openQrModal('rt-s1');
    });
    await new Promise((r) => setTimeout(r, 300));
    const pollsBeforeSocketQr = qrPollUrls.length;
    RealtimeBus.emitRealtime(
      'session:qr',
      { session_id: 'rt-s1', qrDataUrl: 'data:image/png;base64,iVBORw0KGgo=', expiresAt: Date.now() + 20000 },
      { scope: 'session', sessionId: 'rt-s1' }
    );
    await new Promise((r) => setTimeout(r, 2500));
    const pollsAfterSocketQr = qrPollUrls.length;
    assert.equal(
      pollsAfterSocketQr,
      pollsBeforeSocketQr,
      'QR modal HTTP polling must pause when Socket.IO is connected and delivering live events'
    );

    const uiResult = await page.evaluate(async () => {
      const { state } = await import('/js/modules/state.js');
      const { closeModal } = await import('/js/modules/ui.js');
      const historyMod = await import('/js/modules/history.js');
      const messagingMod = await import('/js/modules/messaging.js');
      const sessionsMod = await import('/js/modules/sessions.js');
      const systemMod = await import('/js/modules/system.js');

      closeModal('qrModal');

      // 1. Verify Socket registered all new event names
      const registeredEvents = Array.from(state.socket?._callbacks ? Object.keys(state.socket._callbacks) : []);

      // 2. Test incremental insert in handleLiveApiSendLogged on page 1
      state.activeView = 'riwayat';
      state.activeRiwayatSubtab = 'api-logs';
      state.apiLogs = [];
      state.apiLogsPagination = { page: 1, limit: 25, total: 0, totalPages: 1 };
      state.apiLogsSummary = {
        totalRequests: 0,
        acceptedCount: 0,
        deduplicatedCount: 0,
        rejectedCount: 0,
        errorCount: 0,
        waDeliveredCount: 0,
        waFailedCount: 0,
      };
      historyMod.handleLiveApiSendLogged({
        id: 777,
        log_id: 777,
        session_id: 'rt-s1',
        endpoint: 'POST /api/messages/send',
        target_number: '628111222',
        outcome: 'accepted',
        wa_status: 'queued',
        key_type: 'session',
        created_at: new Date().toISOString(),
      });
      const insertedApiLogCount = state.apiLogs.length;

      // 3. Test handleLiveMessageDeleted removes state row
      state.activeRiwayatSubtab = 'main';
      state.historyViewMode = 'flat';
      state.historyRows = [
        { id: 901, session_id: 'rt-s1', target_number: '6281', status: 'sent', content: 'A' },
        { id: 902, session_id: 'rt-s1', target_number: '6281', status: 'sent', content: 'B' },
      ];
      state.historyPagination = { page: 1, limit: 25, total: 2, totalPages: 1 };
      historyMod.handleLiveMessageDeleted({ session_id: 'rt-s1', logIds: [901], peers: ['6281@c.us'], deletedCount: 1 });
      const remainingHistoryIds = state.historyRows.map((r) => r.id);

      // 4. Test handleInboxReadUpdated zeroes unreadCount
      state.inboxUnreadMap.set('rt-s1::6281', 4);
      state.inboxSessionUnreadTotals.set('rt-s1', 4);
      historyMod.handleInboxReadUpdated({ session_id: 'rt-s1', peer: '6281@c.us', all: false });
      const unreadAfterRead = state.inboxUnreadMap.get('rt-s1::6281') || 0;

      // 5. Test handleCampaignUpdated patches campaign in-place & marks dirty when inactive
      state.activeView = 'dasbor';
      state.campaigns = [{ id: 88, session_id: 'rt-s1', title: 'Camp', status: 'running', dispatched_count: 1, total_targets: 5 }];
      messagingMod.handleCampaignUpdated({ id: 88, session_id: 'rt-s1', status: 'completed', dispatched_count: 5 });
      const updatedCampStatus = state.campaigns[0]?.status;
      const campaignsDirtyWhenInactive = Boolean(state.dirty.campaigns);

      // 6. Test handleAuditLogged page-1 incremental prepend
      state.activeView = 'sistem';
      state.activeSistemSubtab = 'metrics';
      state.auditLogs = [];
      state.auditLogsPagination = { page: 1, limit: 25, total: 0, totalPages: 1 };
      systemMod.handleAuditLogged({
        latest: { id: 501, actor: 'admin', action: 'test.audit', target: 'rt-s1', details: 'ok', created_at: new Date().toISOString() },
        count: 1,
      });
      const insertedAuditLen = state.auditLogs.length;

      // 7. Test handleSystemMetricsUpdated updates DOM & lastMetricsEventAt
      sessionsMod.handleSystemMetricsUpdated({
        uptimeSeconds: 123,
        queueMode: 'memory',
        memoryUsageMB: { rss: 88 },
        summary: { totalMessagesSent: 42, failedLogs: 1, connectedSessions: 2 },
      });
      const rssText = document.getElementById('metricMemoryRss')?.textContent || '';

      return {
        registeredEvents,
        insertedApiLogCount,
        remainingHistoryIds,
        unreadAfterRead,
        updatedCampStatus,
        campaignsDirtyWhenInactive,
        insertedAuditLen,
        rssText,
      };
    });

    assert.equal(uiResult.insertedApiLogCount, 1);
    assert.deepEqual(uiResult.remainingHistoryIds, [902]);
    assert.equal(uiResult.unreadAfterRead, 0);
    assert.equal(uiResult.updatedCampStatus, 'completed');
    assert.equal(uiResult.campaignsDirtyWhenInactive, true);
    assert.equal(uiResult.insertedAuditLen, 1);
    assert.equal(uiResult.rssText, '88 MB');

    const requiredSocketEvents = [
      'session:created',
      'session:state',
      'inbox:handoff',
      'inbox:read_updated',
      'message:deleted',
      'message:batch_queued',
      'message:batch_failed',
      'campaign:updated',
      'schedule:updated',
      'contacts:changed',
      'automation:changed',
      'flow:session_updated',
      'webhook:delivery_updated',
      'audit:logged',
      'system:metrics_updated',
      'users:changed',
      'apikeys:changed',
      'settings:changed',
    ];
    for (const evName of requiredSocketEvents) {
      const key = `$${evName}`;
      assert.ok(
        uiResult.registeredEvents.includes(key) || uiResult.registeredEvents.includes(evName),
        `socket.js did not register listener for ${evName}`
      );
    }
  } finally {
    process.env.GATEWAY_ROLE = origGatewayRole;
    SessionManager.startSession = origStart;
    SessionManager.stopSession = origStop;
    SessionManager.logoutSession = origLogout;
    SessionManager.deleteSession = origDelete;
    SessionManager.sendMessage = origSendMessage;
    WebhookService.validateResolvedUrl = origValidateUrl;
    WebhookService._fetchBufferWithSsrfGuard = origFetchSsrf;
    WebhookService.dispatch = origDispatchWebhook;

    if (browser) await browser.close().catch(() => {});
    if (adminSock) adminSock.close();
    if (op1Sock) op1Sock.close();
    if (op2Sock) op2Sock.close();
    RealtimeBus.resetTimers();
    await SchedulerService.stopAndDrain(1000).catch(() => {});
    await QueueService.shutdown().catch(() => {});
    await app?.get('closeRedisPubSubBridge')?.().catch(() => {});
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
