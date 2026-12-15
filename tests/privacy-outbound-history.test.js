const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'privacy-master-key';
process.env.AUTH_TOKEN_SECRET = 'privacy-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const WebhookService = require('../src/services/WebhookService');
const mediaStore = require('../src/utils/mediaStore');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('Privacy Outbound-Only History: blocks WA history_sync/phone_sync/inbound persistence, runs webhook & auto-reply in memory, purges legacy data via Migration 008, and serves app + API history', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-privacy-'));
  const dbPath = path.join(tmpDir, 'privacy.db');
  const prevMediaPath = process.env.MEDIA_STORAGE_PATH;
  process.env.MEDIA_STORAGE_PATH = path.join(tmpDir, 'media');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  const origWebhookDispatch = WebhookService.dispatch.bind(WebhookService);
  const origQueueSender = QueueService.sender;
  const origCloudMarkRead = SessionManager.cloudApiDriver.markMessageRead.bind(SessionManager.cloudApiDriver);
  let origEmitFn = null;

  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (id) => db.deleteSessionById(id);

  let server;
  let io;

  try {
    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));
    const adminHeaders = { Cookie: adminCookie, 'Content-Type': 'application/json' };

    // 1. Setup sessions (WWebJS + Cloud API) and Auto-Reply + Scoped API key
    const sessCreate = await (
      await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          session_id: 's-priv-wweb',
          account_name: 'Sesi Privasi Utama',
          auto_reject_calls: true,
          call_reject_message: 'Mohon kirim teks, nomor ini tidak menerima telepon.',
        }),
      })
    ).json();
    assert.equal(sessCreate.success, true);

    const cloudCreateRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-priv-cloud',
        account_name: 'Sesi Cloud API',
        driver_type: 'cloud_api',
        driver_config: {
          cloudPhoneNumberId: '1234567890',
          cloudAccessToken: 'cloud-secret-token',
          cloudAppSecret: '',
          cloudVerifyToken: 'vtok',
        },
        autoStart: true,
      }),
    });
    assert.equal(cloudCreateRes.status, 201);

    await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-priv-wweb',
        keyword: 'info jam',
        match_type: 'contains',
        reply_text: 'Jam layanan 08.00 - 15.00 WIB.',
        cooldown_seconds: 0,
      }),
    });

    const apiKeyCreate = await (
      await fetch(`${baseUrl}/api/auth/api-keys`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          name: 'SIMRS Integration Key',
          role: 'operator',
          session_ids: ['s-priv-wweb'],
        }),
      })
    ).json();
    assert.equal(apiKeyCreate.success, true);
    const simrsKey = apiKeyCreate.data.key;

    // Track socket events, webhooks, and mock WA client
    const emittedEvents = [];
    origEmitFn = SessionManager._emit.bind(SessionManager);
    SessionManager._emit = (evt, payload) => {
      emittedEvents.push({ evt, payload });
      return origEmitFn(evt, payload);
    };
    const webhookCalls = [];
    WebhookService.dispatch = async (sess, evt, payload) => {
      webhookCalls.push({ sessionId: sess?.session_id, evt, payload });
      return { success: true };
    };
    const sentMessages = [];
    QueueService.sender = async (_sid, payload) => {
      sentMessages.push(payload);
      return { waMessageId: `gw_out_${sentMessages.length}` };
    };

    const fakeClient = new EventEmitter();
    fakeClient.info = { wid: { user: '628111000999' }, pushname: 'Gateway RSUD', platform: 'android' };
    let fetchedChatsCount = 0;
    fakeClient.getChats = async () => {
      fetchedChatsCount += 1;
      return [{ id: { _serialized: '628777111222@c.us' }, fetchMessages: async () => [] }];
    };
    const gen = SessionManager._bumpGeneration('s-priv-wweb');
    SessionManager.clients.set('s-priv-wweb', fakeClient);
    SessionManager._bindClientEvents('s-priv-wweb', fakeClient, gen);

    // 2. Ready event & manual sync-history must NEVER scrape personal WA chats
    await SessionManager._handleSessionReady('s-priv-wweb', fakeClient, gen);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fetchedChatsCount, 0, '_handleSessionReady must not pull chat history');

    const syncEndpointRes = await fetch(`${baseUrl}/api/sessions/s-priv-wweb/sync-history`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ chatLimit: 10 }),
    });
    assert.equal(syncEndpointRes.status, 410);

    // 3. Incoming personal WA chat & media runs webhook + auto-reply in memory, ZERO DB or disk persistence
    let downloadedMedia = false;
    fakeClient.emit('message', {
      id: { _serialized: 'in_wa_private_1' },
      from: '628555111000@c.us',
      fromMe: false,
      type: 'image',
      body: 'info jam buka pak? ini foto KTP pribadi saya',
      hasMedia: true,
      _data: { mimetype: 'image/jpeg', size: 1024, notifyName: 'Pasien Privasi' },
      downloadMedia: async () => {
        downloadedMedia = true;
        return { data: Buffer.from('secret').toString('base64'), mimetype: 'image/jpeg' };
      },
      timestamp: Math.floor(Date.now() / 1000),
    });

    // 4. Outbound message sent directly from user's phone WA (message_create / phone_sync) must NOT be logged
    await fakeClient.emit('message_create', {
      id: { _serialized: 'phone_manual_wa_99' },
      from: '628111000999@c.us',
      to: '628888999000@c.us',
      fromMe: true,
      type: 'chat',
      body: 'Pesan pribadi dikirim langsung dari HP',
    });

    // 5. Incoming call reject must NOT write inbound call_auto_reject, but DOES queue call_auto_reply outbound
    await SessionManager._handleIncomingCall('s-priv-wweb', {
      id: 'call_priv_1',
      from: '628999777555@c.us',
      isVideo: false,
      isGroup: false,
      reject: async () => {},
    });

    await new Promise((r) => setTimeout(r, 450));

    assert.equal(downloadedMedia, false, 'Inbound personal WhatsApp media must not be downloaded to disk');
    assert.equal(
      fs.existsSync(path.join(mediaStore.getMediaBaseDir(), 'inbound')),
      false,
      'No inbound media folder may be created on disk'
    );
    assert.equal(
      emittedEvents.some((e) => e.evt === 'message:received'),
      false,
      'Private incoming chats must not be broadcasted via message:received socket'
    );
    assert.ok(
      webhookCalls.some((w) => w.evt === 'message.received' && w.payload.from === '628555111000@c.us'),
      'Webhook message.received still fires in memory'
    );
    assert.ok(
      webhookCalls.some((w) => w.evt === 'call.incoming'),
      'Webhook call.incoming still fires in memory'
    );

    // 6. Send via Dashboard & via Integrated REST API
    const dashSendRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-priv-wweb',
        to: '08123456789',
        message: 'Pesan keluar dari Dashboard aplikasi',
        forceQueue: true,
      }),
    });
    assert.equal(dashSendRes.status, 202);

    const apiSendRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': simrsKey },
      body: JSON.stringify({
        session_id: 's-priv-wweb',
        to: '6281999888777',
        message: 'Pesan notifikasi integrasi SIMRS API',
        forceQueue: true,
      }),
    });
    assert.equal(apiSendRes.status, 202);

    // Cloud API inbound webhook works in memory + populates ephemeral markPeerSeen cache without DB write
    let markedCloudReadId = null;
    SessionManager.cloudApiDriver.markMessageRead = async (_sess, waId) => {
      markedCloudReadId = waId;
      return true;
    };
    await SessionManager.handleCloudApiWebhook('s-priv-cloud', {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: 'wamid.cloud.priv.55',
                    from: '6281212121212',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'Halo cloud privacy test' },
                  },
                ],
                contacts: [{ wa_id: '6281212121212', profile: { name: 'Cloud User' } }],
              },
            },
          ],
        },
      ],
    });
    const seenOk = await SessionManager.markPeerSeen('s-priv-cloud', '6281212121212');
    assert.equal(seenOk, true);
    assert.equal(markedCloudReadId, 'wamid.cloud.priv.55');

    // Verify DB & all History / Inbox / Session / Export endpoints ONLY have App & API outbound logs
    const allRawRows = db.getDb().prepare('SELECT * FROM message_logs').all();
    assert.ok(allRawRows.length >= 4, 'Auto-reply, call reply, dashboard, and API outbound should be logged');
    assert.equal(allRawRows.some((r) => r.direction !== 'outbound'), false, 'Zero inbound rows in DB');
    assert.equal(
      allRawRows.some((r) => r.triggered_by === 'phone_sync' || r.triggered_by === 'history_sync'),
      false,
      'Zero phone_sync or history_sync rows in DB'
    );

    const apiOnlyLogs = await (
      await fetch(`${baseUrl}/api/messages/logs?source=api`, { headers: adminHeaders })
    ).json();
    assert.equal(apiOnlyLogs.data.length, 1);
    assert.equal(apiOnlyLogs.data[0].source_channel, 'api');
    assert.ok(apiOnlyLogs.data[0].content.includes('SIMRS API'));

    const dashOnlyLogs = await (
      await fetch(`${baseUrl}/api/messages/logs?source=dashboard`, { headers: adminHeaders })
    ).json();
    assert.equal(dashOnlyLogs.data.length, 1);
    assert.equal(dashOnlyLogs.data[0].source_channel, 'dashboard');

    const autoOnlyLogs = await (
      await fetch(`${baseUrl}/api/messages/logs?source=automation`, { headers: adminHeaders })
    ).json();
    assert.ok(autoOnlyLogs.data.length >= 2);
    assert.ok(autoOnlyLogs.data.every((r) => r.source_channel === 'automation'));

    // 7. Defense-in-depth: seed legacy inbound/history_sync/phone_sync rows via raw SQL, test query isolation, then verify Migration 008 purges them permanently!
    const rawDb = db.getDb();
    const inboundDir = path.join(mediaStore.getMediaBaseDir(), 'inbound');
    fs.mkdirSync(inboundDir, { recursive: true });
    fs.writeFileSync(path.join(inboundDir, 'leaked.txt'), 'private');

    const insStmt = rawDb.prepare(`
      INSERT INTO message_logs (session_id, direction, target_number, peer_key, message_type, content, status, triggered_by)
      VALUES (?, ?, ?, ?, 'text', ?, ?, ?)
    `);
    const privInInfo = insStmt.run('s-priv-wweb', 'inbound', '628555000111', '628555000111', 'Rahasia Chat Masuk', 'received', null);
    const privPhoneInfo = insStmt.run('s-priv-wweb', 'outbound', '628555000111', '628555000111', 'Rahasia Chat HP', 'sent', 'phone_sync');
    insStmt.run('s-priv-wweb', 'outbound', '628555000222', '628555000222', 'Rahasia Sync WA', 'sent', 'history_sync');
    rawDb
      .prepare(
        `INSERT OR REPLACE INTO conversations (session_id, peer_key, is_group, last_log_id, last_inbound_id, last_message, last_direction, last_status, last_at, message_count, first_unanswered_in_at)
         VALUES ('s-priv-wweb', '628555000111', 0, ?, ?, 'Rahasia Chat Masuk', 'inbound', 'received', datetime('now'), 2, datetime('now'))`
      )
      .run(privPhoneInfo.lastInsertRowid, privInInfo.lastInsertRowid);
    rawDb
      .prepare("INSERT OR REPLACE INTO inbox_conversations_meta (session_id, peer_key, ticket_status) VALUES ('s-priv-wweb', '628555000111', 'open')")
      .run();

    // Even BEFORE migration 008 runs, query-level isolation hides ALL legacy private rows across every endpoint!
    const logsAll = await (await fetch(`${baseUrl}/api/messages/logs?limit=100`, { headers: adminHeaders })).json();
    assert.equal(logsAll.data.some((r) => r.content.includes('Rahasia')), false);

    const logsDirInbound = await (await fetch(`${baseUrl}/api/messages/logs?direction=inbound`, { headers: adminHeaders })).json();
    assert.equal(logsDirInbound.data.length, 0);

    const logsSrcInbound = await (await fetch(`${baseUrl}/api/messages/logs?source=inbound`, { headers: adminHeaders })).json();
    assert.equal(logsSrcInbound.data.length, 0);

    const grouped = await (await fetch(`${baseUrl}/api/messages/logs/grouped?limit=100`, { headers: adminHeaders })).json();
    assert.equal(grouped.data.some((g) => String(g.last_content || '').includes('Rahasia')), false);

    const peerThread = await (
      await fetch(`${baseUrl}/api/messages/logs/peer-thread?peer=628555000111&session_id=s-priv-wweb`, { headers: adminHeaders })
    ).json();
    assert.equal(peerThread.data.length, 0);

    const csvText = await (await fetch(`${baseUrl}/api/messages/logs/export`, { headers: adminHeaders })).text();
    assert.equal(csvText.includes('Rahasia'), false);

    const sessDetail = await (await fetch(`${baseUrl}/api/sessions/s-priv-wweb`, { headers: adminHeaders })).json();
    assert.equal(sessDetail.data.recentLogs.some((r) => String(r.content || '').includes('Rahasia')), false);

    const inboxConvs = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-priv-wweb`, { headers: adminHeaders })
    ).json();
    assert.equal(inboxConvs.data.some((c) => c.peer === '628555000111'), false);

    const unreadRes = await (await fetch(`${baseUrl}/api/messages/inbox/unread`, { headers: adminHeaders })).json();
    assert.equal(unreadRes.data['s-priv-wweb']?.unreadMessages || 0, 0);

    // Re-trigger migration 008 as if upgrading from pre-008 DB -> permanently deletes legacy rows, meta, and media/inbound
    rawDb.prepare("DELETE FROM schema_migrations WHERE version = '008'").run();
    db.initDb(dbPath);
    const afterMigDb = db.getDb();
    assert.equal(
      afterMigDb
        .prepare("SELECT COUNT(*) AS cnt FROM message_logs WHERE direction != 'outbound' OR triggered_by IN ('history_sync', 'phone_sync')")
        .get().cnt,
      0
    );
    assert.equal(
      afterMigDb.prepare("SELECT COUNT(*) AS cnt FROM conversations WHERE peer_key = '628555000111'").get().cnt,
      0
    );
    assert.equal(
      afterMigDb.prepare("SELECT COUNT(*) AS cnt FROM inbox_conversations_meta WHERE peer_key = '628555000111'").get().cnt,
      0
    );
    assert.equal(fs.existsSync(inboundDir), false, 'Migration 008 cleans up orphaned local inbound media folder');

    // 8. Frontend privacy UI contracts
    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    assert.ok(!indexHtml.includes('<option value="inbound">'), 'Inbound filter option removed from history dropdown');
    assert.ok(indexHtml.includes('id="tabRiwayatInbox"'), 'Live Inbox tab remains intact per user choice');
    const sessionsJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'sessions.js'), 'utf8');
    assert.ok(!sessionsJs.includes('data-action="sync-history"'), 'Sync WhatsApp chat menu action removed');
  } finally {
    if (origEmitFn) SessionManager._emit = origEmitFn;
    SessionManager.cloudApiDriver.markMessageRead = origCloudMarkRead;
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    WebhookService.dispatch = origWebhookDispatch;
    QueueService.sender = origQueueSender;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown();
    io?.close?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    if (prevMediaPath === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
