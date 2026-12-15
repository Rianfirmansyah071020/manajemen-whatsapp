'use strict';

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
if (process.env.REDIS_ENABLED === undefined) process.env.REDIS_ENABLED = 'false';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const express = require('express');

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const { createGzipMiddleware } = require('../src/middlewares/compressionMiddleware');
const { sanitizeClientErrorMessage } = require('../src/utils/errorSanitizer');
const { parseXlsxBuffer } = require('../src/utils/xlsxParser');
const { CloudApiDriver } = require('../src/services/drivers/CloudApiDriver');
const { WwebjsDriver } = require('../src/services/drivers/WwebjsDriver');
const AutoReplySmartEngine = require('../src/services/AutoReplySmartEngine');
const BackupService = require('../src/services/BackupService');
const mediaStore = require('../src/utils/mediaStore');
const AuthService = require('../src/services/AuthService');
const { loginLimiter } = require('../src/controllers/authController');

function makeMiniZip(entries) {
  const parts = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const dataBuf = zlib.deflateRawSync(rawBuf);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    parts.push(lh, nameBuf, dataBuf);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(dataBuf.length, 20);
    ch.writeUInt32LE(rawBuf.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + dataBuf.length;
  }
  const cBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cBuf, eocd]);
}

function extractCookieValue(setCookieHeader, name) {
  const arr = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const raw of arr) {
    const seg = String(raw).split(';')[0];
    const eq = seg.indexOf('=');
    if (eq > 0 && seg.slice(0, eq).trim() === name) {
      return seg.slice(eq + 1).trim();
    }
  }
  return '';
}

