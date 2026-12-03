const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'smart-ar-master-key';
process.env.AUTH_TOKEN_SECRET = 'smart-ar-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const AutoReplySmartEngine = require('../src/services/AutoReplySmartEngine');
const { createApp } = require('../src/app');

function extractCookie(res) {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/wa_gw_token=[^;]+/);
  return match ? match[0] : '';
}

test('AutoReplySmartEngine handles elongations, synonyms, stems, typos, exclusions, ranking, and safe context', () => {
  const shouldMatch = [
    ['hai', 'hai'],
    ['hai', 'haii'],
    ['hai', 'haaaaiiiii!!'],
    ['hai', 'hhaai kak 👋'],
    ['hai', 'haloooo'],
    ['hai', 'hayy min'],
    ['haii', 'hai'],
    ['jadwal poli', 'mau tanya jadwalnya poliklinik dok'],
    ['jadwal poli', 'jadwla polii buka jam brp'],
    ['jadwal poli', 'jam buka klinik hari ini'],
    ['assalamualaikum', "Assalamu'alaikum wr wb"],
    ['assalamualaikum', 'aslmkm kak'],
    ['terima kasih', 'makasihhh banyak kak'],
    ['pendaftaran', 'cara daftarnya gimana ya?'],
    ['hai, halo, permisi', 'punten dok'],
    ['daftar -batal', 'saya mau daftar besok'],
  ];

  for (const [keyword, msg] of shouldMatch) {
    const res = AutoReplySmartEngine.evaluateSmartKeywordMatch(keyword, msg);
    assert.equal(res.matched, true, `Expected "${keyword}" to match "${msg}"`);
  }

  const shouldNotMatch = [
    ['hai', 'selamat hari senin'],
    ['hai', 'saya dari shanghai'],
    ['hai', 'hati hati di jalan ya'],
    ['daftar -batal', 'saya batal daftar'],
    ['jadwal poli', 'terima kasih informasinya'],
  ];

  for (const [keyword, msg] of shouldNotMatch) {
    const res = AutoReplySmartEngine.evaluateSmartKeywordMatch(keyword, msg);
    assert.equal(res.matched, false, `Expected "${keyword}" NOT to match "${msg}"`);
  }

  // Specificity ranking at equal priority
  const rules = [
    { id: 1, keyword: 'hai', match_type: 'smart', priority: 100 },
    { id: 2, keyword: 'jadwal poli', match_type: 'smart', priority: 100 },
  ];
  const ranked = AutoReplySmartEngine.selectBestMatchingRule(
    rules,
    'Haii dok, mau tanya jadwal poliklinik besok'
  );
  assert.equal(ranked.winner?.rule?.id, 2);

  // Follow-up conversation context carry-over vs unrelated guard
  const ctxYes = AutoReplySmartEngine.evaluateSmartKeywordMatch(
    'jadwal poli gigi',
    'kalau yang gigi?',
    [{ content: 'mau tanya jadwal poli dong' }]
  );
  assert.equal(ctxYes.matched, true);
  assert.equal(ctxYes.usedConversationContext, true);

  const ctxNoStopword = AutoReplySmartEngine.evaluateSmartKeywordMatch(
    'info jadwal poli',
    'tolong kak',
    [{ content: 'jadwal poli' }]
  );
  assert.equal(ctxNoStopword.matched, false);

  // Morning vs afternoon clinic distinction preserves time qualifiers
  const timeRules = [
    { id: 10, keyword: 'jadwal poli pagi', match_type: 'smart', priority: 100 },
    { id: 11, keyword: 'jadwal poli sore', match_type: 'smart', priority: 100 },
  ];
  const morningWin = AutoReplySmartEngine.selectBestMatchingRule(timeRules, 'jadwal poliklinik pagi jam berapa?');
  assert.equal(morningWin.winner?.rule?.id, 10);
  const afternoonWin = AutoReplySmartEngine.selectBestMatchingRule(timeRules, 'jadwal poliklinik sore ada?');
  assert.equal(afternoonWin.winner?.rule?.id, 11);
});

