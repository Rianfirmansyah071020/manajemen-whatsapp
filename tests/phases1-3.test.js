const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'phase-master-key';
process.env.AUTH_TOKEN_SECRET = 'phase-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const AuthService = require('../src/services/AuthService');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Phases 1-3: pagination, CSV export, retry, queue pause/resume/drain, webhook logs, automation & system admin', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phases-test-'));
  const dbPath = path.join(tmpDir, 'phases.db');
  loginLimiter.attempts.clear();

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);
  const originalGetGroups = SessionManager.getSessionGroups.bind(SessionManager);

  const sentPayloads = [];
  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111999888' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  SessionManager.getSessionGroups = async () => [
    { id: '1203630001@g.us', name: 'Grup Koordinasi IGD', participantCount: 24 },
  ];
  QueueService.setSender(async (sid, payload) => {
    sentPayloads.push({ sid, ...payload });
    if (String(payload.message || '').includes('FORCE_FAIL')) {
      const err = new Error('Simulated permanent failure');
      err.nonRetryable = true;
      throw err;
    }
    return { waMessageId: `ph_${sid}_${payload.logId}`, to: `${payload.to}@c.us` };
  });

  // Start local webhook receiver server for webhook-test verification
  const receivedWebhooks = [];
  const webhookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      receivedWebhooks.push({
        event: req.headers['x-webhook-event'],
        signature: req.headers['x-webhook-signature'],
        body: raw ? JSON.parse(raw) : null,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true }));
    });
  });
  await new Promise((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
  const webhookUrl = `http://127.0.0.1:${webhookServer.address().port}/hook`;

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Default admin password reminder + change password
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.equal(loginJson.data.usingDefaultPassword, true);
    let adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    const statusBefore = await (await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(statusBefore.data.usingDefaultPassword, true);

    const changePw = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ currentPassword: 'admin12345', newPassword: 'StrongPassword99!' }),
    });
    assert.equal(changePw.status, 200);

    // Old JWT cookie issued before password change is revoked via token_version
    const oldStatusAfter = await (await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(oldStatusAfter.authenticated, false);

    adminCookie = extractCookie(changePw.headers.get('set-cookie')) || adminCookie;
    const statusAfter = await (await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: adminCookie } })).json();
    assert.equal(statusAfter.data.usingDefaultPassword, false);

    // Lower anti-ban delay via admin settings API for fast deterministic test runs
    const settingsUpdate = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        queue_min_delay_ms: 10,
        queue_max_delay_ms: 20,
        log_retention_days: 30,
        auto_prune_enabled: false,
      }),
    });
    assert.equal(settingsUpdate.status, 200);
    assert.deepEqual(QueueService.getDelayBounds(), { minDelayMs: 10, maxDelayMs: 20 });

    // Create two sessions: s-alpha (with webhookUrl) and s-beta
    const sAlpha = await (
      await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          account_name: 'Unit Alpha',
          category: 'ugd',
          webhook_url: webhookUrl,
        }),
      })
    ).json();
    assert.equal(sAlpha.success, true);

    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-beta', account_name: 'Unit Beta', category: 'poli' }),
    });

    // Create non-admin user with operator access to s-alpha only
    const opRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'petugas1',
        full_name: 'Petugas Satu',
        password: 'UserPass123!',
        role: 'user',
        session_assignments: [{ session_id: 's-alpha', permission: 'operator' }],
      }),
    });
    assert.equal(opRes.status, 201);

    const userLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'petugas1', password: 'UserPass123!' }),
    });
    const userCookie = extractCookie(userLogin.headers.get('set-cookie'));

    // Regular user cannot access /api/system/metrics
    const forbiddenMetrics = await fetch(`${baseUrl}/api/system/metrics`, {
      headers: { Cookie: userCookie },
    });
    assert.equal(forbiddenMetrics.status, 403);

    // 2. Groups endpoint + Webhook tester & delivery logs
    const groupsJson = await (
      await fetch(`${baseUrl}/api/sessions/s-alpha/groups`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(groupsJson.success, true);
    assert.equal(groupsJson.data[0].id, '1203630001@g.us');

    const hookTestRes = await (
      await fetch(`${baseUrl}/api/sessions/s-alpha/webhook-test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(hookTestRes.success, true);
    assert.equal(hookTestRes.data.delivered, true);
    assert.equal(hookTestRes.data.status, 200);
    assert.equal(receivedWebhooks.length, 1);
    assert.equal(receivedWebhooks[0].event, 'webhook.test');

    const hookLogsRes = await (
      await fetch(`${baseUrl}/api/sessions/s-alpha/webhook-logs`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(hookLogsRes.data.length, 1);
    assert.equal(hookLogsRes.data[0].event, 'webhook.test');

    // 3. History pagination, CSV export with formula neutralization, and Retry failed message
    const failedSend = await (
      await fetch(`${baseUrl}/api/messages/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          to: '081234567890',
          message: '=FORCE_FAIL() formula probe',
        }),
      })
    ).json();
    assert.equal(failedSend.success, true);

    await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-alpha', to: '081234567891', message: 'Antrean poli 01' }),
    });
    await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-beta', to: '081234567892', message: 'Antrean farmasi 02' }),
    });

    await new Promise((r) => setTimeout(r, 250));

    // Pagination page=1 limit=2 returns 2 rows and total >= 3
    const page1 = await (
      await fetch(`${baseUrl}/api/messages/logs?page=1&limit=2`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(page1.data.length, 2);
    assert.ok(page1.pagination.total >= 3);
    assert.ok(page1.pagination.totalPages >= 2);

    // Search q=farmasi returns s-beta message
    const filtered = await (
      await fetch(`${baseUrl}/api/messages/logs?q=farmasi`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(filtered.data.length, 1);
    assert.equal(filtered.data[0].session_id, 's-beta');

    // CSV Export neutralizes leading '=' against CSV formula injection
    const csvRes = await fetch(`${baseUrl}/api/messages/logs/export?session_id=s-alpha`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes("'=FORCE_FAIL()"));

    // Fix content via DB on failed log? Wait - retry uses oldLog.content, which contains FORCE_FAIL,
    // so let's verify retry creates a new logId & returns 202, and non-failed rejects with 400!
    const failedLogs = await (
      await fetch(`${baseUrl}/api/messages/logs?status=failed`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(failedLogs.data.length, 1);
    const failedId = failedLogs.data[0].id;

    const retryRes = await fetch(`${baseUrl}/api/messages/retry/${failedId}`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(retryRes.status, 202);

    const sentLogs = await (
      await fetch(`${baseUrl}/api/messages/logs?status=sent`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.ok(sentLogs.data.length >= 1);
    const badRetry = await fetch(`${baseUrl}/api/messages/retry/${sentLogs.data[0].id}`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(badRetry.status, 400);

    await new Promise((r) => setTimeout(r, 100));

    // 4. Per-session Queue Pause, Isolation, Resume, Drain
    const pauseRes = await (
      await fetch(`${baseUrl}/api/messages/queues/s-alpha/pause`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.equal(pauseRes.data.queues['s-alpha'].paused, true);

    const countBeforePause = sentPayloads.filter((p) => p.sid === 's-alpha').length;
    await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-alpha', to: '0819000001', message: 'Ditahan saat pause' }),
    });
    // s-beta should NOT be affected by s-alpha pause
    await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-beta', to: '0819000002', message: 'Beta tetap jalan' }),
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sentPayloads.filter((p) => p.sid === 's-alpha').length, countBeforePause);
    assert.ok(sentPayloads.some((p) => p.sid === 's-beta' && p.message === 'Beta tetap jalan'));

    // Drain while paused clears pending jobs; or resume first to dispatch then pause+drain
    await fetch(`${baseUrl}/api/messages/queues/s-alpha/resume`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(sentPayloads.some((p) => p.sid === 's-alpha' && p.message === 'Ditahan saat pause'));

    await fetch(`${baseUrl}/api/messages/queues/s-alpha/pause`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-alpha',
        recipients: [
          { to: '08111', message: 'Batch A' },
          { to: '08112', message: 'Batch B' },
        ],
      }),
    });
    const drainJson = await (
      await fetch(`${baseUrl}/api/messages/queues/s-alpha/drain`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.equal(drainJson.data.clearedCount, 2);

    // Resume s-alpha for subsequent tests
    await fetch(`${baseUrl}/api/messages/queues/s-alpha/resume`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });

    // 5. Templates, Auto-Reply Engine, & Scheduled Messages
    const tplCreate = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: 'Sapaan Pagi', category: 'info', body: 'Halo {{nama}}, jadwal hari ini...' }),
    });
    assert.equal(tplCreate.status, 201);
    const tplId = (await tplCreate.json()).data.id;

    // Regular user cannot delete admin-owned template
    const denyTplDelete = await fetch(`${baseUrl}/api/templates/${tplId}`, {
      method: 'DELETE',
      headers: { Cookie: userCookie },
    });
    assert.equal(denyTplDelete.status, 403);

    // Auto-reply rules: one contains, one exact, one inactive
    await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-alpha',
        keyword: 'info poli',
        match_type: 'contains',
        reply_text: 'Poli buka jam 08.00 - 14.00 WIB.',
      }),
    });
    const inactiveRule = await (
      await fetch(`${baseUrl}/api/auto-replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          keyword: 'rahasia',
          match_type: 'exact',
          reply_text: 'Tidak boleh terkirim',
        }),
      })
    ).json();
    await fetch(`${baseUrl}/api/auto-replies/${inactiveRule.data.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ is_active: false }),
    });

    const beforeAutoCount = sentPayloads.length;
    await SessionManager._handleAutoReply('s-alpha', '628520000111@c.us', 'Halo, minta Info Poli dong');
    await SessionManager._handleAutoReply('s-alpha', '628520000111@c.us', 'rahasia');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sentPayloads.length, beforeAutoCount + 1);
    assert.equal(sentPayloads[sentPayloads.length - 1].message, 'Poli buka jam 08.00 - 14.00 WIB.');

    // Scheduled messages: due message gets dispatched by SchedulerService.processDueSchedules()
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    const dueSched = await (
      await fetch(`${baseUrl}/api/schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          target_number: '0819888777',
          content: 'Pengingat kontrol terjadwal',
          scheduled_at: pastIso,
        }),
      })
    ).json();
    assert.equal(dueSched.success, true);

    const cancelSched = await (
      await fetch(`${baseUrl}/api/schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          target_number: '0819888778',
          content: 'Jadwal yang dibatalkan',
          scheduled_at: futureIso,
        }),
      })
    ).json();
    await fetch(`${baseUrl}/api/schedules/${cancelSched.data.id}/cancel`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });

    const procResult = await SchedulerService.processDueSchedules();
    assert.equal(procResult.processed, 1);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(sentPayloads.some((p) => p.message === 'Pengingat kontrol terjadwal'));

    const allSchedules = await (
      await fetch(`${baseUrl}/api/schedules`, { headers: { Cookie: adminCookie } })
    ).json();
    const sDueRow = allSchedules.data.find((x) => x.id === dueSched.data.id);
    const sCancelRow = allSchedules.data.find((x) => x.id === cancelSched.data.id);
    assert.equal(sDueRow.status, 'dispatched');
    assert.equal(sCancelRow.status, 'cancelled');

    // 6. System Audit Logs + Metrics + Manual Log Pruning
    const metricsJson = await (
      await fetch(`${baseUrl}/api/system/metrics`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(metricsJson.success, true);
    assert.ok(metricsJson.data.memoryUsageMB.rss > 0);

    const auditJson = await (
      await fetch(`${baseUrl}/api/system/audit-logs?limit=50`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.ok(auditJson.data.some((row) => row.action === 'auth.change_password'));
    assert.ok(auditJson.data.some((row) => row.action === 'queue.drain'));

    // Insert one artificially old log (60 days ago) and verify prune with days=30 removes only old rows
    db.getDb()
      .prepare(
        "INSERT INTO message_logs (session_id, direction, target_number, content, status, created_at) VALUES (?, 'outbound', '0812', 'Old row', 'sent', datetime('now', '-60 days'))"
      )
      .run('s-alpha');

    const pruneJson = await (
      await fetch(`${baseUrl}/api/system/logs/prune`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ days: 30 }),
      })
    ).json();
    assert.equal(pruneJson.success, true);
    assert.equal(pruneJson.data.messageLogsDeleted, 1);
  } finally {
    SchedulerService.stop();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    SessionManager.getSessionGroups = originalGetGroups;
    QueueService.setSender(null);
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => webhookServer.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
