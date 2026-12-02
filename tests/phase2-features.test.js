const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'phase2-master-key';
process.env.AUTH_TOKEN_SECRET = 'phase2-jwt-secret';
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

test('Phase 2: auto_replies table upgrades legacy CHECK constraint cleanly for regex rules', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-p2-mig-'));
  const dbPath = path.join(tmpDir, 'legacy.db');
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      account_name TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'general',
      phone_number TEXT,
      status TEXT NOT NULL DEFAULT 'disconnected',
      api_key TEXT NOT NULL UNIQUE,
      webhook_url TEXT,
      messages_sent INTEGER NOT NULL DEFAULT 0,
      last_active TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE auto_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('exact', 'contains')),
      reply_text TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );
    INSERT INTO sessions (session_id, account_name, api_key) VALUES ('s-old', 'Old', 'k-old');
    INSERT INTO auto_replies (session_id, keyword, match_type, reply_text) VALUES ('s-old', 'halo', 'contains', 'Hai');
  `);
  legacy.close();

  try {
    db.initDb(dbPath);
    const created = db.createAutoReply({
      session_id: 's-old',
      keyword: '^poli\\s+(gigi|anak)$',
      match_type: 'regex',
      reply_text: 'Jadwal Poli',
      priority: 10,
      is_fallback: false,
    });
    assert.equal(created.match_type, 'regex');
    assert.equal(created.priority, 10);
    assert.equal(db.listAutoReplies({ session_id: 's-old' }).length, 2);
  } finally {
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 2: Group management, ScheduledEvent/HD/ViewOnce, Status/Profile, Auto-reply Regex/Priority/Fallback & Warmup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-phase2-'));
  const dbPath = path.join(tmpDir, 'phase2.db');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);

  const clientCalls = [];
  const fakeGroupChat = {
    id: { _serialized: '1203639999@g.us' },
    name: 'Grup Awal RSUD',
    isGroup: true,
    description: 'Deskripsi Awal',
    owner: { _serialized: '6281110001@c.us' },
    createdAt: new Date(1700000000000),
    groupMetadata: { desc: 'Deskripsi Awal', announce: false, restrict: false, memberAddMode: 'all_member_add' },
    participants: [
      { id: { _serialized: '6281110001@c.us', user: '6281110001' }, isAdmin: true, isSuperAdmin: true },
      { id: { _serialized: '6282220002@c.us', user: '6282220002' }, isAdmin: false, isSuperAdmin: false },
    ],
    async getInviteCode() { return 'ABC123INVITE'; },
    async revokeInvite() { return 'NEW999INVITE'; },
    async setSubject(s) { this.name = s; return true; },
    async setDescription(d) { this.description = d; return true; },
    async setMessagesAdminsOnly(v) { this.groupMetadata.announce = v; return true; },
    async setInfoAdminsOnly(v) { this.groupMetadata.restrict = v; return true; },
    async setAddMembersAdminsOnly(v) { this.groupMetadata.memberAddMode = v ? 'admin_add' : 'all_member_add'; return true; },
    async addParticipants(jids) { return { added: jids }; },
    async removeParticipants() { return { status: 200 }; },
    async promoteParticipants() { return { status: 200 }; },
    async demoteParticipants() { return { status: 200 }; },
    async getGroupMembershipRequests() { return [{ id: { _serialized: '6283330003@c.us', user: '6283330003' }, requestMethod: 'InviteLink', t: 1700000100 }]; },
    async approveGroupMembershipRequests(opts) { return [{ requesterId: opts.requesterIds?.[0] || 'all', error: 0 }]; },
    async rejectGroupMembershipRequests(opts) { return [{ requesterId: opts.requesterIds?.[0] || 'all', error: 0 }]; },
    async leave() { clientCalls.push({ type: 'leaveGroup', id: this.id._serialized }); },
    async sendStateTyping() { clientCalls.push({ type: 'typing' }); },
    async sendStateRecording() { clientCalls.push({ type: 'recording' }); },
    async clearState() {},
  };

  const fakeClient = {
    info: { wid: { _serialized: '6281110001@c.us', user: '6281110001' } },
    removeAllListeners() {},
    destroy: async () => {},
    getNumberId: async (d) => ({ _serialized: `${d}@c.us` }),
    getChatById: async (jid) => {
      if (jid === '1203639999@g.us') return fakeGroupChat;
      return {
        id: { _serialized: jid },
        isGroup: false,
        sendStateTyping: async () => clientCalls.push({ type: 'typing', jid }),
        sendStateRecording: async () => clientCalls.push({ type: 'recording', jid }),
        clearState: async () => {},
      };
    },
    createGroup: async (title, participants) => {
      clientCalls.push({ type: 'createGroup', title, participants });
      return { gid: { _serialized: '1203639999@g.us' }, participants: {} };
    },
    sendMessage: async (to, content, options) => {
      clientCalls.push({ type: 'sendMessage', to, content, options });
      return { id: { _serialized: `wa_msg_${clientCalls.length}` }, timestamp: 1700000500 };
    },
    getBroadcastById: async () => ({
      msgs: [{ id: { _serialized: 'status_msg_1' }, type: 'chat', body: 'Info RSUD Hari Ini', hasMedia: false, timestamp: 1700000600 }],
    }),
    revokeStatusMessage: async (id) => {
      clientCalls.push({ type: 'revokeStatus', id });
    },
    setDisplayName: async (name) => {
      clientCalls.push({ type: 'setDisplayName', name });
      return true;
    },
    setStatus: async (s) => {
      clientCalls.push({ type: 'setStatus', s });
    },
    setProfilePicture: async () => true,
    deleteProfilePicture: async () => true,
  };

  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null, manualStop: false });
    SessionManager.clients.set(sid, fakeClient);
    QueueService.ensureSessionQueue(sid);
    await QueueService.resumeSessionQueue(sid, { onlyIfAutoPaused: true });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '6281110001' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid, { obliterate: true });
    SessionManager.clients.delete(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ queue_min_delay_ms: 5, queue_max_delay_ms: 10 }),
    });

    // Compute WIB date 2 days ago for warmup progression test: initial=10, +5/day => day 2 = 20
    const twoDaysAgoWib = new Date(Date.now() + 7 * 60 * 60 * 1000 - 2 * 86400_000).toISOString().slice(0, 10);
    const sessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p2',
        account_name: 'RSUD Phase 2',
        warmup_enabled: true,
        warmup_start_date: twoDaysAgoWib,
        warmup_initial_limit: 10,
        warmup_daily_increment: 5,
        warmup_max_limit: 50,
      }),
    });
    assert.equal(sessRes.status, 201);
    const sessJson = await sessRes.json();
    assert.equal(sessJson.data.warmup_enabled, true);
    assert.equal(sessJson.data.effective_daily_limit, 20);

    // Operator RBAC guard for active group mutations
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_p2',
        full_name: 'Operator P2',
        password: 'Password123!',
        role: 'user',
        session_assignments: [{ session_id: 's-p2', permission: 'operator' }],
      }),
    });
    const opLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_p2', password: 'Password123!' }),
    });
    const opCookie = extractCookie(opLogin.headers.get('set-cookie'));

    const opCreateGrpDeny = await fetch(`${baseUrl}/api/sessions/s-p2/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({ title: 'Operator Prohibited' }),
    });
    assert.equal(opCreateGrpDeny.status, 403);

    // 1. Active Group Management as Admin
    const createGrp = await fetch(`${baseUrl}/api/sessions/s-p2/groups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        title: 'Koordinasi IGD',
        participants: ['081234567890'],
        description: 'Info resmi IGD',
        adminsOnlySend: true,
      }),
    });
    assert.equal(createGrp.status, 201);
    assert.equal((await createGrp.json()).data.group_jid, '1203639999@g.us');

    const grpDetail = await fetch(`${baseUrl}/api/sessions/s-p2/groups/1203639999@g.us/detail`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(grpDetail.status, 200);
    const grpDetailJson = await grpDetail.json();
    assert.equal(grpDetailJson.data.inviteCode, 'ABC123INVITE');
    assert.equal(grpDetailJson.data.participants.length, 2);

    const patchGrp = await fetch(`${baseUrl}/api/sessions/s-p2/groups/1203639999@g.us`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ subject: 'IGD Updated', adminsOnlyEdit: true }),
    });
    assert.equal(patchGrp.status, 200);
    assert.equal(fakeGroupChat.name, 'IGD Updated');

    const partRes = await fetch(`${baseUrl}/api/sessions/s-p2/groups/1203639999@g.us/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ action: 'add', participants: ['081200001111'] }),
    });
    assert.equal(partRes.status, 200);

    const reqRes = await fetch(`${baseUrl}/api/sessions/s-p2/groups/1203639999@g.us/requests`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal((await reqRes.json()).data.length, 1);

    const revokeInv = await fetch(`${baseUrl}/api/sessions/s-p2/groups/1203639999@g.us/invite/revoke`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal((await revokeInv.json()).data.inviteCode, 'NEW999INVITE');

    const leaveRes = await fetch(`${baseUrl}/api/sessions/s-p2/groups/1203639999@g.us/leave`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(leaveRes.status, 200);

    // 2. ScheduledEvent + HD/ViewOnce/GIF options forwarded cleanly
    clientCalls.length = 0;
    const evRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p2',
        to: '6281234567890',
        event: {
          name: 'Rapat Mutu RSUD',
          startTime: '2026-12-10T09:00:00+07:00',
          location: 'Aula Lantai 2',
          callType: 'video',
        },
        sendMediaAsHd: true,
        isViewOnce: true,
      }),
    });
    assert.equal(evRes.status, 202);
    await new Promise((r) => setTimeout(r, 120));
    const evSent = clientCalls.find((c) => c.type === 'sendMessage' && c.content && c.content.name === 'Rapat Mutu RSUD');
    assert.ok(evSent, 'ScheduledEvent must be sent through client.sendMessage');
    assert.equal(evSent.content.eventSendOptions.callType, 'video');
    assert.equal(evSent.options.sendMediaAsHd, true);
    assert.equal(evSent.options.isViewOnce, true);

    // 3. WhatsApp Status & Profile
    const statusPost = await fetch(`${baseUrl}/api/sessions/s-p2/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ text: 'Pelayanan Buka Normal', backgroundColor: '#0f766e' }),
    });
    assert.equal(statusPost.status, 201);
    assert.ok(clientCalls.some((c) => c.type === 'sendMessage' && c.to === 'status@broadcast'));

    const statusList = await fetch(`${baseUrl}/api/sessions/s-p2/status`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal((await statusList.json()).data[0].id, 'status_msg_1');

    const statusDel = await fetch(`${baseUrl}/api/sessions/s-p2/status/status_msg_1`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(statusDel.status, 200);

    const profRes = await fetch(`${baseUrl}/api/sessions/s-p2/wa-profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ displayName: 'RSUD Official', aboutStatus: 'Siap Melayani' }),
    });
    assert.equal(profRes.status, 200);
    assert.equal(db.getSessionById('s-p2').device_pushname, 'RSUD Official');

    // 4. Upgraded Auto-Reply Engine: ReDoS guard, Regex, Priority, allow_groups, Fallback, Quote, Hit Count
    const redosRes = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p2',
        keyword: '(a+)+$',
        match_type: 'regex',
        reply_text: 'Should block',
      }),
    });
    assert.equal(redosRes.status, 400);

    const arRegex = await (await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p2',
        keyword: '^poli\\s+(gigi|anak)$',
        match_type: 'regex',
        reply_text: 'Poli buka 08:00 WIB',
        priority: 10,
        allow_groups: true,
        reply_as_quote: true,
      }),
    })).json();
    assert.equal(arRegex.success, true);

    const arFallback = await (await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p2',
        keyword: '*',
        reply_text: 'Terima kasih, pesan akan dibalas petugas.',
        is_fallback: true,
        allow_groups: false,
      }),
    })).json();
    assert.equal(arFallback.success, true);

    // Group message matches regex rule with allow_groups=true and preserves quotedMessageId
    const grpMatch = await SessionManager._handleInboundAutomation('s-p2', '1203639999@g.us', 'Poli Anak', {
      isGroup: true,
      quotedMessageId: 'grp_in_1',
      hasText: true,
    });
    assert.equal(grpMatch.ruleId, arRegex.data.id);
    const regexLog = db.getMessageLogById(grpMatch.logId);
    assert.equal(regexLog.quoted_message_id, 'grp_in_1');
    assert.equal(db.getAutoReplyById(arRegex.data.id).hit_count, 1);

    // Unmatched personal DM triggers fallback rule
    const fbMatch = await SessionManager._handleInboundAutomation('s-p2', '628555444333@c.us', 'Halo tanya dong', {
      resolvedPhone: '628555444333',
      isGroup: false,
      quotedMessageId: 'dm_in_1',
      hasText: true,
    });
    assert.equal(fbMatch.ruleId, arFallback.data.id);

    // Unmatched group message does NOT trigger fallback rule (allow_groups=false)
    const grpFbSkip = await SessionManager._handleInboundAutomation('s-p2', '1203639999@g.us', 'Obrolan grup random', {
      isGroup: true,
      quotedMessageId: 'grp_in_2',
      hasText: true,
    });
    assert.equal(grpFbSkip, null);
  } finally {
    SessionManager.clients.clear();
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    await new Promise((resolve) => server.close(resolve));
    await QueueService.shutdown();
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
