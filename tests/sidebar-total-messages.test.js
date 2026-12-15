const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'sbtm-master-key';
process.env.AUTH_TOKEN_SECRET = 'sbtm-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0].trim();
}

test('Sidebar totalMessages API (RBAC + >99 uncapped) & frontend badge contract', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sidebartotal-'));
  const dbPath = path.join(tmpDir, 'sbtm.db');
  loginLimiter.attempts.clear();

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginAdmin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginAdmin.headers.get('set-cookie'));

    db.createSession({ session_id: 'sb-s1', account_name: 'Sesi 1', api_key: 'sb-key-1' });
    db.createSession({ session_id: 'sb-s2', account_name: 'Sesi 2', api_key: 'sb-key-2' });

    const createOpRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_sidebar',
        password: 'oppassword123',
        full_name: 'Operator Sidebar',
        role: 'user',
        can_create_sessions: false,
        max_sessions: 0,
        session_assignments: [{ session_id: 'sb-s1', permission: 'operator' }],
      }),
    });
    assert.equal(createOpRes.status, 201);

    const loginOp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_sidebar', password: 'oppassword123' }),
    });
    const opCookie = extractCookie(loginOp.headers.get('set-cookie'));

    // Insert 105 outbound messages in sb-s1 (60 API + 45 dashboard) and 15 in sb-s2; verify inbound is rejected
    const rejectedInbound = db.createMessageLog({
      session_id: 'sb-s1',
      direction: 'inbound',
      target_number: '628000000000',
      content: 'Private inbound skipped',
      status: 'received',
    });
    assert.equal(rejectedInbound, null);

    const batch1 = [];
    for (let i = 0; i < 60; i += 1) {
      batch1.push({
        session_id: 'sb-s1',
        direction: 'outbound',
        source_channel: 'api',
        target_number: `628111000${String(i).padStart(3, '0')}`,
        message_type: 'text',
        content: `API Outbound ${i}`,
        status: 'sent',
      });
    }
    for (let i = 0; i < 45; i += 1) {
      batch1.push({
        session_id: 'sb-s1',
        direction: 'outbound',
        target_number: `628222000${String(i).padStart(3, '0')}`,
        message_type: 'text',
        content: `Keluar ${i}`,
        status: 'sent',
      });
    }
    for (let i = 0; i < 15; i += 1) {
      batch1.push({
        session_id: 'sb-s2',
        direction: 'outbound',
        target_number: `628333000${String(i).padStart(3, '0')}`,
        message_type: 'text',
        content: `Sesi2 ${i}`,
        status: 'sent',
      });
    }
    db.createMessageLogsBulk(batch1);

    // Admin sees total 120 app/API outbound messages across both sessions (>99 uncapped)
    const adminUnread = await (
      await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(adminUnread.success, true);
    assert.equal(adminUnread.totalMessages, 120);
    assert.equal(adminUnread.data['sb-s1']?.unreadMessages || 0, 0);

    // Operator only has access to sb-s1 -> totalMessages 105
    const opUnread = await (
      await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: { Cookie: opCookie } })
    ).json();
    assert.equal(opUnread.success, true);
    assert.equal(opUnread.totalMessages, 105);

    // Per-session API key only sees sb-s2 -> totalMessages 15
    const keyUnread = await (
      await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: { 'X-API-Key': 'sb-key-2' } })
    ).json();
    assert.equal(keyUnread.success, true);
    assert.equal(keyUnread.totalMessages, 15);

    // Marking peers read changes unreadMessages but preserves totalMessages
    await fetch(`${baseUrl}/api/messages/inbox/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 'sb-s1', all: true }),
    });
    const afterRead = await (
      await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(afterRead.data['sb-s1']?.unreadMessages || 0, 0);
    assert.equal(afterRead.totalMessages, 120);

    // Frontend verification: sidebar pill renders totalMessages without 99+ cap
    const routerJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'router.js'), 'utf8');
    assert.match(routerJs, /export function getTotalSidebarMessages/);
    assert.match(routerJs, /const totalMessages = getTotalSidebarMessages\(\)/);
    assert.match(routerJs, /const countText = String\(totalMessages\)/);
    assert.match(routerJs, /item\.id === 'riwayat' && totalMessages > 0/);
    // Ensure sidebar pill block does not cap totalMessages with '99+'
    const navFnStart = routerJs.indexOf('export function renderNavMenus()');
    const navFnEnd = routerJs.indexOf('export function updateAuthChrome');
    const navFnBody = routerJs.slice(navFnStart, navFnEnd);
    assert.equal(navFnBody.includes('99+'), false, 'renderNavMenus must not cap sidebar totalMessages to 99+');

    const historyJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'history.js'), 'utf8');
    assert.match(historyJs, /state\.totalMessageCount = Math\.max\(0, Number\(res\.totalMessages/);
    assert.match(historyJs, /export function scheduleTotalMessageSync/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
