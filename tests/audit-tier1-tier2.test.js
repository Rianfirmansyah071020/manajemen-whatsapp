'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const puppeteer = require('puppeteer');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'tier12-master-key';
process.env.AUTH_TOKEN_SECRET = 'tier12-jwt-secret';
process.env.DATA_ENCRYPTION_KEY = 'tier12-primary-aes-key-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';
process.env.COOKIE_SECURE = 'false';

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const AuthService = require('../src/services/AuthService');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const WebhookService = require('../src/services/WebhookService');
const BackupService = require('../src/services/BackupService');
const FlowEngineService = require('../src/services/FlowEngineService');
const cryptoStore = require('../src/utils/cryptoStore');
const { pingRedis } = require('../src/config/redis');
const { sanitizeProxyUrl } = require('../src/services/drivers/WaTransportAdapter');
const { resolveExecutablePath } = require('../src/services/drivers/WwebjsDriver');
const { rotateEncryptionKey } = require('../scripts/rotate-encryption-key');
const { loginLimiter } = require('../src/controllers/authController');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('Tier 1 Unit: SSRF undefined DNS protection, IP-literal pinning, proxy metadata block & migrator foreign_keys', async () => {
  // 1. DNS lookup returning empty or missing address must fail cleanly instead of throwing Invalid IP address: undefined
  const undefLookupRes = await WebhookService.validateResolvedUrl('https://hook.example.org/cb', {
    lookupFn: async () => [{ family: 4 }],
  });
  assert.equal(undefLookupRes.ok, false);
  assert.ok(String(undefLookupRes.reason || '').includes('IP'));

  // 2. Literal IP URL returns resolvedRecord & records for pinned HTTP requests
  const ipLiteralRes = await WebhookService.validateResolvedUrl('http://93.184.216.34/webhook', {
    blockPrivate: true,
  });
  assert.equal(ipLiteralRes.ok, true);
  assert.equal(ipLiteralRes.resolvedRecord?.address, '93.184.216.34');
  assert.equal(ipLiteralRes.resolvedRecord?.family, 4);

  // 3. Proxy URL rejects link-local cloud metadata endpoints while allowing regular LAN proxy
  assert.equal(sanitizeProxyUrl('http://169.254.169.254:80').ok, false);
  assert.equal(sanitizeProxyUrl('http://metadata.google.internal:8080').ok, false);
  assert.equal(sanitizeProxyUrl('http://10.10.1.5:3128').ok, true);

  // 4. pingRedis returns false cleanly when REDIS_ENABLED=false / unavailable
  assert.equal(await pingRedis(), false);

  // 5. Migrations keep PRAGMA foreign_keys = ON active after running rebuild migrations
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-migrator-fk-'));
  try {
    db.initDb(path.join(tmpDir, 'mig.db'));
    const fkEnabled = db.getDb().pragma('foreign_keys', { simple: true });
    assert.equal(Number(fkEnabled), 1);
  } finally {
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 1 + Tier 2 Integration: Handoff toggle, STOP opt-out, Cloud seen, History SLA, Counters, RBAC, 2FA & Keyring', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tier12-int-'));
  const dbPath = path.join(tmpDir, 'tier12.db');
  const backupDir = path.join(tmpDir, 'backups');
  process.env.AUTO_BACKUP_DIR = backupDir;
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origSyncHist = SessionManager.syncSessionHistory.bind(SessionManager);
  const origSyncGroups = SessionManager.getSessionGroups.bind(SessionManager);
  const origCloudMarkRead = SessionManager.cloudApiDriver.markMessageRead.bind(SessionManager.cloudApiDriver);
  const origValidateUrl = WebhookService.validateResolvedUrl.bind(WebhookService);

  const cloudMarkCalls = [];
  const socketEvents = [];
  const { app, server, io } = createApp({ dbPath });
  const origEmit = SessionManager._emit.bind(SessionManager);
  SessionManager._emit = (ev, payload) => {
    socketEvents.push({ ev, payload });
    return origEmit(ev, payload);
  };

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Login admin
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));
    const adminHeaders = { Cookie: adminCookie, 'Content-Type': 'application/json' };

    // Create test session (wwebjs) + cloud session
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ session_id: 's-t1', account_name: 'Unit Layanan T1', autoStart: false }),
    });
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-t1-cloud',
        account_name: 'Cloud Resmi',
        driver_type: 'cloud_api',
        driver_config: {
          cloudAccessToken: 'secret-token-cloud',
          cloudPhoneNumberId: '123456789',
          cloudAppSecret: 'secret-app-cloud',
        },
        autoStart: false,
      }),
    });

    // 1. Human Handoff toggle OFF clears pause instead of re-enabling 60m, and FlowEngine stores string timestamp
    const hOn = await fetch(`${baseUrl}/api/messages/conversations/628111000111/handoff?session_id=s-t1`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ active: true, minutes: 45 }),
    });
    assert.equal(hOn.status, 200);
    const hOnJson = await hOn.json();
    assert.equal(typeof hOnJson.data.human_handled_until, 'string');
    assert.equal(db.isConversationHumanHandled('s-t1', '628111000111'), true);

    const hOff = await fetch(`${baseUrl}/api/messages/conversations/628111000111/handoff?session_id=s-t1`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ active: false }),
    });
    assert.equal(hOff.status, 200);
    const hOffJson = await hOff.json();
    assert.equal(hOffJson.data.human_handled_until, null);
    assert.equal(db.isConversationHumanHandled('s-t1', '628111000111'), false);

    db.createChatbotFlow({
      session_id: 's-t1',
      name: 'Flow Handoff Test',
      trigger_type: 'keyword',
      trigger_keyword: 'petugas',
      steps: [{ id: 's1', type: 'handoff', handoffMinutes: 30, prompt: 'Diteruskan' }],
      is_active: true,
    });
    const flowExec = await FlowEngineService.processInboundMessage({
      sessionId: 's-t1',
      fromJid: '628111000222@c.us',
      resolvedPhone: '628111000222',
      body: 'petugas',
    });
    assert.equal(flowExec.handled, true);
    assert.equal(typeof flowExec.handoff.humanHandledUntil, 'string');
    assert.equal(db.isConversationHumanHandled('s-t1', '628111000222'), true);

    // 2. STOP opt-out executes even when human handoff is active
    const stopDuringHandoff = await SessionManager._handleInboundAutomation(
      's-t1',
      '628111000222@c.us',
      'STOP',
      { resolvedPhone: '628111000222', hasText: true }
    );
    assert.equal(stopDuringHandoff?.optedOut, true);
    assert.equal(db.getSessionContactByPhone('s-t1', '628111000222')?.is_opted_out, true);

    // 3. Cloud API markPeerSeen fetches inbound wa_message_id from ephemeral RAM cache (not SQLite) and marks read
    SessionManager._recordEphemeralInboundMessage('s-t1-cloud', '628123000999', {
      waMessageId: 'wamid.cloud.in.77',
      content: 'Halo RSUD',
    });
    SessionManager.cloudApiDriver.markMessageRead = async (_sess, waId) => {
      cloudMarkCalls.push(waId);
      return true;
    };
    const seenRes = await SessionManager.markPeerSeen('s-t1-cloud', '628123000999');
    assert.equal(seenRes, true);
    assert.deepEqual(cloudMarkCalls, ['wamid.cloud.in.77']);

    // 4. Privacy enforcement: inbound & history_sync/phone_sync are never persisted to message_logs or conversations
    assert.equal(
      db.createMessageLog({
        session_id: 's-t1',
        direction: 'inbound',
        target_number: '628555111222',
        content: 'Pesan Terbaru Pasien',
        status: 'received',
        wa_message_id: 'wa-recent-1',
      }),
      null
    );
    const bulkSyncInserted = db.createMessageLogsBulk([
      {
        session_id: 's-t1',
        direction: 'outbound',
        target_number: '628555111222',
        content: 'Arsip Balasan 2 Minggu Lalu',
        status: 'sent',
        wa_message_id: 'wa-hist-old-1',
        triggered_by: 'history_sync',
        created_at: '2026-01-01 08:00:00',
        updated_at: '2026-01-01 08:00:00',
      },
      {
        session_id: 's-t1',
        direction: 'outbound',
        target_number: '628555111222',
        content: 'Pesan dari HP',
        status: 'sent',
        wa_message_id: 'wa-phone-1',
        triggered_by: 'phone_sync',
      },
    ]);
    assert.equal(bulkSyncInserted.length, 0);
    const convRow = db
      .getDb()
      .prepare('SELECT * FROM conversations WHERE session_id = ? AND peer_key = ?')
      .get('s-t1', '628555111222');
    assert.equal(convRow, undefined);

    // 5. Recurring Campaign counter scopes to active/latest batch_id
    const camp = db.createScheduledCampaign({
      session_id: 's-t1',
      title: 'Kontrol Berkala',
      message_body: 'Halo',
      recurrence: 'daily',
      scheduled_at: '2026-12-10 08:00:00',
      target_mode: 'csv',
      static_targets: [{ to: '628111000333' }],
      total_targets: 1,
    });
    const logB1 = db.createMessageLog({
      session_id: 's-t1',
      direction: 'outbound',
      target_number: '628111000333',
      content: 'Batch 1',
      status: 'queued',
    });
    const logB2 = db.createMessageLog({
      session_id: 's-t1',
      direction: 'outbound',
      target_number: '628111000333',
      content: 'Batch 2',
      status: 'queued',
    });
    db.recordScheduledCampaignRunsBulk([
      { campaign_id: camp.id, batch_id: 'batch-1', target_number: '628111000333', log_id: logB1.id, status: 'queued' },
      { campaign_id: camp.id, batch_id: 'batch-2', target_number: '628111000333', log_id: logB2.id, status: 'queued' },
    ]);
    db.updateScheduledCampaign(camp.id, { active_batch_id: 'batch-2', dispatched_count: 1 });
    db.updateMessageLogStatus(logB1.id, { status: 'delivered' });
    db.updateMessageLogStatus(logB2.id, { status: 'delivered' });
    const campAfter = db.getScheduledCampaignById(camp.id);
    assert.equal(campAfter.delivered_count, 1, 'delivered_count must only count active batch_2');

    // 6. forwardMessage redacts driver_config from socket event; startSession preserves owner my_permission & api_key
    SessionManager.clients.set('s-t1-cloud', {
      getChatById: async () => ({}),
    });
    SessionManager._setState('s-t1-cloud', { status: 'connected' });
    SessionManager.forwardMessage('s-t1-cloud', 'x', '62811').catch(() => {});
    // Also verify direct emit helper path
    SessionManager.clients.set('s-t1', {
      getMessageById: async () => ({
        type: 'chat',
        body: 'Test forward',
        forward: async () => ({ id: { _serialized: 'fwd.1' } }),
      }),
      getContactById: async () => null,
      getChatById: async () => ({ sendStateTyping: async () => {} }),
      isRegisteredUser: async () => true,
      getNumberId: async (d) => ({ _serialized: `${d}@c.us` }),
    });
    SessionManager._setState('s-t1', { status: 'connected' });
    // Put dummy driver_config on s-t1 DB record temporarily and run forwardMessage
    db.updateSessionMeta('s-t1', {
      driver_type: 'wwebjs',
      driver_config: { proxyUrl: 'http://user:pass123@proxy.internal:8080' },
    });
    const beforeFwdLen = socketEvents.length;
    await SessionManager.forwardMessage('s-t1', 'wa-recent-1', '628555111222');
    const fwdEvt = socketEvents.slice(beforeFwdLen).find((e) => e.ev === 'session:updated');
    assert.ok(fwdEvt);
    assert.equal(fwdEvt.payload.driver_config, undefined);

    // 7. RBAC enforcement: viewer cannot /qr, /start, /sync-history, /groups/sync; owner retains api_key on /start
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'viewer_t1',
        full_name: 'Viewer T1',
        password: 'ViewerPass123!',
        role: 'user',
        can_create_sessions: false,
        session_assignments: [{ session_id: 's-t1', permission: 'viewer' }],
      }),
    });
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'owner_t1',
        full_name: 'Owner T1',
        password: 'OwnerPass123!',
        role: 'user',
        session_assignments: [{ session_id: 's-t1', permission: 'owner' }],
      }),
    });
    const viewerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'viewer_t1', password: 'ViewerPass123!' }),
    });
    const viewerCookie = extractCookie(viewerLogin.headers.get('set-cookie'));

    const ownerLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerPass123!' }),
    });
    const ownerCookie = extractCookie(ownerLogin.headers.get('set-cookie'));

    SessionManager._setState('s-t1', { status: 'qr_ready', qrDataUrl: 'data:image/png;base64,AAAA' });
    assert.equal((await fetch(`${baseUrl}/api/sessions/s-t1/qr`, { headers: { Cookie: viewerCookie } })).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/s-t1/start`, { method: 'POST', headers: { Cookie: viewerCookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/s-t1/sync-history`, { method: 'POST', headers: { Cookie: viewerCookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/s-t1/sync-history`, { method: 'POST', headers: { Cookie: ownerCookie } })).status,
      410
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/s-t1/groups/sync`, { method: 'POST', headers: { Cookie: viewerCookie } })).status,
      403
    );
    const viewerListJson = await (
      await fetch(`${baseUrl}/api/sessions?includeQr=true`, { headers: { Cookie: viewerCookie } })
    ).json();
    assert.equal(viewerListJson.data[0].qrDataUrl, null);
    assert.equal(viewerListJson.data[0].hasQr, false);

    // Viewer cannot execute flows/test (http_lookup) or probe-media-url
    assert.equal(
      (
        await fetch(`${baseUrl}/api/flows/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
          body: JSON.stringify({ steps: [], inputs: ['hi'] }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/probe-media-url`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: viewerCookie },
          body: JSON.stringify({ url: 'https://example.com/a.jpg' }),
        })
      ).status,
      403
    );

    // Owner starting session preserves my_permission and visible api_key
    SessionManager.startSession = async (sid) => db.updateSessionStatus(sid, 'connected');
    const ownerStartRes = await fetch(`${baseUrl}/api/sessions/s-t1/start`, {
      method: 'POST',
      headers: { Cookie: ownerCookie },
    });
    assert.equal(ownerStartRes.status, 200);
    const ownerStartJson = await ownerStartRes.json();
    assert.equal(ownerStartJson.data.my_permission, 'owner');
    assert.ok(ownerStartJson.data.api_key, 'Session owner must see session api_key after /start');

    // Non-admin/scoped API key with only sessions:read/sessions:write blocked from sessions/:id/access and flows/test
    const scopedKeyRes = await fetch(`${baseUrl}/api/auth/api-keys`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'ReadOnly Key',
        scopes: ['sessions:read', 'sessions:write'],
      }),
    });
    assert.equal(scopedKeyRes.status, 201);
    const scopedKeyRaw = (await scopedKeyRes.json()).data.key;
    assert.ok(scopedKeyRaw);
    assert.equal(
      (await fetch(`${baseUrl}/api/sessions/s-t1/access`, { headers: { 'X-API-Key': scopedKeyRaw } })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/flows/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': scopedKeyRaw },
          body: JSON.stringify({ session_id: 's-t1', steps: [], inputs: ['hi'] }),
        })
      ).status,
      403
    );

    // Cross-scheme CSRF rejected even with COOKIE_SECURE=false
    const crossScheme = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: `https://127.0.0.1:${server.address().port}`,
      },
      body: JSON.stringify({ session_id: 's-t1', to: '628111000333', message: 'cross scheme' }),
    });
    assert.equal(crossScheme.status, 403);

    // 8. 2FA: setup preview preserves recovery codes, login rejects same-window TOTP replay, enable revokes OTHER sessions
    const ownerLogin2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerPass123!' }),
    });
    const ownerOtherCookie = extractCookie(ownerLogin2.headers.get('set-cookie'));

    const setup2faJson = await (
      await fetch(`${baseUrl}/api/auth/2fa/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      })
    ).json();
    const curStep = Math.floor(Date.now() / 1000 / 30);
    const otp1 = cryptoStore.generateTotpCode(setup2faJson.data.secret, curStep);
    const enable2faJson = await (
      await fetch(`${baseUrl}/api/auth/2fa/enable`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({ setupToken: setup2faJson.data.setupToken, code: otp1 }),
      })
    ).json();
    assert.equal(enable2faJson.data.user.totp_enabled, true);

    // Other device session revoked while current ownerCookie stays valid
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: ownerOtherCookie } })).status,
      401
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: ownerCookie } })).status,
      200
    );

    // Setup preview with recovery code does NOT burn that recovery code!
    const recoverySample = enable2faJson.data.recoveryCodes[0];
    const reSetupRes = await fetch(`${baseUrl}/api/auth/2fa/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
      body: JSON.stringify({ currentTotpCode: recoverySample }),
    });
    assert.equal(reSetupRes.status, 200);

    // Same TOTP code succeeds once at login, then second replay within same window is blocked
    const l1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerPass123!', totpCode: otp1 }),
    });
    assert.equal(l1.status, 200);

    const l2Replay = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerPass123!', totpCode: otp1 }),
    });
    assert.equal(l2Replay.status, 401);

    // Recovery code preserved from setup preview still works for login!
    const l3Rec = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner_t1', password: 'OwnerPass123!', recoveryCode: recoverySample }),
    });
    assert.equal(l3Rec.status, 200);

    // 9. PREVIOUS_DATA_ENCRYPTION_KEY keyring + WABK1 backup rotation + restoreFromBackup scheduler pause & sanitize
    const bakRunRes = await fetch(`${baseUrl}/api/system/backups/run`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ encrypt: true }),
    });
    assert.equal(bakRunRes.status, 201);
    const bakItem = (await bakRunRes.json()).data;

    // Test BackupService.restoreFromBackup pauses scheduler and restarts it
    SchedulerService.start(60000);
    assert.ok(SchedulerService.timer);
    const restoreOk = await BackupService.restoreFromBackup({ backupId: bakItem.id, actor: 'test' });
    assert.ok(restoreOk.restoredFrom);
    assert.ok(SchedulerService.timer, 'SchedulerService must resume cleanly if it was running before restore');
    SchedulerService.stop();

    // Test KEYRING + WABK1 rotation script
    const origKey = process.env.DATA_ENCRYPTION_KEY;
    const origPrev = process.env.PREVIOUS_DATA_ENCRYPTION_KEY;
    const legacyCipher = cryptoStore.encryptSecretWithKey('legacy-secret-value', 'old-secret-k1');
    const legacyBak = cryptoStore.encryptBinaryBuffer(Buffer.from('hello-backup-v1'), 'old-secret-k1');
    process.env.DATA_ENCRYPTION_KEY = 'new-secret-k2';
    process.env.PREVIOUS_DATA_ENCRYPTION_KEY = 'old-secret-k1';
    assert.equal(cryptoStore.decryptSecret(legacyCipher), 'legacy-secret-value');
    assert.equal(cryptoStore.decryptBinaryBuffer(legacyBak).toString('utf8'), 'hello-backup-v1');
    process.env.DATA_ENCRYPTION_KEY = origKey;
    if (origPrev === undefined) delete process.env.PREVIOUS_DATA_ENCRYPTION_KEY;
    else process.env.PREVIOUS_DATA_ENCRYPTION_KEY = origPrev;

    // 10. DATA_ENCRYPTION_KEY change-this guard in production
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEnc = process.env.DATA_ENCRYPTION_KEY;
    try {
      process.env.NODE_ENV = 'production';
      process.env.DATA_ENCRYPTION_KEY = 'change-this-data-encryption-key-placeholder';
      assert.throws(() => AuthService.warnMissingAuthSecrets(), { code: 'ERR_INSECURE_PRODUCTION_SECRET' });
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      process.env.DATA_ENCRYPTION_KEY = prevEnc;
    }

    // 11. syncExternalRuntimeEvent populates API QR state
    SessionManager.syncExternalRuntimeEvent('session:qr', {
      session_id: 's-ext-worker',
      qrDataUrl: 'data:image/png;base64,WORKERQR',
      attempt: 3,
      expiresAt: '2026-12-10T00:00:00.000Z',
    });
    assert.equal(SessionManager.getState('s-ext-worker').status, 'qr_ready');
    assert.equal(SessionManager.getState('s-ext-worker').qrDataUrl, 'data:image/png;base64,WORKERQR');

    // Close DB before running offline key rotation on dbPath + encrypted backups
    await QueueService.shutdown();
    db.closeDb();
    const rotReport = await rotateEncryptionKey({
      dbPath,
      backupsDir: backupDir,
      oldSecret: 'tier12-primary-aes-key-secret',
      newSecret: 'tier12-rotated-aes-key-secret',
      dryRun: false,
    });
    assert.ok(rotReport.sessionsUpdated >= 2);
    assert.ok(rotReport.backupsUpdated >= 1);
    const encFileBuf = fs.readFileSync(bakItem.file_path);
    const decryptedWithNew = cryptoStore.decryptBinaryBuffer(encFileBuf, 'tier12-rotated-aes-key-secret');
    assert.ok(decryptedWithNew.length > 0);
  } finally {
    SchedulerService.stop();
    SessionManager.startSession = origStart;
    SessionManager.syncSessionHistory = origSyncHist;
    SessionManager.getSessionGroups = origSyncGroups;
    SessionManager.cloudApiDriver.markMessageRead = origCloudMarkRead;
    WebhookService.validateResolvedUrl = origValidateUrl;
    SessionManager._emit = origEmit;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown().catch(() => {});
    await new Promise((resolve) => io.close(() => server.close(resolve)));
    db.closeDb();
    delete process.env.AUTO_BACKUP_DIR;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 1 + Tier 2 Browser E2E: CSP connect-src self WebSocket, kirim single subtab routing, template reset, webhook URL sync & campaign validation', async (t) => {
  const exe = resolveExecutablePath();
  if (!exe) {
    t.skip('Chrome/Edge executable not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-tier12-browser-'));
  const dbPath = path.join(tmpDir, 'browser.db');
  loginLimiter.attempts.clear();

  const { server, io } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  let browser = null;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    const s1Res = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ui-1',
        account_name: 'UI Satu',
        webhook_url: 'http://93.184.216.34/wh-one',
        autoStart: false,
      }),
    });
    assert.equal(s1Res.status, 201);
    const s2Res = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ui-2',
        account_name: 'UI Dua',
        webhook_url: 'http://93.184.216.34/wh-two',
        autoStart: false,
      }),
    });
    assert.equal(s2Res.status, 201);
    const tplCreateRes = await fetch(`${baseUrl}/api/templates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ui-1',
        title: 'Template Test Reset',
        body: 'Halo pasien {{nama}}',
        is_shared: true,
      }),
    });
    assert.equal(tplCreateRes.status, 201);
    SessionManager.clients.set('s-ui-1', { destroy: async () => {} });
    SessionManager._setState('s-ui-1', { status: 'connected' });
    db.updateSessionStatus('s-ui-1', 'connected');
    QueueService.setSender(async (sid, payload) => ({
      waMessageId: `ui_${sid}_${payload.logId}`,
      to: `${payload.to}@c.us`,
    }));

    browser = await puppeteer.launch({
      executablePath: exe,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const consoleErrors = [];
    const pageErrors = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle2' });
    await page.type('#loginUsername', 'admin');
    await page.type('#loginPassword', 'admin12345');
    await Promise.all([
      page.click('#btnLoginSubmit'),
      page.waitForFunction(() => window.location.pathname === '/dashboard', { timeout: 8000 }),
    ]);

    // 1. Verify WebSocket connected cleanly under connect-src 'self'
    await page.waitForFunction(
      () => document.getElementById('socketStatusBadge')?.textContent?.includes('Socket Aktif'),
      { timeout: 6000 }
    );

    // 2. Verify #mainHeader z-30 and #arActiveDaysWrap min-h-[36px] contract
    const layoutMetrics = await page.evaluate(() => {
      const header = document.getElementById('mainHeader');
      const dayLabels = Array.from(document.querySelectorAll('#arActiveDaysWrap label'));
      return {
        headerHasZ30: header?.className?.includes('z-30') || false,
        allDaysMinH36: dayLabels.length === 7 && dayLabels.every((el) => el.className.includes('min-h-[36px]')),
      };
    });
    assert.equal(layoutMetrics.headerHasZ30, true);
    assert.equal(layoutMetrics.allDaysMinH36, true);

    // 3. Switch Kirim -> Bulk tab, then click Otomasi -> "Gunakan Template" -> verify Single tab reactivates & submit resets #singleTemplateSelect!
    await page.click('#desktopNavList [data-nav-view="kirim"]');
    await page.waitForSelector('#tabSendBulk');
    await page.click('#tabSendBulk');
    const bulkVisible = await page.evaluate(() => !document.getElementById('bulkSendForm').classList.contains('hidden'));
    assert.equal(bulkVisible, true);

    await page.click('#desktopNavList [data-nav-view="otomasi"]');
    await page.waitForSelector('[data-view-panel="otomasi"]:not(.hidden)', { timeout: 5000 });
    await page.waitForSelector('button[data-tpl-use]', { timeout: 6000 });
    await page.click('button[data-tpl-use]');
    await page.waitForFunction(
      () => !document.getElementById('sendPanelSingle')?.classList.contains('hidden'),
      { timeout: 5000 }
    );
    const singleBodyVal = await page.$eval('#singleMessageBody', (el) => el.value);
    assert.ok(singleBodyVal.includes('Halo pasien'));
    assert.ok(await page.$eval('#singleTemplateSelect', (el) => Boolean(el.value)));

    // Submit single message -> verify #singleTemplateSelect resets cleanly to ''
    await page.select('#singleSessionSelect', 's-ui-1');
    await page.type('#singleTargetInput', '628111000999');
    await page.click('#btnSingleSendSubmit');
    await page.waitForFunction(
      () => document.getElementById('singleTemplateSelect')?.value === '',
      { timeout: 5000 }
    );

    // 4. Verify Integration webhook URL input updates cleanly when changing session even if non-empty
    await page.click('#desktopNavList [data-nav-view="integrasi"]');
    await page.waitForSelector('#integrationSessionSelect');
    await page.select('#integrationSessionSelect', 's-ui-1');
    await page.evaluate(() => {
      document.getElementById('integrationSessionSelect').dispatchEvent(new Event('change', { bubbles: true }));
    });
    const wh1 = await page.$eval('#integWebhookUrlInput', (el) => el.value);
    assert.equal(wh1, 'http://93.184.216.34/wh-one');

    await page.select('#integrationSessionSelect', 's-ui-2');
    await page.evaluate(() => {
      document.getElementById('integrationSessionSelect').dispatchEvent(new Event('change', { bubbles: true }));
    });
    const wh2 = await page.$eval('#integWebhookUrlInput', (el) => el.value);
    assert.equal(wh2, 'http://93.184.216.34/wh-two');

    // 5. Verify #campaignForm client-side guard blocks empty submit without throwing network 400
    await page.click('#desktopNavList [data-nav-view="kirim"]');
    await page.click('#tabSendSchedule');
    let postCampaignFired = false;
    page.on('request', (req) => {
      if (req.url().includes('/api/campaigns') && req.method() === 'POST') postCampaignFired = true;
    });
    await page.$eval('#campTitleInput', (el) => (el.value = ''));
    await page.$eval('#campDateInput', (el) => (el.value = ''));
    await page.click('#btnCreateCampaignSubmit');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(postCampaignFired, false);

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    const cspErrors = consoleErrors.filter((msg) => /Content Security Policy|Refused to connect/i.test(msg));
    assert.deepEqual(cspErrors, [], `Unexpected CSP errors: ${cspErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    SchedulerService.stop();
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown().catch(() => {});
    await new Promise((resolve) => io.close(() => server.close(resolve)));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