test('WS1: errorSanitizer masks production internals, xlsxParser handles attribute order & headerless sheets, CloudApiDriver enforces byte caps & rich webhooks', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const masked = sanitizeClientErrorMessage(new Error('SQLITE_CONSTRAINT: C:\\secrets\\db.sqlite failed'));
    assert.equal(masked, 'Operasi tidak dapat diselesaikan');
    const safeDomain = sanitizeClientErrorMessage(new Error('Session "unit-igd" belum terhubung'));
    assert.equal(safeDomain, 'Session "unit-igd" belum terhubung');
  } finally {
    process.env.NODE_ENV = prevEnv;
  }

  const xlsxBuf = makeMiniZip([
    ['xl/workbook.xml', '<workbook><sheets><sheet r:id="rId1" name="Kontak" sheetId="1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Target="worksheets/sheet1.xml" Id="rId1" Type="x"/></Relationships>'],
    [
      'xl/worksheets/sheet1.xml',
      '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>081234567890</t></is></c><c r="B1" t="inlineStr"><is><t>628111</t></is></c></row></sheetData></worksheet>',
    ],
  ]);
  const parsedXlsx = parseXlsxBuffer(xlsxBuf);
  assert.equal(parsedXlsx.sheetName, 'Kontak');
  assert.deepEqual(parsedXlsx.headers, ['nomor', 'nama']);
  assert.deepEqual(parsedXlsx.records, [{ nomor: '081234567890', nama: '628111' }]);

  const driver = new CloudApiDriver();
  const normalized = driver.normalizeInboundWebhook({
    entry: [
      {
        changes: [
          {
            value: {
              metadata: { phone_number_id: '123456' },
              contacts: [{ wa_id: '6281234567890', profile: { name: 'Pasien A' } }],
              messages: [
                {
                  id: 'wamid.loc1',
                  from: '6281234567890',
                  timestamp: '1700000000',
                  type: 'location',
                  location: { latitude: -0.6258, longitude: 100.1204, name: 'RSUD' },
                },
                {
                  id: 'wamid.react1',
                  from: '6281234567890',
                  timestamp: '1700000005',
                  type: 'reaction',
                  reaction: { message_id: 'wamid.orig', emoji: '👍' },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  assert.equal(normalized.messages[0].messageType, 'location');
  assert.ok(normalized.messages[0].body.includes('RSUD'));
  assert.equal(normalized.messages[1].messageType, 'reaction');
  assert.ok(normalized.messages[1].body.includes('👍'));

  driver._fetch = async (url) => {
    if (String(url).includes('lookaside')) {
      const oversizedStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
          controller.close();
        },
      });
      return new Response(oversizedStream, {
        status: 200,
        headers: { 'content-type': 'application/pdf', 'content-length': String(30 * 1024 * 1024) },
      });
    }
    return new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/media/1', mime_type: 'application/pdf' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  await assert.rejects(
    () => driver.downloadMedia({ driver_config: { cloudAccessToken: 'tok-test' } }, 'media-1'),
    /batas/i
  );
});

test('WS1-4 Backend API: SmartSynonym auto invalidation, operator RBAC, FTS5 scoping, conversations sync, BackupService mutex & compression Vary/SSE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reg-ws-'));
  const dbPath = path.join(dir, 'gw.db');
  process.env.AUTH_SECRET = 'reg-secret-test-1234567890abcdef';
  process.env.COOKIE_SECURE = 'false';
  const prevDefaultPass = process.env.INITIAL_ADMIN_PASSWORD;
  process.env.INITIAL_ADMIN_PASSWORD = 'AdminPasswordTest!123';

  await loginLimiter.clearAsync?.('::1:admin').catch(() => {});
  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    db.setCustomSynonymsInvalidator(AutoReplySmartEngine.invalidateCustomSynonyms);
    db.createSession({ session_id: 'ws-sess-a', account_name: 'Unit A', api_key: 'wa_sk_a_123456' });
    db.createSession({ session_id: 'ws-sess-b', account_name: 'Unit B', api_key: 'wa_sk_b_123456' });

    // Custom synonym cache auto-invalidation without manual call
    const beforeEval = AutoReplySmartEngine.evaluateSmartKeywordMatch('polianak', 'mau ke ruang pediatri', [], 'ws-sess-a');
    assert.equal(beforeEval.matched, false);
    db.createSmartSynonym({ session_id: 'ws-sess-a', canonical_key: 'polianak', synonyms: ['pediatri'] });
    const afterEval = AutoReplySmartEngine.evaluateSmartKeywordMatch('polianak', 'mau ke ruang pediatri', [], 'ws-sess-a');
    assert.equal(afterEval.matched, true);

    // FTS5 contact search isolated strictly per session
    db.upsertSessionContact({ session_id: 'ws-sess-a', phone_number: '628111000111', name: 'Pasien Kardio' });
    db.upsertSessionContact({ session_id: 'ws-sess-b', phone_number: '628222000222', name: 'Pasien Kardio' });
    const ftsA = db.listSessionContacts('ws-sess-a', { q: 'Kardio' });
    assert.equal(ftsA.total, 1);
    assert.equal(ftsA.rows[0].phone_number, '628111000111');

    // conversations.last_message updated on edit + fast markAllInboxPeersRead
    db.createMessageLog({
      session_id: 'ws-sess-a',
      direction: 'outbound',
      target_number: '628111000111',
      message_type: 'text',
      content: 'Pesan awal',
      status: 'sent',
      wa_message_id: 'wa-edit-1',
    });
    db.markMessageLogEdited('wa-edit-1', 'Pesan sesudah edit', 'ws-sess-a');
    const convs = db.querySessionConversations('ws-sess-a', { page: 1, limit: 10 });
    assert.equal(convs.rows[0].lastMessage, 'Pesan sesudah edit');
    const readRes = db.markAllInboxPeersRead({ actorKey: 'admin:1', sessionId: 'ws-sess-a' });
    assert.ok(readRes.updatedPeers >= 1);

    // Agent RBAC blocked on automation writes, Operator allowed
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: process.env.INITIAL_ADMIN_USERNAME || 'admin', password: 'AdminPasswordTest!123' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie')];
    const adminJwt = extractCookieValue(setCookies, AuthService.COOKIE_NAME);
    const adminCsrf = extractCookieValue(setCookies, AuthService.CSRF_COOKIE_NAME);
    const adminCookie = `${AuthService.COOKIE_NAME}=${adminJwt}; ${AuthService.CSRF_COOKIE_NAME}=${adminCsrf}`;

    const uAgent = db.createUser({
      username: 'agent_only',
      full_name: 'Agent Only',
      password_hash: AuthService.hashPassword('PassAgent!123'),
      role: 'user',
      can_create_sessions: false,
      max_sessions: 0,
    });
    db.assignUserToSession({ user_id: uAgent.id, session_id: 'ws-sess-a', permission: 'agent' });

    const agentLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'agent_only', password: 'PassAgent!123' }),
    });
    const agCookies = agentLogin.headers.getSetCookie ? agentLogin.headers.getSetCookie() : [agentLogin.headers.get('set-cookie')];
    const agJwt = extractCookieValue(agCookies, AuthService.COOKIE_NAME);
    const agCsrf = extractCookieValue(agCookies, AuthService.CSRF_COOKIE_NAME);
    const agentCookie = `${AuthService.COOKIE_NAME}=${agJwt}; ${AuthService.CSRF_COOKIE_NAME}=${agCsrf}`;

    const arDenied = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: agentCookie, 'X-CSRF-Token': agCsrf },
      body: JSON.stringify({ session_id: 'ws-sess-a', keyword: 'halo', match_type: 'contains', reply_text: 'Hi' }),
    });
    assert.equal(arDenied.status, 403);

    // Settings human_handoff_on_manual_reply persisted
    assert.equal(db.getGatewaySetting('human_handoff_on_manual_reply'), 'false');
    const setRes = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'X-CSRF-Token': adminCsrf },
      body: JSON.stringify({ human_handoff_on_manual_reply: true }),
    });
    assert.equal(setRes.status, 200);
    assert.equal(db.getGatewaySetting('human_handoff_on_manual_reply'), 'true');

    // Compression preserves existing Vary & skips text/event-stream
    const compApp = express();
    compApp.use(createGzipMiddleware({ thresholdBytes: 32 }));
    compApp.get('/vary-test', (_req, res) => {
      res.setHeader('Vary', 'Origin');
      res.json({ pad: 'x'.repeat(200) });
    });
    compApp.get('/sse-test', (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${'y'.repeat(150)}\n\n`);
      res.end();
    });
    const compServer = await new Promise((resolve) => {
      const s = compApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const compPort = compServer.address().port;
      const vRes = await fetch(`http://127.0.0.1:${compPort}/vary-test`, {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      const varyHdr = (vRes.headers.get('vary') || '').toLowerCase();
      assert.ok(varyHdr.includes('origin') && varyHdr.includes('accept-encoding'));
      const sseRes = await fetch(`http://127.0.0.1:${compPort}/sse-test`, {
        headers: { 'Accept-Encoding': 'gzip' },
      });
      assert.equal(sseRes.headers.get('content-encoding'), null);
    } finally {
      await new Promise((resolve) => compServer.close(resolve));
    }

    // BackupService concurrent restore mutex
    BackupService.restoringPromise = Promise.resolve();
    try {
      await assert.rejects(
        () => BackupService.restoreFromBackup({ filename: 'missing.db.gz' }),
        (err) => err.statusCode === 409
      );
    } finally {
      BackupService.restoringPromise = null;
    }

    // mediaStore.pruneChromiumAndGeoCachesAsync respects wwebjsMaxAgeDays
    const staleCacheDir = path.join(dir, 'wwebjs_cache');
    fs.mkdirSync(staleCacheDir, { recursive: true });
    const oldFile = path.join(staleCacheDir, 'old.html');
    fs.writeFileSync(oldFile, 'stale');
    const oldDate = new Date(Date.now() - 10 * 86400 * 1000);
    fs.utimesSync(oldFile, oldDate, oldDate);
    const prevCacheEnv = process.env.WWEBJS_CACHE_PATH;
    process.env.WWEBJS_CACHE_PATH = staleCacheDir;
    try {
      const pruneRes = await mediaStore.pruneChromiumAndGeoCachesAsync({
        pruneChromiumCaches: false,
        wwebjsMaxAgeDays: 5,
      });
      assert.equal(pruneRes.removedFiles, 1);
      assert.equal(fs.existsSync(oldFile), false);
    } finally {
      if (prevCacheEnv === undefined) delete process.env.WWEBJS_CACHE_PATH;
      else process.env.WWEBJS_CACHE_PATH = prevCacheEnv;
    }
  } finally {
    if (prevDefaultPass === undefined) delete process.env.INITIAL_ADMIN_PASSWORD;
    else process.env.INITIAL_ADMIN_PASSWORD = prevDefaultPass;
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WS2-4 Frontend & Ops contracts: CSS classes, HTML controls, JS HMAC fallback, Docker/env parity', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const cssBuilt = fs.readFileSync(path.join(rootDir, 'public', 'vendor', 'tailwind.min.css'), 'utf8');
  for (const selector of ['app-alert-warn', 'app-badge-sky', 'app-bubble-outbound', 'app-bubble-inbound', '--shadow-float']) {
    assert.ok(cssBuilt.includes(selector), `Built CSS missing ${selector}`);
  }

  const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  for (const id of [
    'setHumanHandoffOnManualReply',
    'inputSessionAutoStart',
    'inputCustomSessionApiKey',
    'integMultiWhEvents',
    'integTplName',
    'integInterType',
    'columnMapperModal',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }

  const integrationSrc = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'integration.js'), 'utf8');
  assert.ok(integrationSrc.includes('hmacSha256HexFallback'));
  assert.ok(integrationSrc.includes('export function sha256BytesFallback'));

  const compose = fs.readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('SQLITE_DB_PATH:'), 'docker-compose uses SQLITE_DB_PATH');
  assert.ok(compose.includes('init: true'), 'docker-compose sets init: true');
  assert.ok(compose.includes('noeviction'), 'Redis configured with noeviction');

  const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('tini'), 'Dockerfile installs tini');
  assert.ok(dockerfile.includes('/api/readyz'), 'Dockerfile healthcheck probes /api/readyz');

  const wweb = new WwebjsDriver();
  const prevCache = process.env.WWEBJS_CACHE_PATH;
  const prevTimeout = process.env.WWEBJS_AUTH_TIMEOUT_MS;
  process.env.WWEBJS_CACHE_PATH = path.join(os.tmpdir(), 'wa-cache-test');
  process.env.WWEBJS_AUTH_TIMEOUT_MS = '33000';
  try {
    const client = wweb.createClient({ sessionId: 'drv-test', dataPath: os.tmpdir() });
    assert.equal(client.options.authTimeoutMs, 33000);
    assert.equal(client.options.webVersionCache.type, 'local');
  } finally {
    if (prevCache === undefined) delete process.env.WWEBJS_CACHE_PATH;
    else process.env.WWEBJS_CACHE_PATH = prevCache;
    if (prevTimeout === undefined) delete process.env.WWEBJS_AUTH_TIMEOUT_MS;
    else process.env.WWEBJS_AUTH_TIMEOUT_MS = prevTimeout;
  }
});

