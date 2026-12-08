const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'upg-p2-master-key';
process.env.AUTH_TOKEN_SECRET = 'upg-p2-auth-secret';
process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPasswordP2!123';

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const BackupService = require('../src/services/BackupService');
const { WwebjsDriver } = require('../src/services/drivers/WwebjsDriver');
const { sanitizeProxyUrl } = require('../src/services/drivers/WaTransportAdapter');
const { appendFileLog, flushFileLogs, runWithCorrelationContext } = require('../src/utils/logger');
const { loginLimiter } = require('../src/controllers/authController');

function extractCookie(hdr) {
  return hdr ? hdr.split(';')[0] : '';
}

test('Upgrade Phase 2-3: Drivers (Wwebjs proxy, Cloud API), Hibernation, Chatbot Flow + SIMRS HTTP + Handoff, Synonyms, Encrypted Backup/Restore & Observability', async () => {
  // 1. Unit check proxy sanitization & WwebjsDriver args
  assert.equal(sanitizeProxyUrl('http://user:pass@proxy.internal:8080\n--evil').ok, false);
  const wwebDriver = new WwebjsDriver();
  const { args, proxyAuth } = wwebDriver.buildPuppeteerArgs({
    proxyUrl: 'http://myuser:mysecret@10.1.2.3:3128',
  });
  assert.ok(args.includes('--proxy-server=http://10.1.2.3:3128'));
  assert.ok(args.every((a) => !a.includes('mysecret')), 'proxy password must never be placed in Chromium CLI args');
  assert.deepEqual(proxyAuth, { username: 'myuser', password: 'mysecret' });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-upg-p2-'));
  const dbPath = path.join(tmpDir, 'p2.db');
  const backupDir = path.join(tmpDir, 'backups');
  const logDir = path.join(tmpDir, 'logs');
  process.env.AUTO_BACKUP_DIR = backupDir;
  process.env.LOG_DIR = logDir;
  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  // Local mock HTTP server simulating Meta Graph API v21.0 + SIMRS Antrean API + AI Fallback API
  const graphRequests = [];
  const mockApiServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url.startsWith('/v21.0/')) {
        graphRequests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(bodyStr || '{}') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ messages: [{ id: `wamid.cloud.${graphRequests.length}` }] }));
        return;
      }
      if (req.url.startsWith('/simrs/antrean')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ nomor: 'A-012', poli: 'Poli Penyakit Dalam', status: 'Menunggu' }));
        return;
      }
      if (req.url.startsWith('/ai-fallback')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ reply: 'Jawaban dari layanan AI rumah sakit.' }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((resolve) => mockApiServer.listen(0, '127.0.0.1', resolve));
  const mockBase = `http://127.0.0.1:${mockApiServer.address().port}`;
  process.env.META_GRAPH_API_BASE = mockBase;

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPasswordP2!123' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        queue_min_delay_ms: 5,
        queue_max_delay_ms: 10,
        quiet_hours_enabled: false,
        auto_optout_enabled: true,
        auto_optout_reply: 'Anda telah opt-out. Balas MULAI untuk aktif lagi.',
        auto_resubscribe_reply: 'Nomor Anda aktif kembali.',
        ai_fallback_enabled: true,
        ai_fallback_webhook_url: `${mockBase}/ai-fallback`,
      }),
    });

    // 2. Cloud API session (no Chromium needed!) + Meta Webhook Verification & Signed Inbound + Outbound Graph v21.0
    const cloudCreateRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-cloud-official',
        account_name: 'WA Resmi Cloud API',
        driver_type: 'cloud_api',
        driver_config: {
          cloudPhoneNumberId: '100999888777',
          cloudAccessToken: 'EAA_MOCK_TOKEN_12345',
          cloudVerifyToken: 'verify_tok_rsud',
          cloudAppSecret: 'meta_app_sec_xyz',
        },
        autoStart: true,
      }),
    });
    assert.equal(cloudCreateRes.status, 201);
    const cloudSess = (await cloudCreateRes.json()).data;
    assert.equal(cloudSess.status, 'connected');
    assert.equal(cloudSess.capabilities.supportsQr, false);
    assert.equal(cloudSess.driver_config.cloud_access_token_configured, true);
    assert.equal(SessionManager.clients.has('s-cloud-official'), false);

    // Send outbound via CloudApiDriver
    const sendCloudRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-cloud-official',
        to: '081234567890',
        message: 'Antrean Anda siap dipanggil',
      }),
    });
    assert.equal(sendCloudRes.status, 202);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(graphRequests.length, 1);
    assert.equal(graphRequests[0].url, '/v21.0/100999888777/messages');
    assert.equal(graphRequests[0].auth, 'Bearer EAA_MOCK_TOKEN_12345');
    assert.equal(graphRequests[0].body.to, '6281234567890');
    const sentLogId = db.getMessageLogByWaId('wamid.cloud.1', 's-cloud-official');
    assert.ok(sentLogId);

    // Meta Webhook Hub Verification GET
    const verifyRes = await fetch(
      `${baseUrl}/api/webhooks/meta-cloud/s-cloud-official?hub.mode=subscribe&hub.verify_token=verify_tok_rsud&hub.challenge=CHALLENGE_999`
    );
    assert.equal(verifyRes.status, 200);
    assert.equal(await verifyRes.text(), 'CHALLENGE_999');

    // Custom Smart Synonym + Multi-step Chatbot Flow + SIMRS HTTP Lookup + Human Handoff!
    const synRes = await fetch(`${baseUrl}/api/smart-synonyms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-cloud-official',
        canonical_key: 'poli_mata',
        synonyms: ['katarak', 'optalmologi'],
      }),
    });
    assert.equal(synRes.status, 201);

    const arRes = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-cloud-official',
        keyword: 'poli_mata',
        match_type: 'smart',
        reply_text: 'Poli Mata buka setiap Senin-Jumat.',
      }),
    });
    assert.equal(arRes.status, 201);

    const flowRes = await fetch(`${baseUrl}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-cloud-official',
        name: 'Cek Antrean SIMRS',
        trigger_type: 'keyword',
        trigger_keyword: 'cek antrean',
        steps: [
          { id: 'ask_rm', type: 'question', variable: 'rm', prompt: 'Ketik No. RM:', next: 'simrs_call' },
          {
            id: 'simrs_call',
            type: 'http_lookup',
            http: { urlTemplate: `${mockBase}/simrs/antrean?rm={{rm}}`, method: 'GET', resultVar: 'simrs' },
            next: 'reply_ok',
          },
          { id: 'reply_ok', type: 'message', prompt: 'Nomor antrean {{simrs_nomor}} di {{simrs_poli}}' },
        ],
      }),
    });
    assert.equal(flowRes.status, 201);

    // Helper to POST signed Meta Cloud webhook
    const postSignedMeta = async (payloadObj) => {
      const raw = JSON.stringify(payloadObj);
      const sig = `sha256=${crypto.createHmac('sha256', 'meta_app_sec_xyz').update(raw).digest('hex')}`;
      return fetch(`${baseUrl}/api/webhooks/meta-cloud/s-cloud-official`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig },
        body: raw,
      });
    };

    // Status ack & Multi-step Flow turn 1 ("cek antrean")
    assert.equal(
      (
        await postSignedMeta({
          entry: [
            {
              changes: [
                {
                  value: {
                    statuses: [{ id: 'wamid.cloud.1', status: 'delivered', recipient_id: '6281234567890' }],
                    messages: [
                      { id: 'wamid.in.1', from: '6281999111222', type: 'text', text: { body: 'cek antrean' } },
                    ],
                  },
                },
              ],
            },
          ],
        })
      ).status,
      200
    );
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(db.getMessageLogByWaId('wamid.cloud.1', 's-cloud-official').status, 'delivered');
    assert.ok(graphRequests.some((g) => g.body.text?.body === 'Ketik No. RM:'));

    // Multi-step Flow turn 2 ("004567") -> triggers SIMRS HTTP Lookup & sends antrean message!
    await postSignedMeta({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [{ id: 'wamid.in.2', from: '6281999111222', type: 'text', text: { body: '004567' } }],
              },
            },
          ],
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(graphRequests.some((g) => g.body.text?.body === 'Nomor antrean A-012 di Poli Penyakit Dalam'));

    // Dynamic smart synonym match ("katarak" triggers rule keyword "poli_mata"!)
    await postSignedMeta({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [{ id: 'wamid.in.3', from: '6281999333444', type: 'text', text: { body: 'kapan operasi katarak' } }],
              },
            },
          ],
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(graphRequests.some((g) => g.body.text?.body === 'Poli Mata buka setiap Senin-Jumat.'));

    // AI Fallback when no flow or rule matches
    await postSignedMeta({
      entry: [
        {
          changes: [
            {
              value: {
                messages: [{ id: 'wamid.in.4', from: '6281999555666', type: 'text', text: { body: 'pertanyaan acak sangat spesifik' } }],
              },
            },
          ],
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 160));
    assert.ok(graphRequests.some((g) => g.body.text?.body === 'Jawaban dari layanan AI rumah sakit.'));

    // Human-Handoff Pause silences bot/flow until turned off
    await fetch(`${baseUrl}/api/messages/conversations/6281999333444/handoff?session_id=s-cloud-official`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ active: true, minutes: 30 }),
    });
    const beforeHandoffCount = graphRequests.length;
    await SessionManager._handleInboundAutomation('s-cloud-official', '6281999333444@c.us', 'cek antrean');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(graphRequests.length, beforeHandoffCount, 'bot must stay silent while human handoff active');

    // Auto Opt-Out & Resubscribe confirmation
    await SessionManager._handleInboundAutomation('s-cloud-official', '6281999777888@c.us', 'STOP');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(db.getSessionContactByPhone('s-cloud-official', '6281999777888').is_opted_out, true);
    assert.ok(graphRequests.some((g) => g.body.text?.body?.includes('opt-out')));

    await SessionManager._handleInboundAutomation('s-cloud-official', '6281999777888@c.us', 'MULAI');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(db.getSessionContactByPhone('s-cloud-official', '6281999777888').is_opted_out, false);
    assert.ok(graphRequests.some((g) => g.body.text?.body?.includes('aktif kembali')));

    // 3. Auto-Hibernation idle & queue auto-wake
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-hib-test',
        account_name: 'Sesi Hibernasi',
        driver_type: 'wwebjs',
        idle_hibernate_minutes: 5,
        autoStart: false,
      }),
    });
    SessionManager.clients.set('s-hib-test', { destroy: async () => {} });
    SessionManager._setState('s-hib-test', { status: 'connected' });
    db.updateSessionStatus('s-hib-test', 'connected');
    db.getDb()
      .prepare("UPDATE sessions SET last_activity_at = datetime('now', '-10 minutes') WHERE session_id = 's-hib-test'")
      .run();

    const hibCheck = await SessionManager.checkIdleHibernation();
    assert.deepEqual(hibCheck.hibernated, ['s-hib-test']);
    assert.equal(db.getSessionById('s-hib-test').status, 'hibernated');
    assert.equal(db.getSessionById('s-hib-test').is_hibernated, true);
    assert.equal(db.getRestorableSessions().some((s) => s.session_id === 's-hib-test'), false);

    let wakeCalled = false;
    const origWake = SessionManager.wakeSessionIfHibernated.bind(SessionManager);
    SessionManager.wakeSessionIfHibernated = async (sid) => {
      if (sid === 's-hib-test') wakeCalled = true;
      return { woke: true, status: 'connected' };
    };
    await QueueService.enqueue('s-hib-test', { to: '628111222333', message: 'Wake up' });
    assert.equal(wakeCalled, true);
    SessionManager.wakeSessionIfHibernated = origWake;

    // 4. Encrypted Backup & Integrity-Checked Restore + Fake Restore Rejection
    const runBakRes = await fetch(`${baseUrl}/api/system/backups/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ encrypt: true }),
    });
    assert.equal(runBakRes.status, 201);
    const backupRow = (await runBakRes.json()).data;
    assert.equal(backupRow.encrypted, true);
    assert.ok(fs.existsSync(backupRow.file_path));

    // Delete smart synonym -> restore -> confirm smart synonym returns!
    db.deleteSmartSynonym((await synRes.json()).data.id);
    assert.equal(db.listSmartSynonyms({ sessionId: 's-cloud-official', includeGlobal: false }).length, 0);

    const restoreRes = await fetch(`${baseUrl}/api/system/backups/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ backup_id: backupRow.id }),
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(db.listSmartSynonyms({ sessionId: 's-cloud-official', includeGlobal: false }).length, 1);

    // Reject corrupted file restore cleanly
    const corruptName = 'corrupt-fake.db';
    fs.writeFileSync(path.join(backupDir, corruptName), Buffer.from('not-a-sqlite-file', 'utf8'));
    const badRestore = await fetch(`${baseUrl}/api/system/backups/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ filename: corruptName }),
    });
    assert.equal(badRestore.status, 400);

    // 5. Observability: Correlation ID header, JSON log format, Prometheus durable metrics
    assert.ok(verifyRes.headers.get('x-request-id'));
    process.env.ENABLE_TEST_FILE_LOG = 'true';
    process.env.LOG_FORMAT = 'json';
    await runWithCorrelationContext({ correlationId: 'cid-verify-999' }, async () => {
      appendFileLog('info', 'Structured log check');
      await flushFileLogs();
    });
    const logFiles = fs.readdirSync(logDir);
    assert.ok(logFiles.length >= 1);
    const logContent = fs.readFileSync(path.join(logDir, logFiles[0]), 'utf8');
    const parsedLog = JSON.parse(logContent.trim().split('\n').pop());
    assert.equal(parsedLog.correlationId, 'cid-verify-999');
    assert.equal(parsedLog.message, 'Structured log check');

    const promRes = await fetch(`${baseUrl}/metrics`, { headers: { Cookie: adminCookie } });
    assert.equal(promRes.status, 200);
    const promText = await promRes.text();
    assert.ok(promText.includes('wa_gateway_webhooks_durable_queued_total'));
    assert.ok(promText.includes('wa_gateway_webhooks_inflight'));
  } finally {
    SchedulerService.stop();
    await QueueService.shutdown();
    await new Promise((resolve) => mockApiServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    delete process.env.AUTO_BACKUP_DIR;
    delete process.env.LOG_DIR;
    delete process.env.META_GRAPH_API_BASE;
    delete process.env.ENABLE_TEST_FILE_LOG;
    delete process.env.LOG_FORMAT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
