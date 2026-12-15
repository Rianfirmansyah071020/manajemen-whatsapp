const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'audit-master-key';
process.env.AUTH_TOKEN_SECRET = 'audit-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

// 1x1 transparent PNG
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('Security, RBAC template/tag checks, media cache & retry, Inbox >1000 logs, scheduled grace & check-numbers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-audit-fixes-'));
  const dbPath = path.join(tmpDir, 'audit.db');
  const prevMediaDir = process.env.MEDIA_STORAGE_PATH;
  const prevCors = process.env.CORS_ORIGIN;
  process.env.MEDIA_STORAGE_PATH = path.join(tmpDir, 'media');
  process.env.CORS_ORIGIN = '';
  loginLimiter.attempts.clear();

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);
  const originalGetGroups = SessionManager.getSessionGroups.bind(SessionManager);

  const sentPayloads = [];
  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111222333' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid, { obliterate: true });
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  SessionManager.getSessionGroups = async () => [
    { id: '1203630001@g.us', name: 'Grup Audit RSUD', participantCount: 18 },
  ];
  QueueService.setSender(async (sid, payload) => {
    sentPayloads.push({ sid, ...payload });
    if (String(payload.caption || payload.message || '').includes('FORCE_FAIL')) {
      const err = new Error('Simulated media failure');
      err.nonRetryable = true;
      throw err;
    }
    return { waMessageId: `aud_${sid}_${payload.logId}`, to: `${payload.to}@c.us` };
  });

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Login admin
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookie(adminLogin.headers.get('set-cookie'));

    // CORS check: with CORS_ORIGIN empty, cross-origin Origin must NOT be echoed with credentials
    const corsProbe = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://untrusted.example' },
    });
    assert.equal(corsProbe.headers.get('access-control-allow-origin'), null);
    assert.equal(corsProbe.headers.get('access-control-allow-credentials'), null);

    // Lower anti-ban delay for tests
    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ queue_min_delay_ms: 5, queue_max_delay_ms: 10 }),
    });

    // Create two sessions & two non-admin users sharing session-1
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-one', account_name: 'Sesi Satu' }),
    });
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-two', account_name: 'Sesi Dua' }),
    });

    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'user_a',
        full_name: 'User A',
        password: 'Password123!',
        role: 'user',
        session_assignments: [{ session_id: 's-one', permission: 'operator' }],
      }),
    });
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'user_b',
        full_name: 'User B',
        password: 'Password123!',
        role: 'user',
        session_assignments: [{ session_id: 's-one', permission: 'operator' }],
      }),
    });

    const loginA = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'user_a', password: 'Password123!' }),
    });
    const cookieA = extractCookie(loginA.headers.get('set-cookie'));

    const loginB = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'user_b', password: 'Password123!' }),
    });
    const cookieB = extractCookie(loginB.headers.get('set-cookie'));

    // 1. Template IDOR guard: user_a creates private template -> user_b gets 403 in send / send-bulk / campaigns
    const tplRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ title: 'Rahasia User A', body: 'Halo {{nama}}' }),
    });
    assert.equal(tplRes.status, 201);
    const tplAId = (await tplRes.json()).data.id;

    const idorSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ session_id: 's-one', to: '081234567890', template_id: tplAId }),
    });
    assert.equal(idorSend.status, 403);

    const idorBulk = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        session_id: 's-one',
        recipients: ['081234567890'],
        template_id: tplAId,
      }),
    });
    assert.equal(idorBulk.status, 403);

    const idorCamp = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        session_id: 's-one',
        title: 'Test IDOR Camp',
        scheduled_at: new Date(Date.now() + 3600_000).toISOString(),
        target_mode: 'csv',
        static_targets: ['081234567890'],
        template_id: tplAId,
      }),
    });
    assert.equal(idorCamp.status, 403);

    // Owner user_a CAN use own template
    const ownerSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ session_id: 's-one', to: '081234567890', template_id: tplAId }),
    });
    assert.equal(ownerSend.status, 202);

    // 2. Auto-Reply PATCH validation & Campaign PUT cross-session tag guard
    const arRes = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-one',
        keyword: 'info',
        match_type: 'contains',
        reply_text: 'Info RSUD',
      }),
    });
    const arId = (await arRes.json()).data.id;

    const badArUrl = await fetch(`${baseUrl}/api/auto-replies/${arId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ media_url: 'http://169.254.169.254/steal.png' }),
    });
    assert.equal(badArUrl.status, 400);

    const badArTime = await fetch(`${baseUrl}/api/auto-replies/${arId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ active_start: '99:99' }),
    });
    assert.equal(badArTime.status, 400);

    const okArPatch = await fetch(`${baseUrl}/api/auto-replies/${arId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reply_text: 'Info Updated', active_start: '07:00', active_end: '15:00' }),
    });
    assert.equal(okArPatch.status, 200);
    assert.equal((await okArPatch.json()).data.reply_text, 'Info Updated');

    // Cross-session tag_id rejected on PUT /api/campaigns/:id
    const tagOneRes = await fetch(`${baseUrl}/api/sessions/s-one/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Tag Sesi Satu' }),
    });
    const tagOneId = (await tagOneRes.json()).data.id;

    const tagTwoRes = await fetch(`${baseUrl}/api/sessions/s-two/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Tag Sesi Dua' }),
    });
    const tagTwoId = (await tagTwoRes.json()).data.id;

    const campOneRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-one',
        title: 'Camp S1',
        scheduled_at: new Date(Date.now() + 3600_000).toISOString(),
        target_mode: 'tag',
        tag_id: tagOneId,
        message_body: 'Halo',
      }),
    });
    const campOneId = (await campOneRes.json()).data.id;

    const crossTagPut = await fetch(`${baseUrl}/api/campaigns/${campOneId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ tag_id: tagTwoId }),
    });
    assert.equal(crossTagPut.status, 404);

    // 3. Shared media cache on bulk send, GET /api/messages/media/:logId RBAC & retry preserving media + daily quota
    const bulkMediaRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-two',
        recipients: ['08111000111', '08111000222'],
        message: 'Brosur baru',
        caption: 'FORCE_FAIL brosur',
        mediaBase64: TINY_PNG_BASE64,
        mimetype: 'image/png',
        filename: 'brosur.png',
      }),
    });
    assert.equal(bulkMediaRes.status, 202);
    const bulkMediaJson = await bulkMediaRes.json();
    const firstLogId = bulkMediaJson.data.jobs[0].logId;

    await new Promise((r) => setTimeout(r, 150));

    // Verify mediaRef stored on payload & no giant duplicated mediaBase64
    const bulkDispatched = sentPayloads.filter((p) => p.sid === 's-two' && p.mediaRef);
    assert.equal(bulkDispatched.length, 2);
    assert.equal(bulkDispatched[0].mediaRef, bulkDispatched[1].mediaRef);
    assert.equal(bulkDispatched[0].mediaBase64, undefined);

    // Authorized user gets PNG bytes; unauthorized user_a (only assigned to s-one) gets 403
    const dlOk = await fetch(`${baseUrl}/api/messages/media/${firstLogId}`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dlOk.status, 200);
    assert.equal(dlOk.headers.get('content-type'), 'image/png');

    const dlDeny = await fetch(`${baseUrl}/api/messages/media/${firstLogId}`, {
      headers: { Cookie: cookieA },
    });
    assert.equal(dlDeny.status, 403);

    // Retry failed media message -> preserves mediaRef & mimetype & checks daily quota
    sentPayloads.length = 0;
    const retryMediaRes = await fetch(`${baseUrl}/api/messages/retry/${firstLogId}`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(retryMediaRes.status, 202);
    const retriedId = (await retryMediaRes.json()).data.logId;
    const retriedLog = db.getMessageLogById(retriedId);
    assert.equal(retriedLog.message_type, 'media');
    assert.ok(retriedLog.media_url && retriedLog.media_url.startsWith('local://'));
    assert.equal(retriedLog.media_mime, 'image/png');

    // Enforce daily_limit on retryMessage too (1 successful sent message fills quota=1)
    await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-two', to: '08111000333', message: 'Kuota terpakai' }),
    });
    await new Promise((r) => setTimeout(r, 80));
    await fetch(`${baseUrl}/api/sessions/s-two`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ daily_limit: 1 }),
    });
    const retryQuotaDeny = await fetch(`${baseUrl}/api/messages/retry/${firstLogId}`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(retryQuotaDeny.status, 429);

    // 4. Inbox scaling > 1000 messages + synced group name + sender_jid + CSV export > 200
    await fetch(`${baseUrl}/api/sessions/s-one/groups/sync`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    db.createMessageLog({
      session_id: 's-one',
      direction: 'outbound',
      source_channel: 'api',
      target_number: '628111111111',
      content: 'Pesan lama pasien via API',
      status: 'sent',
    });
    db.createMessageLog({
      session_id: 's-one',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '1203630001@g.us',
      sender_jid: '62855112233@c.us',
      content: 'Info grup dari dashboard',
      status: 'sent',
    });
    const bulkFiller = [];
    for (let i = 0; i < 1050; i += 1) {
      bulkFiller.push({
        session_id: 's-one',
        direction: 'outbound',
        target_number: '628999999999',
        content: `Filler ${i}`,
        status: 'sent',
      });
    }
    db.createMessageLogsBulk(bulkFiller);

    const convJson = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-one`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.ok(convJson.data.some((c) => c.peer === '628111111111'), 'Old peer past 1000 rows must remain in Inbox');
    const groupConv = convJson.data.find((c) => c.peer === '1203630001@g.us');
    assert.ok(groupConv);
    assert.equal(groupConv.name, 'Grup Audit RSUD');

    const groupThreadJson = await (
      await fetch(`${baseUrl}/api/messages/conversations/${encodeURIComponent('1203630001@g.us')}?session_id=s-one`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.equal(groupThreadJson.data[0].sender_jid, '62855112233@c.us');

    // CSV Export returns > 200 rows cleanly
    const csvExportText = await (
      await fetch(`${baseUrl}/api/messages/logs/export?session_id=s-one`, { headers: { Cookie: adminCookie } })
    ).text();
    const csvLines = csvExportText.trim().split(/\r?\n/);
    assert.ok(csvLines.length > 500, `Expected CSV export > 500 lines, got ${csvLines.length}`);

    // 5. Scheduled single messages: grace window while disconnected + contact variables + opt-out cancel
    await fetch(`${baseUrl}/api/sessions/s-one/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        phone_number: '081233445566',
        name: 'Ibu Ani',
        custom_fields: { poli: 'Poli Mata' },
      }),
    });
    await fetch(`${baseUrl}/api/sessions/s-one/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        phone_number: '081233445577',
        name: 'Pak OptOut',
        is_opted_out: true,
      }),
    });

    const pastIso = new Date(Date.now() - 30_000).toISOString();
    const schedOk = await (
      await fetch(`${baseUrl}/api/schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-one',
          target_number: '081233445566',
          content: 'Jadwal {{nama}} di {{poli}}',
          scheduled_at: pastIso,
        }),
      })
    ).json();
    const schedOptOut = await (
      await fetch(`${baseUrl}/api/schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-one',
          target_number: '081233445577',
          content: 'Tidak boleh terkirim',
          scheduled_at: pastIso,
        }),
      })
    ).json();

    // Simulate transient disconnect -> stays pending during 15m grace window!
    SessionManager._setState('s-one', { status: 'disconnected' });
    await SchedulerService.processDueSchedules();
    const graceRow = db.getScheduledMessageById(schedOk.data.id);
    assert.equal(graceRow.status, 'pending');
    assert.ok(graceRow.first_due_at, 'first_due_at must be stamped during grace window');

    // Reconnect session -> processes due schedule with hydrated variables, cancels opted-out schedule
    SessionManager._setState('s-one', { status: 'connected' });
    sentPayloads.length = 0;
    await SchedulerService.processDueSchedules();
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(db.getScheduledMessageById(schedOk.data.id).status, 'dispatched');
    assert.equal(db.getScheduledMessageById(schedOptOut.data.id).status, 'cancelled');
    assert.ok(sentPayloads.some((p) => p.message === 'Jadwal Ibu Ani di Poli Mata'));

    // 6. POST /api/messages/check-numbers verification
    SessionManager.clients.set('s-one', {
      removeAllListeners() {},
      destroy: async () => {},
      getNumberId: async (digits) =>
        digits === '628123456789' ? { _serialized: '628123456789@c.us' } : null,
    });
    const checkNumsRes = await fetch(`${baseUrl}/api/messages/check-numbers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-one',
        numbers: ['08123456789', '628999000111'],
      }),
    });
    assert.equal(checkNumsRes.status, 200);
    const checkNumsJson = await checkNumsRes.json();
    assert.equal(checkNumsJson.data.length, 2);
    assert.equal(checkNumsJson.data[0].registered, true);
    assert.equal(checkNumsJson.data[1].registered, false);
  } finally {
    SchedulerService.stop();
    SessionManager.clients.clear();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    SessionManager.getSessionGroups = originalGetGroups;
    QueueService.setSender(null);
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    process.env.MEDIA_STORAGE_PATH = prevMediaDir;
    process.env.CORS_ORIGIN = prevCors;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
