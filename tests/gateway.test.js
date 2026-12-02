const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'test-master-secret-key';
process.env.WEBHOOK_SECRET = 'test-webhook-secret';

const db = require('../src/config/db');
const { QueueService } = require('../src/services/QueueService');
const { WebhookService } = require('../src/services/WebhookService');
const SessionManager = require('../src/services/SessionManager');
const singletonQueue = require('../src/services/QueueService');
const { createApp } = require('../src/app');

function makeTempDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gw-test-'));
  return {
    dir,
    dbPath: path.join(dir, 'test.db'),
  };
}

test('SQLite schema creates required columns and supports cascade delete', () => {
  const { dir, dbPath } = makeTempDbPath();
  try {
    const conn = db.initDb(dbPath);
    const cols = conn
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((c) => c.name);

    for (const expected of [
      'session_id',
      'account_name',
      'category',
      'phone_number',
      'status',
      'api_key',
      'webhook_url',
      'messages_sent',
      'last_active',
      'created_at',
    ]) {
      assert.ok(cols.includes(expected), `Missing column ${expected}`);
    }

    db.createSession({
      session_id: 'acc-1',
      account_name: 'Akun Satu',
      category: 'igd',
      api_key: 'wa_sk_test_1',
      status: 'connected',
    });
    db.createSession({
      session_id: 'acc-2',
      account_name: 'Akun Dua',
      category: 'cs',
      api_key: 'wa_sk_test_2',
      status: 'logged_out',
    });

    const restorable = db.getRestorableSessions();
    assert.equal(restorable.length, 1);
    assert.equal(restorable[0].session_id, 'acc-1');

    const log = db.createMessageLog({
      session_id: 'acc-1',
      direction: 'outbound',
      target_number: '628123456789',
      content: 'Halo uji coba',
      status: 'queued',
    });
    assert.equal(log.status, 'queued');

    db.incrementMessagesSent('acc-1');
    assert.equal(db.getSessionById('acc-1').messages_sent, 1);

    db.deleteSessionById('acc-1');
    assert.equal(db.getRecentMessageLogs({ session_id: 'acc-1' }).length, 0);
  } finally {
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QueueService isolates per-session queues and enforces anti-ban delay serially', async () => {
  const { dir, dbPath } = makeTempDbPath();
  const qs = new QueueService();
  try {
    db.initDb(dbPath);
    db.createSession({
      session_id: 'slow-acc',
      account_name: 'Slow Account',
      api_key: 'wa_sk_slow',
      status: 'connected',
    });
    db.createSession({
      session_id: 'fast-acc',
      account_name: 'Fast Account',
      api_key: 'wa_sk_fast',
      status: 'connected',
    });

    const events = [];
    qs.setSender(async (sessionId, payload) => {
      events.push({ sessionId, to: payload.to, at: Date.now() });
      return { waMessageId: `wa_${sessionId}_${payload.to}`, to: payload.to };
    });

    const slowLogs = ['111', '222', '333'].map((num) =>
      db.createMessageLog({
        session_id: 'slow-acc',
        target_number: num,
        content: 'Batch',
        status: 'queued',
      })
    );
    const fastLog = db.createMessageLog({
      session_id: 'fast-acc',
      target_number: '999',
      content: 'Urgent',
      status: 'queued',
    });

    for (const log of slowLogs) {
      await qs.enqueue('slow-acc', {
        logId: log.id,
        to: log.target_number,
        message: 'Batch',
        delayMs: 120,
      });
    }
    await qs.enqueue('fast-acc', {
      logId: fastLog.id,
      to: fastLog.target_number,
      message: 'Urgent',
      delayMs: 0,
    });

    await new Promise((resolve) => setTimeout(resolve, 450));

    const fastIdx = events.findIndex((e) => e.sessionId === 'fast-acc');
    const slowEvents = events.filter((e) => e.sessionId === 'slow-acc');

    assert.equal(slowEvents.length, 3);
    assert.ok(fastIdx !== -1, 'fast-acc should finish');
    // Fast account must not wait behind slow-acc's 3-message anti-ban queue.
    assert.ok(fastIdx < events.length - 1, 'fast-acc should execute independently before slow-acc finishes');
    assert.ok(slowEvents[1].at - slowEvents[0].at >= 95, 'serial anti-ban spacing must apply inside slow-acc');
    assert.ok(slowEvents[2].at - slowEvents[1].at >= 95, 'serial anti-ban spacing must apply for 3rd message');
    assert.equal(db.getSessionById('slow-acc').messages_sent, 3);
    assert.equal(db.getSessionById('fast-acc').messages_sent, 1);
  } finally {
    await qs.shutdown();
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WebhookService sends signed JSON POST and retries on transient 503', async () => {
  let attempts = 0;
  let capturedHeaders = null;
  let capturedBody = '';

  const receiver = http.createServer((req, res) => {
    attempts += 1;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (attempts === 1) {
        res.writeHead(503);
        res.end('temporary unavailable');
        return;
      }
      capturedHeaders = req.headers;
      capturedBody = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const { port } = receiver.address();

  try {
    const ws = new WebhookService();
    const res = await ws.dispatch(
      {
        session_id: 'igd-wa',
        account_name: 'IGD',
        category: 'layanan',
        api_key: 'wa_sk_igd',
        webhook_url: `http://127.0.0.1:${port}/hook`,
      },
      'message.received',
      { from: '62811111111@c.us', body: 'Jadwal poli?' },
      { retries: 2, timeoutMs: 2000 }
    );

    assert.equal(res.delivered, true);
    assert.equal(attempts, 2);
    assert.equal(capturedHeaders['x-webhook-event'], 'message.received');
    assert.equal(capturedHeaders['x-session-id'], 'igd-wa');

    const expectedSig =
      'sha256=' +
      crypto.createHmac('sha256', 'test-webhook-secret').update(capturedBody).digest('hex');
    assert.equal(capturedHeaders['x-webhook-signature'], expectedSig);
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test('REST API enforces X-API-Key master vs per-session isolation and queues messages', async () => {
  const { dir, dbPath } = makeTempDbPath();
  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);

  // Stub real Puppeteer browser launch in API integration tests.
  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628000111222' });
  };
  SessionManager.deleteSession = async (sid) => {
    await singletonQueue.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  singletonQueue.setSender(async (sid, payload) => ({
    waMessageId: `mock_${sid}_${payload.logId}`,
    to: `${payload.to}@c.us`,
  }));

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Unauthenticated request is rejected.
    const unauthRes = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(unauthRes.status, 401);

    // 2. Public health returns ok without exposing keys.
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.queueMode, 'memory');

    // 3. Master creates two sessions.
    const createA = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'test-master-secret-key',
      },
      body: JSON.stringify({
        session_id: 'unit-a',
        account_name: 'Unit A',
        category: 'cs',
      }),
    });
    assert.equal(createA.status, 201);
    const keyA = (await createA.json()).data.api_key;

    const createB = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'test-master-secret-key',
      },
      body: JSON.stringify({
        session_id: 'unit-b',
        account_name: 'Unit B',
        category: 'notif',
      }),
    });
    assert.equal(createB.status, 201);

    // 4. Session A API key can only see Unit A and cannot access Unit B or create sessions.
    const listWithKeyA = await fetch(`${baseUrl}/api/sessions`, {
      headers: { 'X-API-Key': keyA },
    });
    assert.equal(listWithKeyA.status, 200);
    const listJsonA = await listWithKeyA.json();
    assert.equal(listJsonA.data.length, 1);
    assert.equal(listJsonA.data[0].session_id, 'unit-a');

    const forbiddenB = await fetch(`${baseUrl}/api/sessions/unit-b`, {
      headers: { 'X-API-Key': keyA },
    });
    assert.equal(forbiddenB.status, 403);

    const forbiddenCreate = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': keyA },
      body: JSON.stringify({ session_id: 'unit-c', account_name: 'Unit C' }),
    });
    assert.equal(forbiddenCreate.status, 403);

    const forbiddenSendB = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': keyA },
      body: JSON.stringify({ session_id: 'unit-b', to: '628123456789', message: 'Blocked' }),
    });
    assert.equal(forbiddenSendB.status, 403);

    // 5. Session A API key sends message without specifying session_id -> auto-routes to unit-a.
    const sendA = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': keyA },
      body: JSON.stringify({ to: '628123456789', message: 'Halo dari Unit A', delayMs: 0 }),
    });
    assert.equal(sendA.status, 202);
    const sendAJson = await sendA.json();
    assert.equal(sendAJson.data.session_id, 'unit-a');

    await new Promise((resolve) => setTimeout(resolve, 80));
    const logsRes = await fetch(`${baseUrl}/api/messages/logs`, {
      headers: { 'X-API-Key': keyA },
    });
    const logsJson = await logsRes.json();
    assert.equal(logsJson.data.length, 1);
    assert.equal(logsJson.data[0].status, 'sent');

    // 6. Bulk send, PATCH update, system metrics, QR check, and DELETE session.
    const bulkRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': keyA },
      body: JSON.stringify({
        recipients: ['628111000111', '628111000222'],
        message: 'Pengumuman antrean',
        delayMs: 0,
      }),
    });
    assert.equal(bulkRes.status, 202);
    const bulkJson = await bulkRes.json();
    assert.equal(bulkJson.data.queuedCount, 2);

    const patchRes = await fetch(`${baseUrl}/api/sessions/unit-a`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-master-secret-key' },
      body: JSON.stringify({ account_name: 'Unit A Baru', category: 'igd' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).data.account_name, 'Unit A Baru');

    const metricsRes = await fetch(`${baseUrl}/api/system/metrics`, {
      headers: { 'X-API-Key': 'test-master-secret-key' },
    });
    assert.equal(metricsRes.status, 200);
    const metricsJson = await metricsRes.json();
    assert.equal(metricsJson.data.summary.totalSessions, 2);

    const delRes = await fetch(`${baseUrl}/api/sessions/unit-b`, {
      method: 'DELETE',
      headers: { 'X-API-Key': 'test-master-secret-key' },
    });
    assert.equal(delRes.status, 200);
    assert.equal(db.getSessionById('unit-b'), null);

    // 7. Validation and duplicate checks.
    const dupRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-master-secret-key' },
      body: JSON.stringify({ session_id: 'unit-a', account_name: 'Duplicate' }),
    });
    assert.equal(dupRes.status, 409);

    const badUrlRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-master-secret-key' },
      body: JSON.stringify({
        session_id: 'unit-bad',
        account_name: 'Bad URL',
        webhook_url: 'ftp://invalid.local',
      }),
    });
    assert.equal(badUrlRes.status, 400);
  } finally {
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    await singletonQueue.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('initRedis gracefully falls back to memory mode when Redis port is unreachable', async () => {
  const prevEnabled = process.env.REDIS_ENABLED;
  const prevPort = process.env.REDIS_PORT;
  const prevTimeout = process.env.REDIS_CONNECT_TIMEOUT_MS;

  process.env.REDIS_ENABLED = 'true';
  process.env.REDIS_PORT = '63999';
  process.env.REDIS_CONNECT_TIMEOUT_MS = '300';

  const { initRedis, isRedisAvailable, closeRedis } = require('../src/config/redis');
  try {
    const res = await initRedis();
    assert.equal(res.available, false);
    assert.equal(isRedisAvailable(), false);
  } finally {
    await closeRedis();
    process.env.REDIS_ENABLED = prevEnabled;
    process.env.REDIS_PORT = prevPort;
    process.env.REDIS_CONNECT_TIMEOUT_MS = prevTimeout;
  }
});

test('QueueService logs failed status when sender throws nonRetryable error', async () => {
  const { dir, dbPath } = makeTempDbPath();
  const qs = new QueueService();
  try {
    db.initDb(dbPath);
    db.createSession({
      session_id: 'fail-acc',
      account_name: 'Fail Acc',
      api_key: 'wa_sk_fail',
      status: 'connected',
    });

    qs.setSender(async () => {
      const err = new Error('Nomor tidak terdaftar di WhatsApp');
      err.nonRetryable = true;
      throw err;
    });

    const log = db.createMessageLog({
      session_id: 'fail-acc',
      target_number: '628000000',
      content: 'Test gagal',
      status: 'queued',
    });

    await qs.enqueue('fail-acc', { logId: log.id, to: '628000000', message: 'Test gagal', delayMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 80));

    const logs = db.getRecentMessageLogs({ session_id: 'fail-acc' });
    assert.equal(logs[0].status, 'failed');
    assert.match(logs[0].error_message, /tidak terdaftar/);
  } finally {
    await qs.shutdown();
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
