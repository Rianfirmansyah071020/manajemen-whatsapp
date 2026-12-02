const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'rbac-master-key';
process.env.AUTH_TOKEN_SECRET = 'rbac-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'superadmin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPass123!';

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

test('RBAC Pola A (Admin assign operator) + Pola B (Self-service quota) + External X-API-Key + Rate limit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-rbac-test-'));
  const dbPath = path.join(tmpDir, 'rbac.db');
  loginLimiter.attempts.clear();

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);

  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111222333' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  QueueService.setSender(async (sid, payload) => ({
    waMessageId: `rbac_${sid}_${payload.logId}`,
    to: `${payload.to}@c.us`,
  }));

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Initial admin login sets HttpOnly cookie and /api/auth/me works.
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'superadmin', password: 'AdminPass123!' }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookieValue(adminLogin.headers.get('set-cookie'));
    assert.ok(adminCookie.startsWith(`${AuthService.COOKIE_NAME}=`));

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.data.user.role, 'admin');

    // 2. Admin creates two WhatsApp sessions: wa-igd and wa-farmasi.
    const resIgd = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'wa-igd', account_name: 'Layanan IGD', category: 'igd' }),
    });
    assert.equal(resIgd.status, 201);
    const igdApiKey = (await resIgd.json()).data.api_key;

    const resFarmasi = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'wa-farmasi', account_name: 'Unit Farmasi', category: 'farmasi' }),
    });
    assert.equal(resFarmasi.status, 201);

    // 3. POLA A: Admin creates strict operator user (can_create_sessions: false) and assigns wa-igd only.
    const createOp = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_igd',
        full_name: 'Petugas IGD',
        password: 'OpPassword123',
        role: 'user',
        can_create_sessions: false,
        max_sessions: 0,
        session_assignments: [{ session_id: 'wa-igd', permission: 'operator' }],
      }),
    });
    assert.equal(createOp.status, 201);

    const opLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_igd', password: 'OpPassword123' }),
    });
    assert.equal(opLogin.status, 200);
    const opCookie = extractCookieValue(opLogin.headers.get('set-cookie'));

    // Operator cannot list users or create sessions.
    assert.equal(
      (await fetch(`${baseUrl}/api/users`, { headers: { Cookie: opCookie } })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: opCookie },
          body: JSON.stringify({ session_id: 'op-own', account_name: 'Blocked' }),
        })
      ).status,
      403
    );

    // Operator sees ONLY wa-igd.
    const opSessions = await (
      await fetch(`${baseUrl}/api/sessions`, { headers: { Cookie: opCookie } })
    ).json();
    assert.equal(opSessions.data.length, 1);
    assert.equal(opSessions.data[0].session_id, 'wa-igd');
    assert.equal(opSessions.data[0].my_permission, 'operator');

    // Operator can send message on wa-igd, cannot access wa-farmasi, cannot edit/delete wa-igd.
    const opSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({ session_id: 'wa-igd', to: '628123456789', message: 'Info IGD', delayMs: 0 }),
    });
    assert.equal(opSend.status, 202);

    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: opCookie },
          body: JSON.stringify({ session_id: 'wa-farmasi', to: '628123456789', message: 'Denied' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions/wa-igd`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: opCookie },
          body: JSON.stringify({ account_name: 'Blocked Edit' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions/wa-igd`, {
          method: 'DELETE',
          headers: { Cookie: opCookie },
        })
      ).status,
      403
    );

    // 4. POLA B: Admin creates user with self-service creation enabled (max_sessions: 1).
    const createPoli = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'staff_poli',
        full_name: 'Staf Poli',
        password: 'PoliPassword123',
        role: 'user',
        can_create_sessions: true,
        max_sessions: 1,
      }),
    });
    assert.equal(createPoli.status, 201);

    const poliLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'staff_poli', password: 'PoliPassword123' }),
    });
    const poliCookie = extractCookieValue(poliLogin.headers.get('set-cookie'));

    // Self-create 1st session succeeds and grants owner permission.
    const poliCreate1 = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: poliCookie },
      body: JSON.stringify({ session_id: 'wa-poli-1', account_name: 'Poli Umum' }),
    });
    assert.equal(poliCreate1.status, 201);
    assert.equal((await poliCreate1.json()).data.my_permission, 'owner');

    // Self-create 2nd session hits quota=1 -> 403.
    const poliCreate2 = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: poliCookie },
      body: JSON.stringify({ session_id: 'wa-poli-2', account_name: 'Poli Gigi' }),
    });
    assert.equal(poliCreate2.status, 403);

    // Owner CAN edit and delete their own session.
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions/wa-poli-1`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: poliCookie },
          body: JSON.stringify({ account_name: 'Poli Umum Updated' }),
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions/wa-poli-1`, {
          method: 'DELETE',
          headers: { Cookie: poliCookie },
        })
      ).status,
      200
    );

    // 5. External app integration via X-API-Key remains intact and logs triggered_by.
    const extSend = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': igdApiKey },
      body: JSON.stringify({ to: '628999888777', message: 'Integrasi SIMRS', delayMs: 0 }),
    });
    assert.equal(extSend.status, 202);

    await new Promise((r) => setTimeout(r, 80));
    const opLogs = await (
      await fetch(`${baseUrl}/api/messages/logs`, { headers: { Cookie: opCookie } })
    ).json();
    assert.ok(opLogs.data.every((l) => l.session_id === 'wa-igd'));
    assert.ok(opLogs.data.some((l) => l.triggered_by === 'user:op_igd'));
    assert.ok(opLogs.data.some((l) => l.triggered_by === 'apikey:wa-igd'));

    // 6. Change password works for logged-in user.
    const chgRes = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({ currentPassword: 'OpPassword123', newPassword: 'NewOpPassword456' }),
    });
    assert.equal(chgRes.status, 200);

    // 7. Last active admin cannot be demoted or deleted.
    const adminId = meJson.data.user.id;
    assert.equal(
      (
        await fetch(`${baseUrl}/api/users/${adminId}`, {
          method: 'DELETE',
          headers: { Cookie: adminCookie },
        })
      ).status,
      400
    );

    // 8. Brute-force protection locks after 5 wrong login attempts.
    for (let i = 0; i < 5; i += 1) {
      const bad = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'op_igd', password: 'WrongPassword' }),
      });
      assert.equal(bad.status, 401);
    }
    const locked = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_igd', password: 'NewOpPassword456' }),
    });
    assert.equal(locked.status, 429);
  } finally {
    loginLimiter.attempts.clear();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
