const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'upg-p1-master-key';
process.env.AUTH_TOKEN_SECRET = 'upg-p1-auth-secret';
process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPasswordP1!123';

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const WebhookService = require('../src/services/WebhookService');
const SchedulerService = require('../src/services/SchedulerService');
const MessageComposer = require('../src/services/MessageComposerService');
const { loginLimiter } = require('../src/controllers/authController');

function extractCookie(hdr) {
  return hdr ? hdr.split(';')[0] : '';
}

test('Upgrade Phase 1 Infra: migrations, materialized conversations/SLA, @lid history sync, durable webhook retry & cron campaigns', async () => {
  // 1. Unit check for 5-field WIB Cron evaluator
  const cronValid = MessageComposer.validateCronExpression('0 8 * * 1-5');
  assert.equal(cronValid.ok, true);
  assert.equal(MessageComposer.validateCronExpression('invalid cron').ok, false);

  const mondayUtc = new Date('2026-01-05T00:00:00.000Z'); // 07:00 WIB Monday -> next should be 08:00 WIB = 01:00Z same day
  const nextCron = MessageComposer.computeNextCronRun('0 8 * * 1-5', { fromDate: mondayUtc });
  assert.equal(nextCron, '2026-01-05 01:00:00');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-upg-p1-'));
  const dbPath = path.join(tmpDir, 'p1.db');
  const mediaDir = path.join(tmpDir, 'media');
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  // Local mock webhook receiver validating X-Webhook-Signature + X-Webhook-Signature-V2 + X-Webhook-Timestamp + Delivery-Id
  const webhookDeliveries = [];
  const whServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      webhookDeliveries.push({
        url: req.url,
        sigV1: req.headers['x-webhook-signature'],
        sigV2: req.headers['x-webhook-signature-v2'],
        ts: req.headers['x-webhook-timestamp'],
        deliveryId: req.headers['x-webhook-delivery-id'],
        bodyStr,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  await new Promise((resolve) => whServer.listen(0, '127.0.0.1', resolve));
  const whBaseUrl = `http://127.0.0.1:${whServer.address().port}`;

  const origSender = QueueService.sender;
  const origStart = SessionManager.startSession.bind(SessionManager);
  QueueService.setSender(async (sid, payload) => ({
    waMessageId: `p1_wa_${payload.logId}`,
    to: `${payload.to}@c.us`,
  }));

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Verify schema_migrations recorded 001..006 cleanly and idx_campaigns_session_due exists
    const migrations = db.listSchemaMigrations();
    const versions = migrations.map((m) => m.version);
    for (const v of ['001', '002', '003', '004', '005', '006']) {
      assert.ok(versions.includes(v), `Missing migration ${v}`);
    }
    const campIdx = db.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_campaigns_session_due'").get();
    assert.ok(campIdx, 'idx_campaigns_session_due must exist after migrations');

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPasswordP1!123' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ queue_min_delay_ms: 5, queue_max_delay_ms: 10, quiet_hours_enabled: false }),
    });

    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p1-infra',
        account_name: 'Sesi Infra',
        webhook_url: `${whBaseUrl}/primary`,
        webhook_secret: 'p1_secret_xyz',
        autoStart: false,
      }),
    });

    // Stopped/inactive session initializes memory queue as paused (auto-pause inactive session fix)
    db.updateSessionStatus('s-p1-infra', 'stopped');
    const inactiveQ = QueueService.ensureSessionQueue('s-p1-infra');
    assert.equal(inactiveQ.paused, true);

    // Add second webhook endpoint for fan-out
    const ep2Res = await fetch(`${baseUrl}/api/sessions/s-p1-infra/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ url: `${whBaseUrl}/secondary`, secret: 'p1_sec_2' }),
    });
    assert.equal(ep2Res.status, 201);

    // Connect session & verify materialize conversations + SLA waitSeconds
    SessionManager._setState('s-p1-infra', { status: 'connected', qrDataUrl: null });
    db.updateSessionStatus('s-p1-infra', 'connected');
    await QueueService.resumeSessionQueue('s-p1-infra');

    const tenMinsAgo = new Date(Date.now() - 10 * 60_000).toISOString().slice(0, 19).replace('T', ' ');
    db.createMessageLog({
      session_id: 's-p1-infra',
      direction: 'inbound',
      target_number: '6281200011122',
      message_type: 'chat',
      content: 'Halo admin tanya antrean',
      status: 'received',
      wa_message_id: 'inb_sla_1',
    });
    // Backdate inbound timestamp to test unanswered_5m SLA filter
    db.getDb()
      .prepare(
        "UPDATE conversations SET first_unanswered_in_at = ?, last_at = ? WHERE session_id = 's-p1-infra' AND peer_key = '6281200011122'"
      )
      .run(tenMinsAgo, tenMinsAgo);

    const slaRes = await fetch(
      `${baseUrl}/api/messages/conversations?session_id=s-p1-infra&sla=unanswered_5m`,
      { headers: { Cookie: adminCookie } }
    );
    const slaRows = (await slaRes.json()).data;
    assert.equal(slaRows.length, 1);
    assert.ok(slaRows[0].waitSeconds >= 590);

    // Outbound reply clears first_unanswered_in_at
    db.createMessageLog({
      session_id: 's-p1-infra',
      direction: 'outbound',
      target_number: '6281200011122',
      message_type: 'text',
      content: 'Sudah kami balas',
      status: 'sent',
      wa_message_id: 'out_sla_1',
    });
    const afterReplySla = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=s-p1-infra&sla=unanswered_5m`, {
        headers: { Cookie: adminCookie },
      })
    ).json();
    assert.equal(afterReplySla.data.length, 0);

    // @lid resolution inside syncSessionHistory with optional downloadMedia
    const pngTinyB64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    SessionManager.clients.set('s-p1-infra', {
      getContactLidAndPhone: async (jids) =>
        jids.map((id) => ({ lid: id, pn: '628771234567@c.us' })),
      getChats: async () => [
        {
          id: { _serialized: '99887766@lid' },
          fetchMessages: async () => [
            {
              id: { _serialized: 'sync_lid_msg_1' },
              fromMe: false,
              type: 'image',
              body: 'Foto rujukan',
              hasMedia: true,
              timestamp: Math.floor(Date.now() / 1000),
              downloadMedia: async () => ({
                data: pngTinyB64,
                mimetype: 'image/png',
                filename: 'rujukan.png',
              }),
            },
          ],
        },
      ],
    });
    const syncHist = await SessionManager.syncSessionHistory('s-p1-infra', {
      chatLimit: 5,
      messagesPerChat: 5,
      downloadMedia: true,
    });
    assert.equal(syncHist.syncedMessages, 1);
    const syncedRow = db.getMessageLogByWaId('sync_lid_msg_1', 's-p1-infra');
    assert.equal(syncedRow.target_number, '628771234567');
    assert.ok(syncedRow.media_url && syncedRow.media_url.startsWith('local://inbound/'));

    // Multi-endpoint webhook fanout + anti-replay signatures + durable saturation retry + >16KB gzip compression
    const sessObj = db.getSessionById('s-p1-infra');
    const bigText = 'X'.repeat(20 * 1024);
    await WebhookService.dispatch(sessObj, 'message.received', { bigText });

    const primaryDeliv = webhookDeliveries.find((d) => d.url === '/primary');
    const secondaryDeliv = webhookDeliveries.find((d) => d.url === '/secondary');
    assert.ok(primaryDeliv && secondaryDeliv, 'both primary & secondary endpoints receive fan-out');
    assert.equal(
      primaryDeliv.sigV1,
      `sha256=${crypto.createHmac('sha256', 'p1_secret_xyz').update(primaryDeliv.bodyStr).digest('hex')}`
    );
    assert.equal(
      primaryDeliv.sigV2,
      `t=${primaryDeliv.ts},v1=${crypto.createHmac('sha256', 'p1_secret_xyz').update(`${primaryDeliv.ts}.${primaryDeliv.bodyStr}`).digest('hex')}`
    );
    assert.ok(primaryDeliv.deliveryId);

    // Simulate queue saturation -> persists as webhook_queue_buffered & compressed payload_gzip_b64 -> scheduler retry delivers cleanly!
    const prevCount = webhookDeliveries.length;
    WebhookService.inFlightCount = 999;
    await WebhookService.dispatch(sessObj, 'session.ready', { saturatedBig: bigText });
    WebhookService.inFlightCount = 0;
    const bufferedRows = db
      .getDb()
      .prepare("SELECT * FROM webhook_logs WHERE status_reason = 'webhook_queue_buffered' ORDER BY id DESC")
      .all();
    assert.ok(bufferedRows.length >= 1);
    assert.ok(bufferedRows[0].payload_gzip_b64, 'large >16KB buffered payload stored with gzip compression');

    // Make retry due immediately and process retries
    db.getDb()
      .prepare("UPDATE webhook_logs SET next_retry_at = datetime('now', '-5 seconds') WHERE status_reason = 'webhook_queue_buffered'")
      .run();
    const retryRes = await WebhookService.processDueWebhookRetries();
    assert.ok(retryRes.processed >= 1);
    assert.ok(webhookDeliveries.length > prevCount);

    // Cron campaign execution + CSV export + delivery/read status sync
    const campRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-p1-infra',
        title: 'Kampanye Cron Harian',
        scheduled_at: new Date(Date.now() - 30_000).toISOString(),
        recurrence: 'cron',
        cron_expression: '0 8 * * 1-5',
        target_mode: 'csv',
        message_body: 'Halo {{nama}}',
        static_targets: [{ to: '6281333444555', nama: 'Pasien Cron' }],
      }),
    });
    assert.equal(campRes.status, 201);
    const campId = (await campRes.json()).data.id;

    await SchedulerService.processDueCampaigns();
    await new Promise((r) => setTimeout(r, 120));

    const updatedCamp = db.getScheduledCampaignById(campId);
    assert.equal(updatedCamp.status, 'pending'); // keeps cron repeating
    assert.equal(updatedCamp.dispatched_count, 1);

    // Simulate WA ack delivered/read -> campaign live counter & run status update!
    const runsList = db.listScheduledCampaignRuns(campId);
    assert.equal(runsList.length, 1);
    db.updateMessageLogByWaId(`p1_wa_${runsList[0].log_id}`, 'read', 's-p1-infra');
    const syncedCamp = db.getScheduledCampaignById(campId);
    assert.equal(syncedCamp.delivered_count, 1);
    assert.equal(syncedCamp.read_count, 1);

    const csvExportRes = await fetch(`${baseUrl}/api/campaigns/${campId}/runs/export`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(csvExportRes.status, 200);
    const csvText = await csvExportRes.text();
    assert.ok(csvText.includes('6281333444555'));
    assert.ok(csvText.includes('read'));
  } finally {
    SchedulerService.stop();
    await QueueService.shutdown();
    SessionManager.startSession = origStart;
    QueueService.setSender(origSender);
    await new Promise((resolve) => whServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    delete process.env.MEDIA_STORAGE_PATH;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
