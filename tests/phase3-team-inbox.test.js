const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');

function connectRawSocket(baseUrl, apiKey) {
  return new Promise((resolve, reject) => {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/socket.io/?EIO=4&transport=websocket';
    const ws = new WebSocket(wsUrl);
    const events = [];
    const timer = setTimeout(() => reject(new Error('Socket connect timeout')), 4000);
    ws.addEventListener('message', (ev) => {
      const msg = String(ev.data || '');
      if (msg.startsWith('0')) {
        ws.send('40' + JSON.stringify({ apiKey }));
      } else if (msg.startsWith('40')) {
        clearTimeout(timer);
        resolve({
          ws,
          events,
          emit: (eventName, payload) => ws.send('42' + JSON.stringify([eventName, payload])),
          close: () => ws.close(),
        });
      } else if (msg === '2') {
        ws.send('3');
      } else if (msg.startsWith('42')) {
        try {
          const [evt, data] = JSON.parse(msg.slice(2));
          events.push({ evt, data });
        } catch {}
      }
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'phase3-master-key';
process.env.AUTH_TOKEN_SECRET = 'phase3-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';
process.env.COOKIE_SECURE = 'false';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const { resolveExecutablePath } = require('../src/services/drivers/WwebjsDriver');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Phase 3: Team Inbox assign/ticket/notes, star/archive/mute, contact profile/block, global opt-out, merge & Socket presence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phase3-'));
  const dbPath = path.join(tmpDir, 'phase3.db');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  const waCalls = [];

  const fakeMsg = {
    id: { _serialized: 'true_628111222333@c.us_MSGSTAR1' },
    star: async () => {
      waCalls.push(['star']);
    },
    unstar: async () => {
      waCalls.push(['unstar']);
    },
  };
  const fakeChat = {
    archive: async () => {
      waCalls.push(['archive']);
    },
    unarchive: async () => {
      waCalls.push(['unarchive']);
    },
    mute: async (d) => {
      waCalls.push(['mute', d instanceof Date]);
    },
    unmute: async () => {
      waCalls.push(['unmute']);
    },
  };
  const fakeContact = {
    isBlocked: false,
    pushname: 'Pasien Budi WA',
    getAbout: async () => 'Ada kendala jadwal poli',
    block: async () => {
      waCalls.push(['block']);
      fakeContact.isBlocked = true;
    },
    unblock: async () => {
      waCalls.push(['unblock']);
      fakeContact.isBlocked = false;
    },
  };
  const fakeClient = {
    info: { wid: { _serialized: '6281110001@c.us' } },
    getNumberId: async (d) => ({ _serialized: `${d}@c.us` }),
    sendMessage: async () => ({ id: { _serialized: 'mock_out_1' }, timestamp: Math.floor(Date.now() / 1000) }),
    getMessageById: async () => fakeMsg,
    getChatById: async () => fakeChat,
    getContactById: async () => fakeContact,
    getProfilePicUrl: async () => 'https://example.com/avatar-budi.jpg',
    getBlockedContacts: async () => [{ id: { _serialized: '628111222333@c.us' }, number: '628111222333', name: 'Budi' }],
  };

  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (sid) => db.deleteSession(sid);

  let server;
  let io;
  let adminSocket;
  let opSocket;
  let strangerSocket;

  try {
    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const masterHeaders = { 'X-Master-Key': 'phase3-master-key', 'Content-Type': 'application/json' };

    // Login Admin
    const adminLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminJson = await adminLoginRes.json();
    const adminCookie = extractCookie(adminLoginRes.headers.get('set-cookie'));
    const adminHeaders = { Cookie: adminCookie, 'Content-Type': 'application/json' };

    // Create Sessions S1 & S2 + Operator User assigned ONLY to S1 + Stranger assigned ONLY to S2
    const s1Create = await (
      await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ session_id: 's-p3-1', account_name: 'RSUD CS 1' }),
      })
    ).json();
    const s2Create = await (
      await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ session_id: 's-p3-2', account_name: 'RSUD CS 2' }),
      })
    ).json();
    const s1ApiKey = s1Create.data.api_key;
    const s2ApiKey = s2Create.data.api_key;

    const opCreateRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'op_inbox',
        full_name: 'Operator Inbox',
        password: 'password123',
        role: 'user',
        session_assignments: [{ session_id: 's-p3-1', permission: 'operator' }],
      }),
    });
    assert.equal(opCreateRes.status, 201);
    const opUser = (await opCreateRes.json()).data;

    const strCreateRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'stranger_op',
        full_name: 'Operator Lain',
        password: 'password123',
        role: 'user',
        session_assignments: [{ session_id: 's-p3-2', permission: 'operator' }],
      }),
    });
    assert.equal(strCreateRes.status, 201);

    const opLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_inbox', password: 'password123' }),
    });
    const opCookie = extractCookie(opLoginRes.headers.get('set-cookie'));
    const opHeaders = { Cookie: opCookie, 'Content-Type': 'application/json' };

    const strLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'stranger_op', password: 'password123' }),
    });
    const strCookie = extractCookie(strLoginRes.headers.get('set-cookie'));

    // Register mock connected WA clients
    SessionManager.clients.set('s-p3-1', fakeClient);
    SessionManager.states.set('s-p3-1', { status: 'connected', phoneNumber: '6281110001' });
    SessionManager.clients.set('s-p3-2', fakeClient);
    SessionManager.states.set('s-p3-2', { status: 'connected', phoneNumber: '6281110002' });

    // Seed outbound app/API conversations & message logs on s-p3-1
    const msg1 = db.createMessageLog({
      session_id: 's-p3-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111222333',
      message_type: 'text',
      content: 'Konfirmasi jadwal poli gigi besok',
      status: 'sent',
      wa_message_id: 'true_628111222333@c.us_MSGSTAR1',
    });
    db.createMessageLog({
      session_id: 's-p3-1',
      direction: 'outbound',
      source_channel: 'api',
      target_number: '628555666777',
      message_type: 'text',
      content: 'Notifikasi hasil lab via API',
      status: 'sent',
      wa_message_id: 'true_628555666777@c.us_MSG2',
    });

    // 1. Inbox agents list & Conversation assign + ticket status + filters
    const agentsRes = await fetch(`${baseUrl}/api/messages/inbox/agents?session_id=s-p3-1`, { headers: opHeaders });
    assert.equal(agentsRes.status, 200);
    const agentsData = (await agentsRes.json()).data;
    assert.ok(agentsData.some((a) => a.username === 'op_inbox'));
    assert.ok(!agentsData.some((a) => a.username === 'stranger_op'));

    const claimRes = await fetch(`${baseUrl}/api/messages/conversations/628111222333/meta?session_id=s-p3-1`, {
      method: 'PATCH',
      headers: opHeaders,
      body: JSON.stringify({ claim: true, ticket_status: 'pending' }),
    });
    const claimJson = await claimRes.json();
    assert.equal(claimRes.status, 200);
    assert.equal(claimJson.data.assigned_user_id, opUser.id);
    assert.equal(claimJson.data.ticket_status, 'pending');

    const myConvs = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-p3-1&assigned=me&ticketStatus=pending`, {
        headers: opHeaders,
      })
    ).json();
    assert.equal(myConvs.data.length, 1);
    assert.equal(myConvs.data[0].peer, '628111222333');

    const unassignedConvs = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-p3-1&assigned=unassigned`, {
        headers: opHeaders,
      })
    ).json();
    assert.equal(unassignedConvs.data.length, 1);
    assert.equal(unassignedConvs.data[0].peer, '628555666777');

    // 2. Internal Notes CRUD (never sent as WA message_logs)
    const msgLogsBeforeNotes = db.queryMessageLogs({ session_id: 's-p3-1' }).total;
    const noteCreateRes = await fetch(`${baseUrl}/api/messages/conversations/628111222333/notes?session_id=s-p3-1`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ content: 'Pasien BPJS, perlu surat rujukan' }),
    });
    assert.equal(noteCreateRes.status, 201);
    const createdNote = (await noteCreateRes.json()).data;
    assert.equal(createdNote.content, 'Pasien BPJS, perlu surat rujukan');
    assert.equal(db.queryMessageLogs({ session_id: 's-p3-1' }).total, msgLogsBeforeNotes);

    const notesListRes = await (
      await fetch(`${baseUrl}/api/messages/conversations/628111222333/notes?session_id=s-p3-1`, {
        headers: opHeaders,
      })
    ).json();
    assert.equal(notesListRes.data.length, 1);

    // 3. Star / Unstar message
    const starRes = await (
      await fetch(`${baseUrl}/api/messages/star`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ session_id: 's-p3-1', logId: msg1.id, starred: true }),
      })
    ).json();
    assert.equal(starRes.data.isStarred, true);
    assert.equal(starRes.data.waSynced, true);
    assert.equal(db.getMessageLogById(msg1.id).is_starred, true);
    assert.ok(waCalls.some((c) => c[0] === 'star'));

    // 4. Archive & Mute sync
    const muteRes = await (
      await fetch(`${baseUrl}/api/messages/conversations/628111222333/mute?session_id=s-p3-1`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ muted: true }),
      })
    ).json();
    assert.equal(muteRes.data.meta.is_muted, true);
    assert.equal(muteRes.data.waSynced, true);

    const archiveRes = await (
      await fetch(`${baseUrl}/api/messages/conversations/628111222333/archive?session_id=s-p3-1`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ archived: true }),
      })
    ).json();
    assert.equal(archiveRes.data.meta.is_archived, true);
    assert.equal(archiveRes.data.waSynced, true);

    // Default archived=exclude hides archived chat, archived=only returns it
    const activeConvs = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-p3-1`, { headers: opHeaders })
    ).json();
    assert.equal(activeConvs.data.length, 1);
    assert.equal(activeConvs.data[0].peer, '628555666777');

    const archConvs = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-p3-1&archived=only`, { headers: opHeaders })
    ).json();
    assert.equal(archConvs.data.length, 1);
    assert.equal(archConvs.data[0].peer, '628111222333');

    // Delete internal note
    const noteDelRes = await fetch(`${baseUrl}/api/messages/notes/${createdNote.id}`, {
      method: 'DELETE',
      headers: opHeaders,
    });
    assert.equal(noteDelRes.status, 200);

    // 5. Contact Profile + WA Block + Global Blocklist + Global Opt-Out enforcement
    const profJson = await (
      await fetch(`${baseUrl}/api/sessions/s-p3-1/contacts/profile?peer=628111222333`, { headers: opHeaders })
    ).json();
    assert.equal(profJson.data.avatarUrl, 'https://example.com/avatar-budi.jpg');
    assert.equal(profJson.data.waAbout, 'Ada kendala jadwal poli');

    const blkJson = await (
      await fetch(`${baseUrl}/api/sessions/s-p3-1/contacts/block`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ peer: '628111222333', block: true, addToGlobalBlocklist: true }),
      })
    ).json();
    assert.equal(blkJson.data.blocked, true);
    assert.equal(blkJson.data.isGloballyBlocked, true);
    assert.ok(waCalls.some((c) => c[0] === 'block'));

    // Sending from S2 (different session!) to globally blocklisted number MUST return 409
    const blockedSendS2 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ session_id: 's-p3-2', to: '628111222333', message: 'Test blokir' }),
    });
    assert.equal(blockedSendS2.status, 409);

    // Enable global_optout_enabled and mark a contact opt-out on S1 -> S2 bulk send skips it
    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ global_optout_enabled: true }),
    });
    await fetch(`${baseUrl}/api/sessions/s-p3-1/contacts`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ phone_number: '628999000111', name: 'Stop User', is_opted_out: true }),
    });
    const bulkS2Res = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-p3-2',
        recipients: ['628999000111', '628999000222'],
        message: 'Siaran uji',
      }),
    });
    const bulkS2 = await bulkS2Res.json();
    assert.equal(bulkS2Res.status, 202);
    assert.equal(bulkS2.data.skippedOptOut, 1);
    assert.equal(bulkS2.data.queuedCount, 1);

    // Verify Global Blocklist API list & delete
    const blList = await (await fetch(`${baseUrl}/api/system/blocklist`, { headers: adminHeaders })).json();
    assert.ok(blList.data.some((x) => x.phone_number === '628111222333'));
    const delBlRes = await fetch(`${baseUrl}/api/system/blocklist/628111222333`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delBlRes.status, 200);

    // 6. Duplicate Contact Detection & Merge
    const tag = db.createContactTag({ session_id: 's-p3-1', name: 'VIP', color: 'emerald' });
    const cMain = db.upsertSessionContact({
      session_id: 's-p3-1',
      phone_number: '628777111000',
      name: 'Ibu Sari',
      notes: 'Catatan utama',
      custom_fields: { poli: 'Anak' },
    });
    const cDup = db.upsertSessionContact({
      session_id: 's-p3-1',
      phone_number: '628777111999',
      name: 'Ibu Sari',
      notes: 'Nomor kedua',
      custom_fields: { bpjs: 'Ya' },
      tagIds: [tag.id],
    });
    const dupsRes = await (
      await fetch(`${baseUrl}/api/sessions/s-p3-1/contacts/duplicates`, { headers: opHeaders })
    ).json();
    const matchGrp = dupsRes.data.find((g) => g.matchType === 'name' && g.matchKey === 'Ibu Sari');
    assert.ok(matchGrp && matchGrp.contacts.length === 2);

    const mergeRes = await (
      await fetch(`${baseUrl}/api/sessions/s-p3-1/contacts/merge`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ primaryId: cMain.id, duplicateIds: [cDup.id] }),
      })
    ).json();
    assert.equal(mergeRes.data.mergedCount, 1);
    assert.equal(mergeRes.data.contact.custom_fields.poli, 'Anak');
    assert.equal(mergeRes.data.contact.custom_fields.bpjs, 'Ya');
    assert.ok(mergeRes.data.contact.notes.includes('Nomor kedua'));
    assert.equal(mergeRes.data.contact.tags.length, 1);
    assert.equal(db.getSessionContactById(cDup.id), null);

    // 7. Socket.IO Presence broadcast isolated to authorized session room
    opSocket = await connectRawSocket(baseUrl, s1ApiKey);
    adminSocket = await connectRawSocket(baseUrl, process.env.MASTER_API_KEY);
    strangerSocket = await connectRawSocket(baseUrl, s2ApiKey);

    adminSocket.emit('inbox:viewing', { session_id: 's-p3-1', peer: '628555666777', active: true });
    adminSocket.emit('inbox:typing', { session_id: 's-p3-1', peer: '628555666777', typing: true });

    await new Promise((res) => setTimeout(res, 250));
    const opPresence = opSocket.events.filter((e) => e.evt === 'inbox:presence').map((e) => e.data);
    const strangerPresence = strangerSocket.events.filter((e) => e.evt === 'inbox:presence').map((e) => e.data);
    assert.ok(opPresence.some((p) => p.session_id === 's-p3-1' && p.peer === '628555666777' && p.typing === true));
    assert.equal(strangerPresence.length, 0);
  } finally {
    opSocket?.close();
    adminSocket?.close();
    strangerSocket?.close();
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    if (typeof SessionManager.stopIdleSweeper === 'function') SessionManager.stopIdleSweeper();
    await QueueService.shutdown();
    io?.close?.();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Browser E2E: tombol Cari Duplikat (#view=kontak&sub=contacts) membuka #duplicateContactsModal tanpa ReferenceError', async (t) => {
  const exe = resolveExecutablePath();
  if (!exe) {
    t.skip('Chrome/Edge executable not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-dup-e2e-'));
  const dbPath = path.join(tmpDir, 'dup-e2e.db');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (id) => db.deleteSessionById(id);

  let server;
  let io;
  let browser;
  try {
    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    db.createSession({
      session_id: 's-dup-e2e',
      account_name: 'Sesi Duplikat E2E',
      api_key: 'dup-e2e-key-1',
      status: 'connected',
    });
    SessionManager._setState('s-dup-e2e', { status: 'connected' });
    SessionManager.clients.set('s-dup-e2e', {
      getChats: async () => [],
      getBlockedContacts: async () => [],
    });
    const c1 = db.upsertSessionContact({
      session_id: 's-dup-e2e',
      phone_number: '628111555111',
      name: 'Pasien Duplikat',
      notes: 'Nomor satu',
    });
    const c2 = db.upsertSessionContact({
      session_id: 's-dup-e2e',
      phone_number: '628111555222',
      name: 'Pasien Duplikat',
      notes: 'Nomor dua',
    });
    assert.ok(c1.id && c2.id);

    browser = await puppeteer.launch({ headless: true, executablePath: exe, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 1050 });

    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });

    const waitWorkspaceSettled = async () => {
      await page.waitForFunction(
        () => {
          const ws = document.getElementById('dashboardWorkspace');
          return ws && !ws.classList.contains('hidden') && getComputedStyle(ws).transform === 'none';
        },
        { timeout: 8000 }
      );
    };

    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#loginUsername', { visible: true, timeout: 8000 });
    await page.type('#loginUsername', 'admin');
    await page.type('#loginPassword', 'admin12345');
    await Promise.all([
      page.click('#btnLoginSubmit'),
      page.waitForFunction(() => location.pathname === '/dashboard', { timeout: 10000 }),
    ]);
    await waitWorkspaceSettled();

    await page.goto(`${baseUrl}/dashboard#view=kontak&sub=contacts`, { waitUntil: 'networkidle2' });
    await waitWorkspaceSettled();
    await page.waitForSelector('#btnFindDuplicateContacts', { visible: true, timeout: 8000 });
    await page.waitForFunction(
      () => document.getElementById('contactsSessionSelect')?.value === 's-dup-e2e',
      { timeout: 8000 }
    );

    await page.$eval('#btnFindDuplicateContacts', (el) =>
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' })
    );
    await page.click('#btnFindDuplicateContacts');

    await page.waitForSelector('#duplicateContactsModal:not(.hidden)', { timeout: 5000 });
    await page.waitForSelector('#duplicateContactsList [data-dup-group="0"]', { visible: true, timeout: 8000 });

    await page.click('#duplicateContactsList [data-merge-group="0"]');
    await page.waitForFunction(
      () => document.getElementById('duplicateContactsList')?.textContent?.includes('Tidak ditemukan kontak duplikat'),
      { timeout: 8000 }
    );

    await page.click('#duplicateContactsModal [data-close-modal="duplicateContactsModal"]');
    await page.waitForSelector('#duplicateContactsModal.hidden', { timeout: 5000 });

    const remainingContacts = db
      .getDb()
      .prepare('SELECT id, phone_number, name FROM session_contacts WHERE session_id = ?')
      .all('s-dup-e2e');
    assert.equal(remainingContacts.length, 1);

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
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
