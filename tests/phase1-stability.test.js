const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'phase1-master-key';
process.env.AUTH_TOKEN_SECRET = 'phase1-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const WebhookService = require('../src/services/WebhookService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Phase 1: stopSession hibernate preserves LocalAuth, call auto-reject cooldown, poll votes, circuit_open webhook log, and restore grace', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phase1-'));
  const dbPath = path.join(tmpDir, 'phase1.db');
  const prevAuthPath = process.env.WA_AUTH_PATH;
  const prevFetch = globalThis.fetch;
  process.env.WA_AUTH_PATH = path.join(tmpDir, 'wwebjs_auth');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  const sentPayloads = [];
  let destroyedCount = 0;

  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null, manualStop: false });
    SessionManager.clients.set(sid, {
      removeAllListeners() {},
      destroy: async () => {
        destroyedCount += 1;
      },
      getNumberId: async (digits) => ({ _serialized: `${digits}@c.us` }),
      sendMessage: async () => ({ id: { _serialized: `sent_${Date.now()}` }, timestamp: 1700000000 }),
    });
    QueueService.ensureSessionQueue(sid);
    await QueueService.resumeSessionQueue(sid, { onlyIfAutoPaused: true });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111000999' });
  };

  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid, { obliterate: true });
    SessionManager.clients.delete(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };

  QueueService.setSender(async (sid, payload) => {
    sentPayloads.push({ sid, ...payload });
    return { waMessageId: `p1_${sid}_${payload.logId}`, to: `${payload.to}@c.us` };
  });

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ queue_min_delay_ms: 5, queue_max_delay_ms: 10 }),
    });

    // Create session with auto_reject_calls enabled
    const createRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p1',
        account_name: 'Poli Phase 1',
        auto_reject_calls: true,
        call_reject_message: 'Mohon chat teks ya.',
        webhook_url: 'https://example.org/hook',
      }),
    });
    assert.equal(createRes.status, 201);

    // 1. Create fake LocalAuth folder and stop (hibernate) session -> credentials MUST remain
    const authDir = path.join(process.env.WA_AUTH_PATH, 'session-s-p1');
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, 'Default'), 'keep-me');

    const stopRes = await fetch(`${baseUrl}/api/sessions/s-p1/stop`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.data.status, 'stopped');
    assert.equal(stopJson.data.is_hibernated, true);
    assert.ok(fs.existsSync(authDir), 'LocalAuth directory must be preserved when stopped');
    assert.equal(destroyedCount, 1);
    assert.equal(
      db.getRestorableSessions().some((s) => s.session_id === 's-p1'),
      false,
      'Hibernated session must not auto-start on boot'
    );

    // Re-start clears hibernation without losing LocalAuth
    await SessionManager.startSession('s-p1');
    assert.equal(db.getSessionById('s-p1').is_hibernated, false);

    // 2. Auto-reject incoming call + reply cooldown
    let rejectCount = 0;
    sentPayloads.length = 0;
    const call1 = await SessionManager._handleIncomingCall('s-p1', {
      id: 'call-1',
      from: '6281299988877@c.us',
      isVideo: false,
      isGroup: false,
      fromMe: false,
      timestamp: 1700000100,
      reject: async () => {
        rejectCount += 1;
      },
    });
    assert.equal(call1.autoRejected, true);
    assert.ok(call1.repliedLogId);
    assert.equal(rejectCount, 1);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].message, 'Mohon chat teks ya.');

    // Repeat call within cooldown still rejects call, logs inbound event, skips reply spam
    const call2 = await SessionManager._handleIncomingCall('s-p1', {
      id: 'call-2',
      from: '6281299988877@c.us',
      isVideo: true,
      isGroup: false,
      fromMe: false,
      timestamp: 1700000105,
      reject: async () => {
        rejectCount += 1;
      },
    });
    assert.equal(call2.autoRejected, true);
    assert.equal(call2.repliedLogId, null);
    assert.equal(rejectCount, 2);

    // 3. Poll creation & vote persistence + thread enrichment
    const pollLog = db.createMessageLog({
      session_id: 's-p1',
      direction: 'outbound',
      target_number: '6281299988877',
      message_type: 'poll',
      content: '[Polling: Pilih Layanan]',
      poll_options: ['Poli Umum', 'Poli Gigi'],
      status: 'sent',
      wa_message_id: 'poll_wa_1',
    });
    assert.deepEqual(pollLog.poll_options, ['Poli Umum', 'Poli Gigi']);

    db.upsertPollVote({
      session_id: 's-p1',
      parent_wa_message_id: 'poll_wa_1',
      voter_jid: '6281299988877@c.us',
      selected_options: [{ name: 'Poli Umum', localId: 0 }],
      interacted_at_ts: 1700000200,
    });
    // Out-of-order older vote update must NOT overwrite newer vote
    db.upsertPollVote({
      session_id: 's-p1',
      parent_wa_message_id: 'poll_wa_1',
      voter_jid: '6281299988877@c.us',
      selected_options: [{ name: 'Poli Gigi', localId: 1 }],
      interacted_at_ts: 1700000100,
    });

    const threadRes = await fetch(`${baseUrl}/api/messages/conversations/6281299988877?session_id=s-p1`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(threadRes.status, 200);
    const threadJson = await threadRes.json();
    const pollItem = threadJson.data.find((m) => m.wa_message_id === 'poll_wa_1');
    assert.ok(pollItem);
    assert.equal(pollItem.poll_summary.totalVoters, 1);
    assert.equal(pollItem.poll_summary.countsByOption['Poli Umum'], 1);
    assert.equal(pollItem.poll_summary.countsByOption['Poli Gigi'], 0);

    // 4. Webhook circuit_open logs to webhook_logs & supports manual retry
    WebhookService.circuitState.set('s-p1:https://example.org', {
      consecutiveFailures: 5,
      openUntil: Date.now() + 60_000,
      lastFailureAt: Date.now(),
    });
    const sessionRow = db.getSessionById('s-p1');
    const cbRes = await WebhookService.dispatch(sessionRow, 'message.received', { body: 'Halo circuit' });
    assert.equal(cbRes.skipped, true);
    assert.equal(cbRes.reason, 'circuit_open');

    const whLogs = db.queryWebhookLogs({ session_id: 's-p1' });
    const blockedLog = whLogs.rows.find((l) => l.status_reason === 'circuit_open');
    assert.ok(blockedLog, 'circuit_open skip must be persisted in webhook_logs');
    assert.equal(blockedLog.success, false);
    assert.ok(blockedLog.payload_json && blockedLog.payload_json.includes('Halo circuit'));

    // Mock successful retry fetch
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => '{"ok":true}',
    });
    const retryRes = await prevFetch(`${baseUrl}/api/sessions/s-p1/webhook-logs/${blockedLog.id}/retry`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(retryRes.status, 200);
    const retryJson = await retryRes.json();
    assert.equal(retryJson.data.success, true);

    // 5. Scheduler delays grace timer while SessionManager.isRestoring === true
    const pastUtc = new Date(Date.now() - 10_000).toISOString();
    const schedItem = db.createScheduledMessage({
      session_id: 's-p1',
      target_number: '6281299988877',
      content: 'Tunggu restore',
      scheduled_at: pastUtc,
    });
    SessionManager._setState('s-p1', { status: 'disconnected' });
    SessionManager.isRestoring = true;
    await SchedulerService.processDueSchedules();
    const whileRestoring = db.getScheduledMessageById(schedItem.id);
    assert.equal(whileRestoring.status, 'pending');
    assert.equal(whileRestoring.first_due_at, null, 'first_due_at must not tick while restoring');
    SessionManager.isRestoring = false;
  } finally {
    globalThis.fetch = prevFetch;
    SessionManager.isRestoring = false;
    SessionManager.clients.clear();
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    QueueService.setSender(null);
    SchedulerService.stop();
    await new Promise((resolve) => server.close(resolve));
    await QueueService.shutdown();
    db.closeDb();
    if (prevAuthPath === undefined) delete process.env.WA_AUTH_PATH;
    else process.env.WA_AUTH_PATH = prevAuthPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
