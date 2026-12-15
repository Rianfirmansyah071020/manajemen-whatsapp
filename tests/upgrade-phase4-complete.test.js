const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'upg-p4-master-key';
process.env.AUTH_TOKEN_SECRET = 'upg-p4-auth-secret';
process.env.DATA_ENCRYPTION_KEY = 'upg-p4-data-encryption-key-test';
process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPasswordP4!123';

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const SessionManager = require('../src/services/SessionManager');
const SessionRouterService = require('../src/services/SessionRouterService');
const QueueService = require('../src/services/QueueService');
const WebhookService = require('../src/services/WebhookService');
const AuthService = require('../src/services/AuthService');
const { parseXlsxBuffer } = require('../src/utils/xlsxParser');
const { loginLimiter } = require('../src/controllers/authController');

function extractCookie(setCookieHdr) {
  return setCookieHdr ? String(setCookieHdr).split(';')[0] : '';
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildMinimalZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    localParts.push(localHdr, nameBuf, compBuf);
    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildSampleContactsXlsxBase64() {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Pasien" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;
  const strings = [
    'no_wa',
    'pasien',
    'poli',
    '081234567890',
    'Budi Santoso',
    'Poli Anak',
    '123',
    'Baris Salah',
    'Test',
  ];
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">
${strings.map((s) => `<si><t>${s}</t></si>`).join('')}
</sst>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
    <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>5</v></c></row>
    <row r="3"><c r="A3" t="s"><v>6</v></c><c r="B3" t="s"><v>7</v></c><c r="C3" t="s"><v>8</v></c></row>
  </sheetData>
</worksheet>`;

  const zipBuf = buildMinimalZipBuffer([
    ['xl/workbook.xml', workbookXml],
    ['xl/_rels/workbook.xml.rels', relsXml],
    ['xl/sharedStrings.xml', sharedStringsXml],
    ['xl/worksheets/sheet1.xml', sheetXml],
  ]);
  return zipBuf.toString('base64');
}

test('Phase 4 Complete: XLSX parser & Excel contacts import, Pool Routing, Retry Filtered, Flow Sim, SLA Analytics, Cloud Verify/Templates, Maintenance & UI', async () => {
  // 1. Unit test zero-dep OOXML/ZIP parser & AuthService hash comparison
  const xlsxB64 = buildSampleContactsXlsxBase64();
  const parsedXlsx = parseXlsxBuffer(Buffer.from(xlsxB64, 'base64'));
  assert.equal(parsedXlsx.sheetName, 'Pasien');
  assert.deepEqual(parsedXlsx.headers, ['no_wa', 'pasien', 'poli']);
  assert.equal(parsedXlsx.records.length, 2);
  assert.equal(parsedXlsx.records[0].pasien, 'Budi Santoso');

  assert.equal(
    await AuthService.isDefaultAdminPasswordHashAsync(AuthService.hashPassword('AdminPasswordP4!123')),
    true
  );
  assert.equal(
    await AuthService.isDefaultAdminPasswordHashAsync(AuthService.hashPassword('CustomStrongPass!999')),
    false
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-upg-p4-'));
  const dbPath = path.join(tmpDir, 'p4.db');
  const backupDir = path.join(tmpDir, 'backups');
  const logDir = path.join(tmpDir, 'logs');
  const prevBackupDir = process.env.AUTO_BACKUP_DIR;
  const prevLogDir = process.env.LOG_DIR;
  const prevGraphBase = process.env.META_GRAPH_API_BASE;
  process.env.AUTO_BACKUP_DIR = backupDir;
  process.env.LOG_DIR = logDir;
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, 'gateway-test.log'), '2026-12-08 INFO Server ready\n', 'utf8');

  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  let webhookHits = 0;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/v21.0/999000111/message_templates')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                name: 'pengingat_poli',
                language: 'id',
                status: 'APPROVED',
                category: 'UTILITY',
                components: [{ type: 'BODY', text: 'Halo {{1}}, jadwal Anda besok.' }],
              },
            ],
          })
        );
        return;
      }
      if (req.url.startsWith('/v21.0/1122334455')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '1122334455',
            verified_name: 'RSUD Pariaman Official',
            display_phone_number: '+62 812-3456-7890',
            quality_rating: 'GREEN',
          })
        );
        return;
      }
      if (req.url.startsWith('/webhook-replay')) {
        webhookHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: webhookHits }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockBase = `http://127.0.0.1:${mockServer.address().port}`;
  process.env.META_GRAPH_API_BASE = mockBase;

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const origStart = SessionManager.startSession;
  const origDelete = SessionManager.deleteSession;
  const origSendMsg = SessionManager.sendMessage;

  try {
    SessionManager.startSession = async (id) => ({ session_id: id, status: 'connected' });
    SessionManager.deleteSession = async () => {};
    SessionManager.sendMessage = async (sid, to, payload) => ({
      messageId: `wamid.${sid}.${Date.now()}`,
      to,
      payload,
    });

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPasswordP4!123' }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.headers.get('x-powered-by'), null, 'x-powered-by header must be disabled');
    const cookie = extractCookie(loginRes.headers.get('set-cookie'));
    const headers = { 'Content-Type': 'application/json', Cookie: cookie };

    // 2. Create two pooled Wwebjs sessions + one Cloud API session
    for (const sid of ['pool-a', 'pool-b']) {
      await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ session_id: sid, account_name: `Pool ${sid}`, category: 'cs', autoStart: false }),
      });
      db.updateSessionStatus(sid, 'connected', { phone_number: '628111000111' });
      SessionManager.states.set(sid, { status: 'connected' });
    }
    const cloudCreateRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        session_id: 'cloud-official',
        account_name: 'Meta Official',
        driver_type: 'cloud_api',
        driver_config: {
          cloudPhoneNumberId: '1122334455',
          cloudWabaId: '999000111',
          cloudAccessToken: 'EAAG-TEST-TOKEN',
          cloudGraphVersion: 'v21.0',
        },
        webhook_url: `${mockBase}/webhook-replay`,
        autoStart: false,
      }),
    });
    assert.equal(cloudCreateRes.status, 201);

    // 3. SessionRouterService unit + HTTP pool routing
    const adminAuth = { type: 'user', userId: 1, role: 'admin', actor: 'admin' };
    const r1 = SessionRouterService.selectCandidateSessions({
      auth: adminAuth,
      sessionCategory: 'cs',
      strategy: 'round_robin',
    });
    const r2 = SessionRouterService.selectCandidateSessions({
      auth: adminAuth,
      sessionCategory: 'cs',
      strategy: 'round_robin',
    });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.notEqual(r1.session.session_id, r2.session.session_id, 'round_robin alternates pool sessions');

    const sticky1 = SessionRouterService.selectCandidateSessions({
      auth: adminAuth,
      sessionCategory: 'cs',
      strategy: 'sticky_peer',
      peer: '6285511223344',
    });
    const sticky2 = SessionRouterService.selectCandidateSessions({
      auth: adminAuth,
      sessionCategory: 'cs',
      strategy: 'sticky_peer',
      peer: '6285511223344',
    });
    assert.equal(sticky1.session.session_id, sticky2.session.session_id, 'sticky_peer deterministically picks same session');

    const capFail = SessionRouterService.selectCandidateSessions({
      auth: adminAuth,
      sessionPool: ['cloud-official'],
      requirements: { isGroup: true },
    });
    assert.equal(capFail.ok, false);
    assert.equal(capFail.code, 400);

    const poolSendRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        session_category: 'cs',
        routing_strategy: 'least_used_quota',
        to: '6281234567890',
        message: 'Pesan lewat router pool',
      }),
    });
    assert.equal(poolSendRes.status, 202);
    const poolSendJson = await poolSendRes.json();
    assert.equal(poolSendJson.data.routed, true);
    assert.ok(['pool-a', 'pool-b'].includes(poolSendJson.data.session_id));

    // 4. Contacts Excel import dry-run + invalidRowsCsv + actual import with custom columnMap
    const dryRes = await fetch(`${baseUrl}/api/sessions/pool-a/contacts/import-dry-run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        xlsxBase64: xlsxB64,
        columnMap: { phoneCol: 'no_wa', nameCol: 'pasien' },
      }),
    });
    assert.equal(dryRes.status, 200);
    const dryJson = await dryRes.json();
    assert.equal(dryJson.data.validCount, 1);
    assert.equal(dryJson.data.invalidCount, 1);
    assert.ok(dryJson.data.invalidRowsCsv.includes('baris,nilai_mentah,alasan'));
    assert.ok(dryJson.data.invalidRowsCsv.includes('123'));

    const importRes = await fetch(`${baseUrl}/api/sessions/pool-a/contacts/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        xlsxBase64: xlsxB64,
        columnMap: { phoneCol: 'no_wa', nameCol: 'pasien' },
      }),
    });
    assert.equal(importRes.status, 201);
    const contactsListRes = await (await fetch(`${baseUrl}/api/sessions/pool-a/contacts`, { headers })).json();
    assert.equal(contactsListRes.data.length, 1);
    assert.equal(contactsListRes.data[0].name, 'Budi Santoso');
    assert.equal(contactsListRes.data[0].custom_fields.poli, 'Poli Anak');

    // 5. Retry Filtered + Schedule Clone + Analytics SLA & Export CSV/JSON
    const failedLog = db.createMessageLog({
      session_id: 'pool-a',
      target_number: '6281234567890',
      direction: 'outbound',
      message_type: 'text',
      content: 'Pesan gagal untuk retry filter',
      status: 'failed',
      error_message: 'Timeout uji',
    });
    assert.ok(failedLog.id > 0);
    const retryFiltRes = await fetch(`${baseUrl}/api/messages/retry-filtered`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ session_id: 'pool-a', q: 'retry filter' }),
    });
    assert.equal(retryFiltRes.status, 202);
    const retryFiltJson = await retryFiltRes.json();
    assert.equal(retryFiltJson.data.queuedCount, 1);

    const schedCreateRes = await (
      await fetch(`${baseUrl}/api/schedules`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          session_id: 'pool-a',
          to: '6281234567890',
          scheduled_at: '2026-12-20 09:00',
          message: 'Jadwal asli untuk clone',
        }),
      })
    ).json();
    const schedCloneRes = await fetch(`${baseUrl}/api/schedules/${schedCreateRes.data.id}/clone`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(schedCloneRes.status, 201);

    db.createMessageLog({
      session_id: 'pool-a',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '6287711223344',
      message_type: 'text',
      content: 'Informasi antrean pasien',
      status: 'sent',
      triggered_by: 'user:1',
    });
    const metaPatch = await fetch(`${baseUrl}/api/messages/conversations/6287711223344/meta?session_id=pool-a`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ assigned_user_id: 1, ticket_status: 'open' }),
    });
    assert.equal(metaPatch.status, 200);
    const analyticsJson = await (await fetch(`${baseUrl}/api/messages/analytics?days=90`, { headers })).json();
    assert.equal(analyticsJson.data.days, 90);
    assert.ok(analyticsJson.data.operatorSla);
    assert.ok(Array.isArray(analyticsJson.data.operatorSla.operators));
    assert.equal(analyticsJson.data.operatorSla.unansweredCount, 0);

    const csvExportRes = await fetch(`${baseUrl}/api/messages/analytics/export?days=30&format=csv`, { headers });
    assert.equal(csvExportRes.status, 200);
    const csvText = await csvExportRes.text();
    assert.ok(csvText.includes('operator_summary'));

    const jsonExportRes = await fetch(`${baseUrl}/api/messages/analytics/export?days=30&format=json`, { headers });
    assert.equal(jsonExportRes.status, 200);
    const jsonExport = await jsonExportRes.json();
    assert.ok(jsonExport.data.operatorSla);

    // 6. Flow Simulator Dry-Run + Active Flow States + Smart Synonym PUT
    const flowCreate = await (
      await fetch(`${baseUrl}/api/flows`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          session_id: 'pool-a',
          name: 'Flow Antrean Uji',
          trigger_type: 'keyword',
          trigger_keyword: 'antre',
          steps: [
            { id: 'tanya', type: 'question', variable: 'rm', prompt: 'Ketik No. RM:', next: 'selesai' },
            { id: 'selesai', type: 'message', prompt: 'Terima kasih, RM {{rm}} dicatat.' },
          ],
        }),
      })
    ).json();
    const simStep1 = await (
      await fetch(`${baseUrl}/api/flows/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ flow_id: flowCreate.data.id, message: 'antre' }),
      })
    ).json();
    assert.equal(simStep1.data.waitingStepId, 'tanya');
    assert.deepEqual(simStep1.data.replies, ['Ketik No. RM:']);

    const simStep2 = await (
      await fetch(`${baseUrl}/api/flows/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          flow_id: flowCreate.data.id,
          message: 'RM-999',
          current_step_id: simStep1.data.waitingStepId,
          context: simStep1.data.context,
        }),
      })
    ).json();
    assert.equal(simStep2.data.waitingStepId, null);
    assert.ok(simStep2.data.replies[0].includes('RM-999'));

    const dryStates = await (await fetch(`${baseUrl}/api/flows/${flowCreate.data.id}/states`, { headers })).json();
    assert.equal(dryStates.data.length, 0, 'Flow simulator dry-run must not persist chatbot_states');

    db.upsertChatbotState({
      session_id: 'pool-a',
      peer: '6287711223344',
      flow_id: flowCreate.data.id,
      current_step_id: 'tanya',
      context: { sample: 1 },
      timeout_minutes: 30,
    });
    const activeStates = await (await fetch(`${baseUrl}/api/flows/${flowCreate.data.id}/states`, { headers })).json();
    assert.equal(activeStates.data.length, 1);
    const clearStateRes = await fetch(`${baseUrl}/api/flows/${flowCreate.data.id}/states`, {
      method: 'DELETE',
      headers,
    });
    assert.equal(clearStateRes.status, 200);

    const synCreate = await (
      await fetch(`${baseUrl}/api/smart-synonyms`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ canonical_key: 'poli_anak', synonyms: 'pediatri,anak' }),
      })
    ).json();
    const synUpdateRes = await fetch(`${baseUrl}/api/smart-synonyms/${synCreate.data.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ canonical_key: 'poli_anak', synonyms: 'pediatri,anak,imunisasi' }),
    });
    assert.equal(synUpdateRes.status, 200);

    // 7. Cloud API Verify + WABA Templates + Multi-Webhook Edit + Dead-Letter Replay Bulk
    const verifyRes = await fetch(`${baseUrl}/api/sessions/cloud-official/cloud/verify`, {
      method: 'POST',
      headers,
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.data.verified_name, 'RSUD Pariaman Official');

    const wabaTplRes = await fetch(`${baseUrl}/api/sessions/cloud-official/cloud/templates?limit=10`, { headers });
    assert.equal(wabaTplRes.status, 200);
    const wabaTplJson = await wabaTplRes.json();
    assert.equal(wabaTplJson.data[0].name, 'pengingat_poli');

    const epCreate = await (
      await fetch(`${baseUrl}/api/sessions/cloud-official/webhooks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'SIMRS Hook', url: `${mockBase}/webhook-replay` }),
      })
    ).json();
    const epPatch = await fetch(`${baseUrl}/api/sessions/cloud-official/webhooks/${epCreate.data.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: 'SIMRS Updated', is_active: true, max_retries: 5 }),
    });
    assert.equal(epPatch.status, 200);

    db.createWebhookLog({
      session_id: 'cloud-official',
      endpoint_id: epCreate.data.id,
      event: 'message.received',
      target_url: `${mockBase}/webhook-replay`,
      http_status: 500,
      success: false,
      attempt: 3,
      max_attempts: 3,
      status: 'dead_letter',
      payload_json: JSON.stringify({ event: 'message.received', data: { body: 'dead letter test' } }),
    });
    const replayBulkRes = await fetch(`${baseUrl}/api/sessions/cloud-official/webhook-logs/retry-bulk`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ status: 'dead_letter' }),
    });
    assert.equal(replayBulkRes.status, 200);
    const replayBulkJson = await replayBulkRes.json();
    assert.equal(replayBulkJson.data.deliveredCount, 1);

    // 8. System Maintenance, Backup Download/Delete & Log Files Path-Traversal Guard
    const vacuumRes = await fetch(`${baseUrl}/api/system/database/vacuum`, { method: 'POST', headers, body: '{}' });
    assert.equal(vacuumRes.status, 200);
    const cachePruneRes = await fetch(`${baseUrl}/api/system/cache/prune`, { method: 'POST', headers, body: '{}' });
    assert.equal(cachePruneRes.status, 200);
    const resetCircuitsRes = await fetch(`${baseUrl}/api/system/webhooks/reset-circuits`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(resetCircuitsRes.status, 200);

    const backupRun = await (await fetch(`${baseUrl}/api/system/backups/run`, { method: 'POST', headers, body: '{}' })).json();
    const backupId = backupRun.data.id;
    const dlBackup = await fetch(`${baseUrl}/api/system/backups/${backupId}/download`, { headers });
    assert.equal(dlBackup.status, 200);
    const delBackup = await fetch(`${baseUrl}/api/system/backups/${backupId}`, { method: 'DELETE', headers });
    assert.equal(delBackup.status, 200);

    const logsList = await (await fetch(`${baseUrl}/api/system/logs/files`, { headers })).json();
    assert.ok(logsList.data.files.some((f) => f.filename === 'gateway-test.log'));
    const dlLogRes = await fetch(`${baseUrl}/api/system/logs/files/gateway-test.log`, { headers });
    assert.equal(dlLogRes.status, 200);
    assert.ok((await dlLogRes.text()).includes('Server ready'));

    const traversalRes = await fetch(`${baseUrl}/api/system/logs/files/..%2F..%2Fpackage.json`, { headers });
    assert.ok([400, 403, 404].includes(traversalRes.status), 'Log path traversal must be blocked');

    // 9. Frontend static contracts for Phase 4 controls & clean UI compliance
    const rootDir = path.join(__dirname, '..');
    const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
    const tabularJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'tabularImport.js'), 'utf8');
    const automationJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'automation.js'), 'utf8');
    const messagingJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'messaging.js'), 'utf8');
    const sessionsJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'sessions.js'), 'utf8');
    const systemJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'system.js'), 'utf8');

    assert.ok(tabularJs.includes('export async function parseTabularFile'));
    assert.ok(tabularJs.includes('export function openColumnMapperModal'));
    assert.ok(automationJs.includes('/api/flows/test'));
    assert.ok(messagingJs.includes('filterUnregisteredFromCsvTextarea'));
    assert.ok(sessionsJs.includes('/cloud/verify') && sessionsJs.includes('/cloud/templates'));
    assert.ok(systemJs.includes('/api/system/database/vacuum') && systemJs.includes('/api/system/logs/files'));

    for (const expectedId of [
      'flowVisualBuilderPanel',
      'flowSimModal',
      'flowStatesModal',
      'cloudTemplatesModal',
      'editWebhookEndpointModal',
      'btnRetryFilteredHistory',
      'btnExportAnalyticsCsv',
      'btnExportAnalyticsJson',
      'analyticsOperatorSlaBox',
      'btnVacuumDatabase',
      'btnPruneSystemCaches',
      'btnResetWebhookCircuits',
      'systemLogFilesContainer',
      'setAdminAlertWaNumber',
      'setAdminAlertWaSessionId',
      'btnRetryBulkWebhooks',
    ]) {
      assert.ok(html.includes(`id="${expectedId}"`), `Missing Phase 4 UI element #${expectedId}`);
    }
    assert.equal(html.includes('\u2014'), false, 'No em-dash allowed in HTML');
    assert.equal(html.includes('text-[10px]'), false, 'No sub-11px text allowed');
    assert.equal(html.includes('min-h-[32px]'), false, 'No sub-36px control height allowed');
  } finally {
    if (prevBackupDir === undefined) delete process.env.AUTO_BACKUP_DIR;
    else process.env.AUTO_BACKUP_DIR = prevBackupDir;
    if (prevLogDir === undefined) delete process.env.LOG_DIR;
    else process.env.LOG_DIR = prevLogDir;
    if (prevGraphBase === undefined) delete process.env.META_GRAPH_API_BASE;
    else process.env.META_GRAPH_API_BASE = prevGraphBase;

    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    SessionManager.sendMessage = origSendMsg;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mockServer) await new Promise((resolve) => mockServer.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
