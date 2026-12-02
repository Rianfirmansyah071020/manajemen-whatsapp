const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'tokens-master-key';
process.env.AUTH_TOKEN_SECRET = 'tokens-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPassword123!';

const db = require('../src/config/db');
const MessageComposer = require('../src/services/MessageComposerService');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const AuthService = require('../src/services/AuthService');
const { createApp } = require('../src/app');

function extractCookie(res) {
  const raw = res.headers.get('set-cookie') || '';
  return raw.split(';')[0] || '';
}

test('Message Tokens CRUD: seeding, RBAC, validation, runtime variable defaults, cache invalidation, OpenAPI & UI', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-msg-tokens-'));
  const dbPath = path.join(tmpDir, 'tokens.db');
  const { server } = createApp({ dbPath });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const adminHeaders = {
      'Content-Type': 'application/json',
      'X-API-Key': 'tokens-master-key',
    };

    // 1. Create two sessions + two operators (opOwner on sess-a, opOther on sess-b)
    await db.createSession({
      session_id: 'sess-a',
      account_name: 'Unit A',
      category: 'igd',
      api_key: 'tok_key_sess_a',
      status: 'connected',
      phone_number: '628111000111',
    });
    await db.createSession({
      session_id: 'sess-b',
      account_name: 'Unit B',
      category: 'poli',
      api_key: 'tok_key_sess_b',
      status: 'connected',
      phone_number: '628111000222',
    });

    const opA = db.createUser({
      username: 'op_alpha',
      full_name: 'Operator Alpha',
      password_hash: AuthService.hashPassword('PassAlpha123'),
      role: 'user',
      can_create_sessions: false,
      max_sessions: 0,
      is_active: true,
    });
    const opB = db.createUser({
      username: 'op_beta',
      full_name: 'Operator Beta',
      password_hash: AuthService.hashPassword('PassBeta123'),
      role: 'user',
      can_create_sessions: false,
      max_sessions: 0,
      is_active: true,
    });
    db.assignUserToSession({ user_id: opA.id, session_id: 'sess-a', permission: 'operator' });
    db.assignUserToSession({ user_id: opB.id, session_id: 'sess-b', permission: 'operator' });

    const loginResA = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_alpha', password: 'PassAlpha123' }),
    });
    assert.equal(loginResA.status, 200);
    const cookieA = extractCookie(loginResA);

    const loginResB = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_beta', password: 'PassBeta123' }),
    });
    assert.equal(loginResB.status, 200);
    const cookieB = extractCookie(loginResB);

    // 2. Verify initial 16 system default tokens are seeded once
    const listDefaultRes = await fetch(`${baseUrl}/api/message-tokens`, { headers: adminHeaders });
    assert.equal(listDefaultRes.status, 200);
    const listDefaultJson = await listDefaultRes.json();
    assert.equal(listDefaultJson.success, true);
    assert.equal(listDefaultJson.data.length, 16);
    const labels = listDefaultJson.data.map((r) => r.label);
    assert.ok(labels.includes('{{sapaan_waktu}}'));
    assert.ok(labels.includes('{{nama|Bapak/Ibu}}'));
    assert.ok(labels.includes('{{tanggal_hari_ini}}'));
    assert.ok(labels.includes('Spintax Salam'));
    assert.ok(labels.includes('Salam Islami'));
    assert.ok(labels.includes('{{nama_rs}}'));
    assert.ok(labels.includes('{{footer_rsud}}'));
    assert.ok(labels.includes('{{poli|Poliklinik}}'));
    assert.ok(labels.includes('Spintax Penutup'));
    assert.ok(labels.includes('Catatan Opt-Out'));

    // Verify pre-seeded custom default token resolves automatically at runtime
    const preseededFooter = MessageComposer.composeMessage({
      body: 'Layanan {{footer_rsud}}',
      session: { session_id: 'sess-b', account_name: 'Unit B' },
    });
    assert.equal(preseededFooter, 'Layanan RSUD Pariaman - Layanan Informasi Pasien');

    // Re-init DB check: deleted system token must stay deleted unless explicitly restored
    const sysGreeting = listDefaultJson.data.find((r) => r.label === '{{hari}}');
    assert.ok(sysGreeting);
    const delSysRes = await fetch(`${baseUrl}/api/message-tokens/${sysGreeting.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delSysRes.status, 200);

    // Trigger initDb again cleanly on same dbPath -> should NOT auto-resurrect deleted default token
    db.initDb(dbPath);
    const listAfterReinit = await (await fetch(`${baseUrl}/api/message-tokens`, { headers: adminHeaders })).json();
    assert.equal(listAfterReinit.data.length, 15);
    assert.ok(!listAfterReinit.data.some((r) => r.label === '{{hari}}'));

    // Operator cannot restore global defaults (403)
    const opRestoreRes = await fetch(`${baseUrl}/api/message-tokens/restore-defaults`, {
      method: 'POST',
      headers: { Cookie: cookieA },
    });
    assert.equal(opRestoreRes.status, 403);

    // Admin CAN restore missing system defaults without overwriting existing
    const adminRestoreRes = await fetch(`${baseUrl}/api/message-tokens/restore-defaults`, {
      method: 'POST',
      headers: adminHeaders,
    });
    assert.equal(adminRestoreRes.status, 200);
    const adminRestoreJson = await adminRestoreRes.json();
    assert.equal(adminRestoreJson.data.addedCount, 1);

    // 3. Validation checks
    const badReserved = await fetch(`${baseUrl}/api/message-tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        label: 'Sapaan Paksa',
        token_text: '{{sapaan_waktu}}',
        var_key: 'sapaan_waktu',
        default_value: 'Pagi Terus',
      }),
    });
    assert.equal(badReserved.status, 400);

    const badVarKey = await fetch(`${baseUrl}/api/message-tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        label: 'Invalid Key',
        token_text: '{{x}}',
        var_key: 'invalid key!',
      }),
    });
    assert.equal(badVarKey.status, 400);

    // 4. Create global custom token with auto-derived var_key from {{kode_ruang_uji}} & default_value
    const createGlobalRes = await fetch(`${baseUrl}/api/message-tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        label: 'Kode Ruang Uji',
        token_text: '{{kode_ruang_uji}}',
        default_value: 'Poli Umum Lt. 1',
        category: 'layanan',
        description: 'Identitas ruang uji khusus',
        sort_order: 180,
        is_shared: true,
      }),
    });
    assert.equal(createGlobalRes.status, 201);
    const createdGlobal = (await createGlobalRes.json()).data;
    assert.equal(createdGlobal.var_key, 'kode_ruang_uji');
    assert.equal(createdGlobal.default_value, 'Poli Umum Lt. 1');
    assert.equal(createdGlobal.is_shared, true);

    // Create session-specific override on sess-a for kode_ruang_uji
    const createSessARes = await fetch(`${baseUrl}/api/message-tokens`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        label: 'Ruang IGD VIP',
        token_text: '{{kode_ruang_uji}}',
        var_key: 'kode_ruang_uji',
        default_value: 'IGD-VIP-01',
        session_id: 'sess-a',
        category: 'igd',
        sort_order: 15,
        is_shared: true,
      }),
    });
    assert.equal(createSessARes.status, 201);
    const createdSessA = (await createSessARes.json()).data;

    // 5. Runtime composition & session override + cache invalidation + built-in safety
    const composedSessB = MessageComposer.composeMessage({
      body: 'Halo {{nama|Pasien}} - {{kode_ruang_uji}}',
      session: { session_id: 'sess-b', account_name: 'Unit B' },
    });
    assert.equal(composedSessB, 'Halo Pasien - Poli Umum Lt. 1');

    const composedSessA = MessageComposer.composeMessage({
      body: 'Halo {{nama|Pasien}} - {{kode_ruang_uji}}',
      session: { session_id: 'sess-a', account_name: 'Unit A' },
    });
    assert.equal(composedSessA, 'Halo Pasien - IGD-VIP-01');

    // Explicit caller/contact variable overrides custom token default
    const composedExplicit = MessageComposer.composeMessage({
      body: 'Halo {{nama|Pasien}} - {{kode_ruang_uji}}',
      variables: { kode_ruang_uji: 'Poli Jantung' },
      session: { session_id: 'sess-a', account_name: 'Unit A' },
    });
    assert.equal(composedExplicit, 'Halo Pasien - Poli Jantung');

    // Preview endpoint uses custom defaults
    const previewRes = await fetch(`${baseUrl}/api/templates/preview`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        body: 'Info dari {{kode_ruang_uji}} ({{sapaan_waktu}})',
        session_id: 'sess-a',
        count: 1,
      }),
    });
    assert.equal(previewRes.status, 200);
    const previewJson = await previewRes.json();
    assert.match(previewJson.data.previews[0], /^Info dari IGD-VIP-01 \((pagi|siang|sore|malam)\)$/);

    // Update global default & verify cache invalidated immediately
    const putGlobalRes = await fetch(`${baseUrl}/api/message-tokens/${createdGlobal.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ default_value: 'Poli Umum Terbaru' }),
    });
    assert.equal(putGlobalRes.status, 200);
    const recomposedSessB = MessageComposer.composeMessage({
      body: '{{kode_ruang_uji}}',
      session: { session_id: 'sess-b', account_name: 'Unit B' },
    });
    assert.equal(recomposedSessB, 'Poli Umum Terbaru');

    // 6. RBAC isolation checks
    // Non-admin opA creates a global-scoped token -> forced private (is_shared: false)
    const opACreateRes = await fetch(`${baseUrl}/api/message-tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        label: 'Catatan Alpha',
        token_text: 'Salam dari Alpha',
        is_shared: true,
      }),
    });
    assert.equal(opACreateRes.status, 201);
    const opAToken = (await opACreateRes.json()).data;
    assert.equal(opAToken.is_shared, false);

    // opB cannot see opA's private token in list and cannot mutate/delete opA or admin tokens
    const opBList = await (await fetch(`${baseUrl}/api/message-tokens`, { headers: { Cookie: cookieB } })).json();
    assert.ok(!opBList.data.some((r) => r.id === opAToken.id));
    assert.ok(!opBList.data.some((r) => r.id === createdSessA.id));

    const opBEditAdmin = await fetch(`${baseUrl}/api/message-tokens/${createdGlobal.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ label: 'Hijack' }),
    });
    assert.equal(opBEditAdmin.status, 403);

    const opBDelOpA = await fetch(`${baseUrl}/api/message-tokens/${opAToken.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookieB },
    });
    assert.equal(opBDelOpA.status, 403);

    // opA CAN edit & delete their own token
    const opAEditOwn = await fetch(`${baseUrl}/api/message-tokens/${opAToken.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ label: 'Catatan Alpha Edit' }),
    });
    assert.equal(opAEditOwn.status, 200);
    assert.equal((await opAEditOwn.json()).data.label, 'Catatan Alpha Edit');

    const opADelOwn = await fetch(`${baseUrl}/api/message-tokens/${opAToken.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookieA },
    });
    assert.equal(opADelOwn.status, 200);

    // Search & pagination query filter check
    const searchRes = await fetch(`${baseUrl}/api/message-tokens?q=IGD-VIP&category=igd&page=1&limit=10`, {
      headers: adminHeaders,
    });
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.data.length, 1);
    assert.equal(searchJson.data[0].id, createdSessA.id);

    // Delete sess-a token -> cache cleared so sess-a falls back to global default
    const delSessARes = await fetch(`${baseUrl}/api/message-tokens/${createdSessA.id}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(delSessARes.status, 200);
    const fallbackSessA = MessageComposer.composeMessage({
      body: '{{kode_ruang_uji}}',
      session: { session_id: 'sess-a', account_name: 'Unit A' },
    });
    assert.equal(fallbackSessA, 'Poli Umum Terbaru');

    // 7. OpenAPI parity + Frontend HTML structure
    const openapiRes = await fetch(`${baseUrl}/api/docs/openapi.json`, { headers: adminHeaders });
    const spec = await openapiRes.json();
    assert.ok(spec.paths['/api/message-tokens']?.get);
    assert.ok(spec.paths['/api/message-tokens']?.post);
    assert.ok(spec.paths['/api/message-tokens/restore-defaults']?.post);
    assert.ok(spec.paths['/api/message-tokens/{id}']?.put);
    assert.ok(spec.paths['/api/message-tokens/{id}']?.delete);

    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    [
      'tabOtomasiTokens',
      'otomasiTokensPanel',
      'tokenForm',
      'tokenPresetBar',
      'tokenLabelInput',
      'tokenTextInput',
      'tokenVarKeyInput',
      'tokenDefaultValueInput',
      'tokensListContainer',
      'tokensPaginationBar',
      'templateTokensChipBar',
      'arTokensChipBar',
      'singleTokensChipBar',
      'bulkTokensChipBar',
      'campTokensChipBar',
      'btnRestoreDefaultTokens',
    ].forEach((domId) => {
      assert.ok(html.includes(`id="${domId}"`), `Missing message-token DOM id: ${domId}`);
    });
  } finally {
    SchedulerService.stop();
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});

test('Message Tokens v1 -> v2 upgrade: migrates curated v2 defaults without resurrecting deleted v1 tokens', () => {
  const Database = require('better-sqlite3');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-msg-tokens-v2-'));
  const upgradeDbPath = path.join(tmpDir, 'upgrade.db');

  try {
    // Bootstrap schema first, then simulate an existing v1 database with {{hari}} deleted by user
    db.initDb(upgradeDbPath);
    db.closeDb();

    const rawDb = new Database(upgradeDbPath);
    rawDb.prepare("DELETE FROM message_tokens WHERE sort_order >= 80 OR label = '{{hari}}'").run();
    rawDb.prepare("DELETE FROM gateway_settings WHERE key = 'message_tokens_seeded_v2'").run();
    rawDb.prepare("INSERT OR REPLACE INTO gateway_settings (key, value) VALUES ('message_tokens_seeded_v1', '1')").run();
    const v1Count = rawDb.prepare('SELECT COUNT(*) AS cnt FROM message_tokens').get().cnt;
    assert.equal(v1Count, 6);
    rawDb.close();

    // Run v2 initDb migration
    db.initDb(upgradeDbPath);
    const { rows } = db.queryMessageTokens({ isAdmin: true, limit: 50 });
    assert.equal(rows.length, 15);
    assert.ok(!rows.some((r) => r.label === '{{hari}}'), 'Deleted v1 token {{hari}} must stay deleted');
    assert.ok(
      rows.some(
        (r) => r.label === '{{nama_rs}}' && r.default_value === 'RSUD Prof. H. Muhammad Yamin, S.H. Pariaman'
      )
    );
    assert.ok(rows.some((r) => r.label === '{{footer_rsud}}' && r.var_key === 'footer_rsud'));
    assert.ok(rows.some((r) => r.label === 'Salam Islami'));
    assert.ok(rows.some((r) => r.label === 'Spintax Penutup'));
    assert.ok(rows.some((r) => r.label === 'Catatan Opt-Out'));

    // Re-running initDb remains idempotent
    db.initDb(upgradeDbPath);
    assert.equal(db.queryMessageTokens({ isAdmin: true, limit: 50 }).rows.length, 15);
  } finally {
    db.closeDb();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
