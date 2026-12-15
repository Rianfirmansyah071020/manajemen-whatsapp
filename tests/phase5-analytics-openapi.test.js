const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'phase5-master-key';
process.env.AUTH_TOKEN_SECRET = 'phase5-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Phase 5: Operational Analytics API (RBAC, Funnel, Top Auto-Reply, WIB Heatmap, Quotas), OpenAPI v2 & Postman v2.1', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phase5-'));
  const dbPath = path.join(tmpDir, 'phase5.db');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (sid) => db.deleteSession(sid);

  let server;
  let io;

  try {
    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminHeaders = {
      Cookie: extractCookie(adminLoginRes.headers.get('set-cookie')),
      'Content-Type': 'application/json',
    };

    // Create two sessions and an operator assigned ONLY to s-p5-1
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-p5-1',
        account_name: 'Sesi Analitik 1',
        warmup_enabled: true,
        warmup_initial_limit: 25,
      }),
    });
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-p5-2',
        account_name: 'Sesi Analitik 2',
        daily_limit: 100,
      }),
    });

    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'op_p5',
        full_name: 'Operator P5',
        password: 'password123',
        role: 'user',
        session_assignments: [{ session_id: 's-p5-1', permission: 'operator' }],
      }),
    });
    const opLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_p5', password: 'password123' }),
    });
    const opHeaders = { Cookie: extractCookie(opLoginRes.headers.get('set-cookie')) };

    // Seed message_logs across funnel states and sessions
    db.createMessageLog({ session_id: 's-p5-1', direction: 'outbound', target_number: '628111', status: 'queued' });
    db.createMessageLog({ session_id: 's-p5-1', direction: 'outbound', target_number: '628112', status: 'sent' });
    db.createMessageLog({ session_id: 's-p5-1', direction: 'outbound', target_number: '628113', status: 'delivered' });
    db.createMessageLog({ session_id: 's-p5-1', direction: 'outbound', target_number: '628114', status: 'read', triggered_by: 'auto_reply' });
    db.createMessageLog({ session_id: 's-p5-1', direction: 'outbound', target_number: '628115', status: 'failed' });
    const rejectedInbound = db.createMessageLog({ session_id: 's-p5-1', direction: 'inbound', target_number: '628114', status: 'received' });
    assert.equal(rejectedInbound, null);
    db.createMessageLog({ session_id: 's-p5-2', direction: 'outbound', target_number: '628222', status: 'read' });

    const ar1 = db.createAutoReply({ session_id: 's-p5-1', keyword: 'info poli', reply_text: 'Buka 08.00' });
    db.incrementAutoReplyHitCount(ar1.id);
    db.incrementAutoReplyHitCount(ar1.id);
    db.incrementAutoReplyHitCount(ar1.id);
    const ar2 = db.createAutoReply({ session_id: 's-p5-2', keyword: 'igd 24 jam', reply_text: 'Siap' });
    db.incrementAutoReplyHitCount(ar2.id);

    // 1. Admin analytics across all sessions
    const adminAnalytics = await (
      await fetch(`${baseUrl}/api/messages/analytics?days=7`, { headers: adminHeaders })
    ).json();
    assert.equal(adminAnalytics.data.funnel.totalOutbound, 6);
    assert.equal(adminAnalytics.data.funnel.sent, 4); // sent, delivered, read, read
    assert.equal(adminAnalytics.data.funnel.delivered, 3); // delivered, read, read
    assert.equal(adminAnalytics.data.funnel.readOrPlayed, 2);
    assert.equal(adminAnalytics.data.funnel.failed, 1);
    assert.equal(adminAnalytics.data.funnel.totalInbound, 0);
    assert.equal(adminAnalytics.data.funnel.autoRepliesTriggered, 1);
    assert.equal(adminAnalytics.data.hourlyWib.length, 24);
    assert.ok(Array.isArray(adminAnalytics.data.dailyChart) && adminAnalytics.data.dailyChart.length === 7);
    const adminChartTotals = adminAnalytics.data.dailyChart.reduce(
      (acc, d) => ({
        sent: acc.sent + Number(d.sent || 0),
        inbound: acc.inbound + Number(d.inbound || 0),
        failed: acc.failed + Number(d.failed || 0),
        total: acc.total + Number(d.total || 0),
      }),
      { sent: 0, inbound: 0, failed: 0, total: 0 }
    );
    assert.equal(adminChartTotals.sent, 4);
    assert.equal(adminChartTotals.inbound, 0);
    assert.equal(adminChartTotals.failed, 1);
    assert.equal(adminAnalytics.data.topAutoReplies[0].keyword, 'info poli');
    assert.equal(adminAnalytics.data.topAutoReplies[0].hit_count, 3);
    assert.equal(adminAnalytics.data.sessionQuotas.length, 2);

    // 2. Operator analytics scoped ONLY to s-p5-1 (cannot see s-p5-2!)
    const opAnalytics = await (
      await fetch(`${baseUrl}/api/messages/analytics?days=7`, { headers: opHeaders })
    ).json();
    assert.equal(opAnalytics.data.funnel.totalOutbound, 5);
    assert.ok(Array.isArray(opAnalytics.data.dailyChart) && opAnalytics.data.dailyChart.length === 7);
    const opChartTotals = opAnalytics.data.dailyChart.reduce(
      (acc, d) => ({
        sent: acc.sent + Number(d.sent || 0),
        inbound: acc.inbound + Number(d.inbound || 0),
        failed: acc.failed + Number(d.failed || 0),
      }),
      { sent: 0, inbound: 0, failed: 0 }
    );
    assert.equal(opChartTotals.sent, 3);
    assert.equal(opChartTotals.inbound, 0);
    assert.equal(opChartTotals.failed, 1);
    assert.equal(opAnalytics.data.sessionQuotas.length, 1);
    assert.equal(opAnalytics.data.sessionQuotas[0].session_id, 's-p5-1');
    assert.equal(opAnalytics.data.sessionQuotas[0].warmupEnabled, true);
    assert.equal(opAnalytics.data.sessionQuotas[0].effectiveDailyLimit, 25);

    const opCrossRes = await fetch(`${baseUrl}/api/messages/analytics?session_id=s-p5-2`, { headers: opHeaders });
    assert.equal(opCrossRes.status, 403);

    // 2b. Message tokens endpoint with UI default query (?page=1&limit=200)
    const adminTokensRes = await fetch(`${baseUrl}/api/message-tokens?page=1&limit=200`, { headers: adminHeaders });
    assert.equal(adminTokensRes.status, 200);
    const adminTokensJson = await adminTokensRes.json();
    assert.equal(adminTokensJson.success, true);
    assert.ok(Array.isArray(adminTokensJson.data) && adminTokensJson.data.length > 0);

    const opTokensRes = await fetch(`${baseUrl}/api/message-tokens?page=1&limit=200`, { headers: opHeaders });
    assert.equal(opTokensRes.status, 200);
    const opTokensJson = await opTokensRes.json();
    assert.equal(opTokensJson.success, true);
    assert.ok(Array.isArray(opTokensJson.data));

    // 3. Modular OpenAPI 3.0.3 lists all Fase 1-5 endpoints
    const openApiRes = await fetch(`${baseUrl}/api/docs/openapi.json`);
    assert.equal(openApiRes.status, 200);
    const spec = await openApiRes.json();
    assert.equal(spec.openapi, '3.0.3');
    for (const p of [
      '/api/sessions/{sessionId}/stop',
      '/api/sessions/{sessionId}/groups',
      '/api/sessions/{sessionId}/groups/{groupId}/invite/revoke',
      '/api/sessions/{sessionId}/contacts/blocked',
      '/api/sessions/{sessionId}/status',
      '/api/sessions/{sessionId}/wa-profile',
      '/api/sessions/{sessionId}/contacts/profile',
      '/api/sessions/{sessionId}/contacts/block',
      '/api/sessions/{sessionId}/contacts/duplicates',
      '/api/sessions/{sessionId}/contacts/merge',
      '/api/messages/analytics',
      '/api/message-tokens',
      '/api/messages/inbox/agents',
      '/api/messages/conversations/{peer}/meta',
      '/api/messages/conversations/{peer}/notes',
      '/api/messages/notes/{noteId}',
      '/api/messages/conversations/{peer}/archive',
      '/api/messages/conversations/{peer}/mute',
      '/api/messages/star',
      '/api/auth/2fa/verify-login',
      '/api/auth/2fa/setup',
      '/api/auth/2fa/enable',
      '/api/auth/2fa/disable',
      '/api/system/blocklist',
      '/api/docs/postman.json',
    ]) {
      assert.ok(spec.paths[p], `OpenAPI spec missing Fase 1-5 path: ${p}`);
    }

    // 4. Postman Collection v2.1 auto-generated export
    const postmanRes = await fetch(`${baseUrl}/api/docs/postman.json`);
    assert.equal(postmanRes.status, 200);
    const postman = await postmanRes.json();
    assert.equal(postman.info.schema, 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json');
    assert.equal(postman.auth.type, 'apikey');
    assert.ok(Array.isArray(postman.variable) && postman.variable.some((v) => v.key === 'baseUrl'));
    assert.ok(Array.isArray(postman.item) && postman.item.length >= 6);
  } finally {
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    if (typeof SessionManager.stopIdleSweeper === 'function') SessionManager.stopIdleSweeper();
    await QueueService.shutdown();
    io?.close?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
