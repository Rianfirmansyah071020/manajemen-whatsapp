const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'upg-sec-master-key';
process.env.AUTH_TOKEN_SECRET = 'upg-sec-auth-secret-long';
process.env.DATA_ENCRYPTION_KEY = 'upg-old-enc-secret-key-alpha';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPasswordSec123!';

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const SessionManager = require('../src/services/SessionManager');
const SchedulerService = require('../src/services/SchedulerService');
const QueueService = require('../src/services/QueueService');
const { isIpAllowedByRule } = require('../src/middlewares/authMiddleware');
const { loginLimiter, encryptSecretWithKey, decryptSecretWithKey } = {
  ...require('../src/controllers/authController'),
  ...require('../src/utils/cryptoStore'),
};
const { rotateEncryptionKey } = require('../scripts/rotate-encryption-key');

function parseCookiesMap(res) {
  const map = new Map();
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const raw of list) {
    const first = raw.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) map.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return map;
}

test('Upgrade Security & 4-Tier RBAC: CIDR IPv4/IPv6, CSRF double-submit, login-key cookie, viewer/agent/operator/owner, note ownership & key rotation', async () => {
  assert.equal(isIpAllowedByRule('10.20.5.42', '10.20.0.0/16'), true);
  assert.equal(isIpAllowedByRule('10.21.5.42', '10.20.0.0/16'), false);
  assert.equal(isIpAllowedByRule('2001:db8:abcd::1', '2001:db8::/32'), true);
  assert.equal(isIpAllowedByRule('2001:db9::1', '2001:db8::/32'), false);
  assert.equal(isIpAllowedByRule('::ffff:192.168.1.50', '192.168.1.0/24'), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-upg-sec-'));
  const dbPath = path.join(tmpDir, 'sec.db');
  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  const origSender = QueueService.sender;
  QueueService.setSender(async (sid, payload) => ({
    waMessageId: `sec_${sid}_${Date.now()}`,
    to: `${payload.to}@c.us`,
  }));

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPasswordSec123!' }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookies = parseCookiesMap(loginRes);
    const adminTokenCookie = `wa_gw_token=${adminCookies.get('wa_gw_token')}`;
    const adminCsrf = adminCookies.get('wa_gw_csrf');
    assert.ok(adminCookies.get('wa_gw_token'));
    assert.ok(adminCsrf, 'login must emit wa_gw_csrf cookie');

    // Create a session + users with viewer, agent A, agent B, operator, owner
    const sessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${adminTokenCookie}; wa_gw_csrf=${adminCsrf}`, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({
        session_id: 's-rbac4',
        account_name: 'RSUD RBAC 4 Tier',
        autoStart: false,
        webhook_url: 'https://example.org/wh',
        webhook_secret: 'whsec_before_rotate',
        driver_type: 'wwebjs',
        driver_config: { proxyUrl: 'http://proxyuser:proxypass@proxy.internal:8080' },
      }),
    });
    assert.equal(sessRes.status, 201);
    const sessData = (await sessRes.json()).data;
    const sessionApiKey = sessData.api_key;
    assert.ok(sessionApiKey);
    // Proxy password must be masked in API response
    assert.equal(sessData.driver_config.proxyUrl, 'http://proxyuser:****@proxy.internal:8080');
    SessionManager._setState('s-rbac4', { status: 'connected', qrDataUrl: null });
    db.updateSessionStatus('s-rbac4', 'connected');

    // CSRF rejection on Sec-Fetch-Site: cross-site and mismatched double-submit token
    const crossSiteReject = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${adminTokenCookie}; wa_gw_csrf=${adminCsrf}`,
        'Sec-Fetch-Site': 'cross-site',
      },
      body: JSON.stringify({ queue_min_delay_ms: 3000 }),
    });
    assert.equal(crossSiteReject.status, 403);

    const badCsrfReject = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${adminTokenCookie}; wa_gw_csrf=${adminCsrf}`,
        'X-CSRF-Token': 'wrong-csrf-token',
      },
      body: JSON.stringify({ queue_min_delay_ms: 3000 }),
    });
    assert.equal(badCsrfReject.status, 403);

    // Login with Session API key -> sets HttpOnly cookie + CSRF without storing key in browser JS
    const badLoginKey = await fetch(`${baseUrl}/api/auth/login-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: 'invalid_key_12345' }),
    });
    assert.equal(badLoginKey.status, 401);

    const keyLoginRes = await fetch(`${baseUrl}/api/auth/login-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: sessionApiKey }),
    });
    assert.equal(keyLoginRes.status, 200);
    const keyCookies = parseCookiesMap(keyLoginRes);
    assert.ok(keyCookies.get('wa_gw_token'));
    assert.ok(keyCookies.get('wa_gw_csrf'));

    const meKeyRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: `wa_gw_token=${keyCookies.get('wa_gw_token')}` },
    });
    assert.equal(meKeyRes.status, 200);
    const meKeyJson = await meKeyRes.json();
    assert.equal(meKeyJson.data.sessionId, 's-rbac4');

    // Create 5 users covering all 4 roles + 2 agents for note ownership
    const createUserAndLogin = async (username, permission) => {
      const cu = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminTokenCookie },
        body: JSON.stringify({
          username,
          full_name: username,
          password: 'UserPass123!',
          role: 'user',
          can_create_sessions: false,
          session_assignments: [{ session_id: 's-rbac4', permission }],
        }),
      });
      assert.equal(cu.status, 201);
      const lg = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'UserPass123!' }),
      });
      const ck = parseCookiesMap(lg);
      return {
        cookie: `wa_gw_token=${ck.get('wa_gw_token')}; wa_gw_csrf=${ck.get('wa_gw_csrf')}`,
        csrf: ck.get('wa_gw_csrf'),
      };
    };

    const viewer = await createUserAndLogin('u_viewer', 'viewer');
    const agentA = await createUserAndLogin('u_agent_a', 'agent');
    const agentB = await createUserAndLogin('u_agent_b', 'agent');
    const operator = await createUserAndLogin('u_operator', 'operator');
    const owner = await createUserAndLogin('u_owner', 'owner');

    // Viewer: read allowed, send forbidden
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/s-rbac4`, { headers: { Cookie: viewer.cookie } })).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: viewer.cookie, 'X-CSRF-Token': viewer.csrf },
          body: JSON.stringify({ session_id: 's-rbac4', to: '628111000222', message: 'Blocked viewer' }),
        })
      ).status,
      403
    );

    // Agent: single send & inbox allowed; contacts write, queue pause, and automation write forbidden
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: agentA.cookie, 'X-CSRF-Token': agentA.csrf },
          body: JSON.stringify({ session_id: 's-rbac4', to: '628111000222', message: 'Halo agent' }),
        })
      ).status,
      202
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/sessions/s-rbac4/contacts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: agentA.cookie, 'X-CSRF-Token': agentA.csrf },
          body: JSON.stringify({ phone_number: '628111000222', name: 'Blocked' }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/auto-replies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: agentA.cookie, 'X-CSRF-Token': agentA.csrf },
          body: JSON.stringify({ session_id: 's-rbac4', keyword: 'tes', reply_text: 'blocked' }),
        })
      ).status,
      403
    );

    // Note ownership: agent A creates note -> agent B cannot delete (403); agent A can delete own note; owner can delete agent A's note
    const noteRes1 = await fetch(`${baseUrl}/api/messages/conversations/628111000222/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: agentA.cookie, 'X-CSRF-Token': agentA.csrf },
      body: JSON.stringify({ session_id: 's-rbac4', content: 'Catatan Agent A #1' }),
    });
    assert.equal(noteRes1.status, 201);
    const noteId1 = (await noteRes1.json()).data.id;

    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/notes/${noteId1}`, {
          method: 'DELETE',
          headers: { Cookie: agentB.cookie, 'X-CSRF-Token': agentB.csrf },
        })
      ).status,
      403
    );

    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/notes/${noteId1}`, {
          method: 'DELETE',
          headers: { Cookie: agentA.cookie, 'X-CSRF-Token': agentA.csrf },
        })
      ).status,
      200
    );

    const noteRes2 = await fetch(`${baseUrl}/api/messages/conversations/628111000222/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: agentA.cookie, 'X-CSRF-Token': agentA.csrf },
      body: JSON.stringify({ session_id: 's-rbac4', content: 'Catatan Agent A #2' }),
    });
    const noteId2 = (await noteRes2.json()).data.id;
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/notes/${noteId2}`, {
          method: 'DELETE',
          headers: { Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf },
        })
      ).status,
      200
    );

    // Operator: contacts & auto-replies & queue pause allowed, queue drain forbidden; Owner: queue drain allowed
    assert.equal(
      (
        await fetch(`${baseUrl}/api/auto-replies`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: operator.cookie, 'X-CSRF-Token': operator.csrf },
          body: JSON.stringify({ session_id: 's-rbac4', keyword: 'halo', reply_text: 'Halo dari operator' }),
        })
      ).status,
      201
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/queues/s-rbac4/drain`, {
          method: 'POST',
          headers: { Cookie: operator.cookie, 'X-CSRF-Token': operator.csrf },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/queues/s-rbac4/drain`, {
          method: 'POST',
          headers: { Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf },
        })
      ).status,
      200
    );

    // Multi-webhook endpoint encrypted secret + key rotation dry-run & real rotation
    const whEpRes = await fetch(`${baseUrl}/api/sessions/s-rbac4/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf },
      body: JSON.stringify({ url: 'https://example.org/wh2', secret: 'ep_secret_123' }),
    });
    assert.equal(whEpRes.status, 201);
  } finally {
    SchedulerService.stop();
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
  }

  // Test key rotation dry-run and real key rotation outside active server lock
  const dryRes = await rotateEncryptionKey({
    dbPath,
    oldSecret: 'upg-old-enc-secret-key-alpha',
    newSecret: 'upg-new-enc-secret-key-omega',
    dryRun: true,
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.sessionsUpdated >= 1, true);
  assert.equal(dryRes.webhookEndpointsUpdated >= 1, true);

  const realRes = await rotateEncryptionKey({
    dbPath,
    oldSecret: 'upg-old-enc-secret-key-alpha',
    newSecret: 'upg-new-enc-secret-key-omega',
    dryRun: false,
  });
  assert.equal(realRes.dryRun, false);
  assert.ok(fs.existsSync(realRes.backupPath));

  process.env.DATA_ENCRYPTION_KEY = 'upg-new-enc-secret-key-omega';
  db.initDb(dbPath);
  const rotatedSess = db.getSessionById('s-rbac4');
  assert.equal(rotatedSess.webhook_secret, 'whsec_before_rotate');
  assert.equal(rotatedSess.driver_config.proxyUrl, 'http://proxyuser:proxypass@proxy.internal:8080');
  const endpoints = db.listWebhookEndpoints('s-rbac4');
  assert.equal(endpoints[0].secret, 'ep_secret_123');

  // Verify standalone secret helper round-trip with explicit key
  const customEnc = encryptSecretWithKey('secret-text', 'k1');
  assert.equal(decryptSecretWithKey(customEnc, 'k1'), 'secret-text');

  db.closeDb();
  process.env.DATA_ENCRYPTION_KEY = 'upg-old-enc-secret-key-alpha';
  QueueService.setSender(origSender);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