test('Smart auto_replies migration upgrades v2 regex table cleanly to support smart match_type', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-smart-mig-'));
  const dbPath = path.join(tmpDir, 'v2.db');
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
      match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('exact', 'contains', 'regex')),
      reply_text TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
    );
    INSERT INTO sessions (session_id, account_name, api_key) VALUES ('s-v2', 'V2', 'k-v2');
    INSERT INTO auto_replies (session_id, keyword, match_type, reply_text) VALUES ('s-v2', '^hai$', 'regex', 'Halo');
  `);
  legacy.close();

  try {
    db.initDb(dbPath);
    const created = db.createAutoReply({
      session_id: 's-v2',
      keyword: 'hai',
      match_type: 'smart',
      reply_text: 'Halo {{nama|Bapak/Ibu}}',
    });
    assert.equal(created.match_type, 'smart');
    assert.equal(db.listAutoReplies({ session_id: 's-v2' }).length, 2);
  } finally {
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Smart Auto-Reply end-to-end: SessionManager, cooldown reset on update, context carry-over, simulation API & UI', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-smart-e2e-'));
  const dbPath = path.join(tmpDir, 'smart-e2e.db');
  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const origStart = SessionManager.startSession;
  const origDelete = SessionManager.deleteSession;
  const sentPayloads = [];
  SessionManager.startSession = async () => ({ session_id: 's-smart', status: 'connected' });
  SessionManager.deleteSession = async (id) => db.deleteSessionById(id);
  SessionManager.clients.set('s-smart', {
    sendMessage: async (_jid, text) => {
      sentPayloads.push(text);
      return { id: { _serialized: `out_${Date.now()}_${sentPayloads.length}` } };
    },
  });
  SessionManager._setState('s-smart', { status: 'connected' });

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginRes);
    assert.ok(adminCookie);

    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-smart', account_name: 'Layanan Smart' }),
    });

    // Create smart greeting rule and smart multi-word rule
    const arGreet = await (
      await fetch(`${baseUrl}/api/auto-replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-smart',
          keyword: 'hai',
          match_type: 'smart',
          reply_text: 'Halo {{nama|Bapak/Ibu}}, ada yang bisa dibantu?',
          cooldown_seconds: 60,
          priority: 100,
        }),
      })
    ).json();
    assert.equal(arGreet.success, true);
    assert.equal(arGreet.data.match_type, 'smart');

    const arPoliGigi = await (
      await fetch(`${baseUrl}/api/auto-replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          session_id: 's-smart',
          keyword: 'jadwal poli gigi',
          match_type: 'smart',
          reply_text: 'Poli Gigi buka Senin-Sabtu 08.00-13.00 WIB.',
          cooldown_seconds: 0,
          priority: 100,
        }),
      })
    ).json();
    assert.equal(arPoliGigi.success, true);

    // 1. Incoming "haii" with WhatsApp notifyName "Budi" matches "hai" smart rule
    const inbound1 = db.createMessageLog({
      session_id: 's-smart',
      direction: 'inbound',
      target_number: '6281122334455',
      message_type: 'chat',
      content: 'haii',
      status: 'received',
    });
    const match1 = await SessionManager._handleInboundAutomation('s-smart', '6281122334455@c.us', 'haii', {
      resolvedPhone: '6281122334455',
      isGroup: false,
      hasText: true,
      notifyName: 'Budi',
      inboundLogId: inbound1.id,
    });
    assert.equal(match1.ruleId, arGreet.data.id);
    const outLog1 = db.getMessageLogById(match1.logId);
    assert.equal(outLog1.content, 'Halo Budi, ada yang bisa dibantu?');

    // 2. Updating the rule immediately clears active cooldown so same peer gets replied right away
    const patchRes = await fetch(`${baseUrl}/api/auto-replies/${arGreet.data.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ reply_text: 'Haloo {{nama|Bapak/Ibu}}, silakan sebutkan keperluan Anda.' }),
    });
    assert.equal(patchRes.status, 200);

    const match2 = await SessionManager._handleInboundAutomation('s-smart', '6281122334455@c.us', 'halooo', {
      resolvedPhone: '6281122334455',
      isGroup: false,
      hasText: true,
      notifyName: 'Budi',
    });
    assert.equal(match2.ruleId, arGreet.data.id);
    assert.equal(
      db.getMessageLogById(match2.logId).content,
      'Haloo Budi, silakan sebutkan keperluan Anda.'
    );

    // 3. Multi-turn conversation context carry-over ("mau tanya jadwal poli" -> "kalau yang gigi?")
    const prevTurn = db.createMessageLog({
      session_id: 's-smart',
      direction: 'inbound',
      target_number: '6289988776655',
      message_type: 'chat',
      content: 'mau tanya jadwal poli dong',
      status: 'received',
    });
    const followUp = db.createMessageLog({
      session_id: 's-smart',
      direction: 'inbound',
      target_number: '6289988776655',
      message_type: 'chat',
      content: 'kalau yang gigi?',
      status: 'received',
    });
    const matchCtx = await SessionManager._handleInboundAutomation(
      's-smart',
      '6289988776655@c.us',
      'kalau yang gigi?',
      {
        resolvedPhone: '6289988776655',
        isGroup: false,
        hasText: true,
        inboundLogId: followUp.id,
      }
    );
    assert.ok(prevTurn.id < followUp.id);
    assert.equal(matchCtx.ruleId, arPoliGigi.data.id);

    // 4. Simulation endpoint tests saved rules and unsaved draft without incrementing hit_count
    const hitsBefore = db.getAutoReplyById(arGreet.data.id).hit_count;
    const simSavedRes = await fetch(`${baseUrl}/api/auto-replies/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-smart', message: 'haaaaiii!' }),
    });
    assert.equal(simSavedRes.status, 200);
    const simSaved = await simSavedRes.json();
    assert.equal(simSaved.data.matched, true);
    assert.equal(simSaved.data.rule.id, arGreet.data.id);
    assert.equal(db.getAutoReplyById(arGreet.data.id).hit_count, hitsBefore);

    const simDraftRes = await fetch(`${baseUrl}/api/auto-replies/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-smart',
        message: 'aslmkm kak',
        draft_rule: {
          keyword: 'assalamualaikum',
          match_type: 'smart',
          reply_text: 'Waalaikumsalam wr wb {{nama|Bapak/Ibu}}',
          priority: 50,
        },
      }),
    });
    assert.equal(simDraftRes.status, 200);
    const simDraft = await simDraftRes.json();
    assert.equal(simDraft.data.matched, true);
    assert.equal(simDraft.data.rule.isDraft, true);
    assert.equal(simDraft.data.renderedReply, 'Waalaikumsalam wr wb Bapak/Ibu');

    // OpenAPI spec documents smart enum & /api/auto-replies/test
    const spec = await (await fetch(`${baseUrl}/api/docs/openapi.json`, { headers: { Cookie: adminCookie } })).json();
    assert.ok(spec.paths['/api/auto-replies/test']);
    assert.ok(spec.paths['/api/auto-replies'].post.requestBody.content['application/json'].schema.properties.match_type.enum.includes('smart'));

    // UI includes smart option, help text, simulator controls & cooldown=0 default
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('<option value="smart">Cerdas (Pahami Konteks)</option>'));
    assert.ok(html.includes('id="arMatchHelpText"'));
    assert.ok(html.includes('id="arSimulatorForm"'));
    assert.ok(html.includes('id="arTestInput"'));
    assert.ok(html.includes('id="arTestResultBox"'));
    assert.ok(html.includes('id="arCooldownInput" type="number" min="0" value="0"'));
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