test('Frontend JS modules and classic scripts parse without SyntaxError', () => {
  const rootDir = path.resolve(__dirname, '..');
  const modulesDir = path.join(rootDir, 'public', 'js', 'modules');
  const moduleFiles = [
    path.join(rootDir, 'public', 'js', 'app.js'),
    ...fs.readdirSync(modulesDir).filter((f) => f.endsWith('.js')).map((f) => path.join(modulesDir, f)),
  ];
  for (const filePath of moduleFiles) {
    const code = fs.readFileSync(filePath, 'utf8');
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: code, stdio: 'pipe' });
  }
  const classicFiles = ['theme-init.js', 'utils.js', 'live-select.js', 'target-picker.js'];
  for (const rel of classicFiles) {
    const filePath = path.join(rootDir, 'public', 'js', rel);
    new vm.Script(fs.readFileSync(filePath, 'utf8'), { filename: rel });
  }

  // Static cross-module import audit so callers like openModal() cannot miss an ES import
  const exportMap = new Map();
  for (const filePath of moduleFiles) {
    if (filePath.endsWith('app.js')) continue;
    const src = fs.readFileSync(filePath, 'utf8');
    exportMap.set(
      path.basename(filePath),
      [...src.matchAll(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/gm)].map((m) => m[1])
    );
  }
  const missingImports = [];
  for (const filePath of moduleFiles) {
    const src = fs.readFileSync(filePath, 'utf8');
    const localDefs = new Set();
    for (const m of src.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) localDefs.add(m[1]);
    for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z0-9_]+)/g)) localDefs.add(m[1]);
    for (const m of src.matchAll(/\bconst\s*\{([^}]+)\}\s*=/gs)) {
      for (const part of m[1].split(',')) {
        const key = part.trim().split(':').pop().trim();
        if (key) localDefs.add(key);
      }
    }
    const imported = new Set();
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']+'/gs)) {
      for (const part of m[1].split(',')) {
        const alias = part.trim().split(/\s+as\s+/).pop().trim();
        if (alias) imported.add(alias);
      }
    }
    const selfName = path.basename(filePath);
    for (const [modName, fns] of exportMap.entries()) {
      if (modName === selfName) continue;
      for (const fn of fns) {
        const callRe = new RegExp(`(?<!\\.)\\b${fn}\\s*\\(`, 'g');
        if (callRe.test(src) && !imported.has(fn) && !localDefs.has(fn)) {
          missingImports.push(`${path.relative(rootDir, filePath)} calls ${fn}() without importing from ${modName}`);
        }
      }
    }
  }
  assert.deepEqual(missingImports, []);
});
