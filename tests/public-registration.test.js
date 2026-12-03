const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'pubreg-master-key';
process.env.AUTH_TOKEN_SECRET = 'pubreg-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { loginLimiter, registerLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Clean page routes, public self-registration, privilege safety, quota enforcement & admin toggle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-public-reg-'));
  const dbPath = path.join(tmpDir, 'pubreg.db');
  loginLimiter.attempts.clear();
  registerLimiter.clear();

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

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Clean SPA page routes all return 200 HTML with local assets & home/register markup
    for (const routePath of ['/', '/login', '/register', '/dashboard']) {
      const pageRes = await fetch(`${baseUrl}${routePath}`);
      assert.equal(pageRes.status, 200, `${routePath} should return 200`);
      const html = await pageRes.text();
      assert.ok(html.includes('id="homeView"'), `${routePath} contains #homeView`);
      assert.ok(html.includes('id="registerView"'), `${routePath} contains #registerView`);
      assert.ok(html.includes('id="loginView"'), `${routePath} contains #loginView`);
      assert.equal(html.includes('cdn.tailwindcss.com'), false);
    }

    // 1b. Auth vector assets & compiled CSS classes are served cleanly
    for (const assetPath of ['/images/auth-illustration.svg', '/images/auth-corner-cards.svg']) {
      const assetRes = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(assetRes.status, 200, `${assetPath} returns 200`);
      assert.match(assetRes.headers.get('content-type') || '', /svg/i);
      const svgText = await assetRes.text();
      assert.ok(svgText.includes('<svg'), `${assetPath} contains valid SVG root`);
    }
    const cssBuilt = fs.readFileSync(path.join(__dirname, '..', 'public', 'vendor', 'tailwind.min.css'), 'utf8');
    for (const cls of ['.app-auth-stage', '.app-auth-input', '.app-auth-btn-white', 'html.dark .app-auth-stage']) {
      assert.ok(cssBuilt.includes(cls), `Compiled CSS bundle includes ${cls}`);
    }
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const requiredId of [
      'tabLoginCredentials',
      'tabLoginApiKey',
      'loginCredentialsForm',
      'authForm',
      'login2faBox',
      'registerForm',
      'regPolicyInfo',
      'regClosedNotice',
      'btnForgotPasswordNote',
    ]) {
      assert.ok(indexHtml.includes(`id="${requiredId}"`), `index.html preserves #${requiredId}`);
    }
    assert.ok(indexHtml.includes('/images/auth-illustration.svg'));
    assert.ok(indexHtml.includes('/images/auth-corner-cards.svg'));

    // 2. Unauthenticated status exposes registration policy safely
    const initStatusRes = await fetch(`${baseUrl}/api/auth/status`);
    assert.equal(initStatusRes.status, 200);
    const initStatus = await initStatusRes.json();
    assert.equal(initStatus.authenticated, false);
    assert.equal(initStatus.registrationEnabled, true);
    assert.equal(initStatus.registrationDefaults.canCreateSessions, true);
    assert.equal(initStatus.registrationDefaults.maxSessions, 3);

    // 3. Reject invalid registration inputs & duplicate/reserved usernames
    const badNameRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'A',
        username: 'validuser',
        password: 'Password123',
        confirmPassword: 'Password123',
      }),
    });
    assert.equal(badNameRes.status, 400);

    const reservedRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'System User',
        username: 'system',
        password: 'Password123',
        confirmPassword: 'Password123',
      }),
    });
    assert.equal(reservedRes.status, 400);

    const mismatchRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Rina Marlina',
        username: 'rina_poli',
        password: 'Password123',
        confirmPassword: 'OtherPassword',
      }),
    });
    assert.equal(mismatchRes.status, 400);

    const dupAdminRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Fake Admin',
        username: 'ADMIN',
        password: 'Password123',
        confirmPassword: 'Password123',
      }),
    });
    assert.equal(dupAdminRes.status, 409);

    // 4. Successful registration ignores privilege-escalation fields in body and logs user in via HttpOnly cookie
    const regOkRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Dewi Anggraini',
        username: 'dewi.unit',
        password: 'UserPass123',
        confirmPassword: 'UserPass123',
        role: 'admin',
        max_sessions: 999,
        can_create_sessions: false,
      }),
    });
    assert.equal(regOkRes.status, 201);
    const regOkJson = await regOkRes.json();
    assert.equal(regOkJson.data.user.role, 'user');
    assert.equal(regOkJson.data.user.is_active, true);
    assert.equal(regOkJson.data.user.can_create_sessions, true);
    assert.equal(regOkJson.data.user.max_sessions, 3);
    const userCookie = extractCookie(regOkRes.headers.get('set-cookie'));
    assert.ok(userCookie.startsWith('wa_gw_token='));

    // Registered user is authenticated as regular user, cannot access /api/users, and can create sessions within quota
    const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: userCookie } });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.data.user.username, 'dewi.unit');

    const adminOnlyDeny = await fetch(`${baseUrl}/api/users`, { headers: { Cookie: userCookie } });
    assert.equal(adminOnlyDeny.status, 403);

    const createSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userCookie },
      body: JSON.stringify({ session_id: 'dewi-wa-1', account_name: 'WA Dewi' }),
    });
    assert.equal(createSessRes.status, 201);

    // 5. Admin disables public registration & sets new defaults
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractCookie(adminLoginRes.headers.get('set-cookie'));

    const disableRegRes = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        allow_public_registration: false,
        registration_default_can_create: false,
        registration_default_max_sessions: 1,
      }),
    });
    assert.equal(disableRegRes.status, 200);

    const closedStatus = await (await fetch(`${baseUrl}/api/auth/status`)).json();
    assert.equal(closedStatus.registrationEnabled, false);

    const closedRegAttempt = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Andi Saputra',
        username: 'andi.poli',
        password: 'UserPass123',
        confirmPassword: 'UserPass123',
      }),
    });
    assert.equal(closedRegAttempt.status, 403);

    // Re-enable with operator-only defaults (can_create = false, max = 1)
    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ allow_public_registration: true }),
    });

    const regOpRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Andi Saputra',
        username: 'andi.poli',
        password: 'UserPass123',
        confirmPassword: 'UserPass123',
      }),
    });
    assert.equal(regOpRes.status, 201);
    const regOpJson = await regOpRes.json();
    assert.equal(regOpJson.data.user.can_create_sessions, false);
    assert.equal(regOpJson.data.user.max_sessions, 1);

    const auditLogs = db.listAuditLogs({ action: 'auth.register', limit: 10 });
    assert.equal(auditLogs.length, 2);

    // 6. Registration rate limiter blocks rapid spam
    registerLimiter.clear();
    for (let i = 0; i < 10; i += 1) {
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ full_name: 'X', username: 'bad', password: '123' }),
      });
    }
    const throttledRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'X', username: 'bad', password: '123' }),
    });
    assert.equal(throttledRes.status, 429);
    assert.ok(throttledRes.headers.get('retry-after'));
  } finally {
    SessionManager.clients.clear();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
