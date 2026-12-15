const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'hardening-master-key';
process.env.AUTH_TOKEN_SECRET = 'hardening-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const { SlidingRateLimiter } = require('../src/services/AuthService');
const { loginLimiter } = require('../src/controllers/authController');
const WebhookService = require('../src/services/WebhookService');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('SlidingRateLimiter enforces sliding window quota and calculates retryAfterSeconds', () => {
  const limiter = new SlidingRateLimiter(2, 5000);
  const a = limiter.checkAndHit('client-1');
  const b = limiter.checkAndHit('client-1');
  const c = limiter.checkAndHit('client-1');
  const other = limiter.checkAndHit('client-2');

  assert.equal(a.allowed, true);
  assert.equal(b.allowed, true);
  assert.equal(c.allowed, false);
  assert.ok(c.retryAfterSeconds >= 1);
  assert.equal(other.allowed, true);
});

test('WebhookService SSRF guard blocks cloud metadata & unspecified addresses', () => {
  assert.equal(WebhookService.isValidHttpUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(WebhookService.isValidHttpUrl('http://metadata.google.internal/computeMetadata/v1/'), false);
  assert.equal(WebhookService.isValidHttpUrl('http://0.0.0.0:3000/hook'), false);
  assert.equal(WebhookService.isValidHttpUrl('https://[::ffff:169.254.169.254]/hook'), false);
  assert.equal(WebhookService.isValidHttpUrl('ftp://example.com/file'), false);
  assert.equal(WebhookService.isValidHttpUrl('https://simrs.example.org/webhook'), true);
});

test('Hardening & Operational endpoints: token_version, offline assets, daily quota, ; CSV, bulk actions, campaign PUT, auto-reply, inbox & DB backup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-hardening-test-'));
  const dbPath = path.join(tmpDir, 'hardening.db');
  loginLimiter.attempts.clear();

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);
  const originalGetGroups = SessionManager.getSessionGroups.bind(SessionManager);
  const sentPayloads = [];

  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111000222' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  SessionManager.getSessionGroups = async () => [
    { id: '1203630001@g.us', name: 'Grup IGD Ops', participantCount: 15 },
    { id: '1203630002@g.us', name: 'Grup Poli Bedah', participantCount: 22 },
    { id: '1203630003@g.us', name: 'Grup Farmasi', participantCount: 9 },
  ];
  QueueService.setSender(async (sid, payload) => {
    sentPayloads.push({ sid, ...payload });
    return { waMessageId: `hw_${sid}_${payload.logId}`, to: `${payload.to}@c.us` };
  });

  const { app, server } = createApp({ dbPath });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Offline assets & security headers check
    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(indexRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    const html = await indexRes.text();
    assert.equal(html.includes('cdn.tailwindcss.com'), false);
    assert.equal(html.includes('unpkg.com/lucide'), false);
    assert.ok(html.includes('/vendor/tailwind.min.css'));
    assert.ok(html.includes('/vendor/lucide.min.js'));
    assert.ok(html.includes('/vendor/sweetalert2.min.css'));
    assert.ok(html.includes('/vendor/sweetalert2.min.js'));

    const cssRes = await fetch(`${baseUrl}/vendor/tailwind.min.css`);
    const lucideRes = await fetch(`${baseUrl}/vendor/lucide.min.js`);
    const swalCssRes = await fetch(`${baseUrl}/vendor/sweetalert2.min.css`);
    const swalJsRes = await fetch(`${baseUrl}/vendor/sweetalert2.min.js`);
    assert.equal(cssRes.status, 200);
    assert.equal(lucideRes.status, 200);
    assert.equal(swalCssRes.status, 200);
    assert.equal(swalJsRes.status, 200);
    assert.ok((await cssRes.text()).length > 1000);
    assert.ok((await lucideRes.text()).length > 1000);
    assert.ok((await swalCssRes.text()).length > 1000);
    assert.ok((await swalJsRes.text()).length > 1000);

    // 2. Admin login + create operator user + verify token_version revocation on deactivation & admin password reset
    const loginAdminRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginAdminRes.status, 200);
    const adminCookie = extractCookie(loginAdminRes.headers.get('set-cookie'));

    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ queue_min_delay_ms: 10, queue_max_delay_ms: 20 }),
    });

    const createUserRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_hardening',
        full_name: 'Operator Hardening',
        password: 'OpPassword1!',
        role: 'user',
        can_create_sessions: false,
      }),
    });
    assert.equal(createUserRes.status, 201);
    const opId = (await createUserRes.json()).data.id;

    const loginOpRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_hardening', password: 'OpPassword1!' }),
    });
    assert.equal(loginOpRes.status, 200);
    const opCookie1 = extractCookie(loginOpRes.headers.get('set-cookie'));

    // Deactivate operator -> opCookie1 must be revoked immediately
    const deactivateRes = await fetch(`${baseUrl}/api/users/${opId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ is_active: false }),
    });
    assert.equal(deactivateRes.status, 200);

    const statusRevoked = await (
      await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: opCookie1 } })
    ).json();
    assert.equal(statusRevoked.authenticated, false);

    // Reactivate operator & reset password -> new login issues opCookie2, then admin reset revokes opCookie2
    await fetch(`${baseUrl}/api/users/${opId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ is_active: true }),
    });
    const loginOp2Res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_hardening', password: 'OpPassword1!' }),
    });
    const opCookie2 = extractCookie(loginOp2Res.headers.get('set-cookie'));
    await fetch(`${baseUrl}/api/users/${opId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'OpPassword2!' }),
    });
    const statusAfterReset = await (
      await fetch(`${baseUrl}/api/auth/status`, { headers: { Cookie: opCookie2 } })
    ).json();
    assert.equal(statusAfterReset.authenticated, false);

    // 3. Create session with daily_limit=2 & test SSRF rejection
    const ssrfCreateRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-bad',
        account_name: 'Bad SSRF',
        webhook_url: 'http://169.254.169.254/latest/meta-data',
        autoStart: false,
      }),
    });
    assert.equal(ssrfCreateRes.status, 400);

    const createSessRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        account_name: 'Poli Ops',
        category: 'rsud',
        daily_limit: 2,
        autoStart: true,
      }),
    });
    assert.equal(createSessRes.status, 201);

    // Reject SSRF mediaUrl on /api/messages/send
    const ssrfMediaRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        to: '628120000111',
        mediaUrl: 'http://169.254.169.254/secret.png',
        caption: 'test',
      }),
    });
    assert.equal(ssrfMediaRes.status, 400);

    // Daily limit enforcement: 1st & 2nd pass (202), 3rd returns 429
    const s1 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-ops', to: '6281277001122', message: 'Kuota 1' }),
    });
    const s2 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-ops', to: '6281277001122', message: 'Kuota 2' }),
    });
    assert.equal(s1.status, 202);
    assert.equal(s2.status, 202);

    const s3 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-ops', to: '6281277001122', message: 'Kuota 3 Overflow' }),
    });
    assert.equal(s3.status, 429);

    // Wait briefly so queue drains messages 1 and 2 cleanly
    await new Promise((r) => setTimeout(r, 150));

    // Raise daily_limit via PATCH /api/sessions/s-ops to 50 for remaining operational tests
    const patchLimRes = await fetch(`${baseUrl}/api/sessions/s-ops`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ daily_limit: 50 }),
    });
    assert.equal(patchLimRes.status, 200);
    assert.equal((await patchLimRes.json()).data.daily_limit, 50);

    // 4. Semicolon (;) CSV import, CSV export, and bulk-action (add_tag / opt_out / opt_in / remove_tag)
    const createTagRes = await fetch(`${baseUrl}/api/sessions/s-ops/tags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ name: 'Poli Bedah' }),
    });
    const bedahTagId = (await createTagRes.json()).data.id;

    const csvImportRes = await fetch(`${baseUrl}/api/sessions/s-ops/contacts/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        csvText: 'nomor;nama;poli\n081277001122;Pasien Satu;Poli Bedah\n081277001133;Pasien Dua;Poli Mata',
      }),
    });
    assert.equal(csvImportRes.status, 201);
    const importJson = await csvImportRes.json();
    assert.equal(importJson.data.importedCount, 2);

    const exportContactsRes = await fetch(`${baseUrl}/api/sessions/s-ops/contacts/export`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(exportContactsRes.status, 200);
    const exportedCsv = await exportContactsRes.text();
    assert.ok(exportedCsv.includes('Pasien Satu'));
    assert.ok(exportedCsv.includes('Poli Bedah'));

    const contactsListJson = await (
      await fetch(`${baseUrl}/api/sessions/s-ops/contacts?limit=10`, { headers: { Cookie: adminCookie } })
    ).json();
    const cIds = contactsListJson.data.map((c) => c.id);
    assert.equal(cIds.length, 2);

    // Bulk add_tag & opt_out on first contact
    const bulkTagRes = await fetch(`${baseUrl}/api/sessions/s-ops/contacts/bulk-action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contactIds: cIds, action: 'add_tag', tagId: bedahTagId }),
    });
    assert.equal(bulkTagRes.status, 200);

    const bulkOptOutRes = await fetch(`${baseUrl}/api/sessions/s-ops/contacts/bulk-action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contactIds: [cIds[0]], action: 'opt_out' }),
    });
    assert.equal(bulkOptOutRes.status, 200);

    const sendBulkTagRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-ops', tag_id: bedahTagId, message: 'Halo {{nama}}' }),
    });
    assert.equal(sendBulkTagRes.status, 202);
    const sendBulkJson = await sendBulkTagRes.json();
    assert.equal(sendBulkJson.data.queuedCount, 1);

    const optedOutCheck = await (
      await fetch(`${baseUrl}/api/sessions/s-ops/contacts?optedOut=true`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(optedOutCheck.data.length, 1);

    const sendBulkCsvOptRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        recipients: ['081277001122', '081277001133'],
        message: 'Tes skip opt-out',
      }),
    });
    assert.equal(sendBulkCsvOptRes.status, 202);
    const sendBulkCsvJson = await sendBulkCsvOptRes.json();
    assert.equal(sendBulkCsvJson.data.queuedCount, 1);
    assert.equal(sendBulkCsvJson.data.skippedOptOut, 1);

    await fetch(`${baseUrl}/api/sessions/s-ops/contacts/bulk-action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ contactIds: [cIds[0]], action: 'opt_in' }),
    });

    // Combined contact_ids + WhatsApp group JIDs in single send-bulk without CSV
    const combinedBulkRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        contact_ids: cIds,
        recipients: [{ to: '1203639999@g.us', variables: { nama: 'Grup Koordinasi RS' } }],
        message: 'Informasi untuk {{nama|Semua}}',
      }),
    });
    assert.equal(combinedBulkRes.status, 202);
    const combinedBulkJson = await combinedBulkRes.json();
    assert.equal(combinedBulkJson.data.queuedCount, 3);

    // 5. Campaign Create & PUT Edit (/api/campaigns/:id) including mixed contacts + groups target_mode
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const mixedCampRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        title: 'Campaign Kontak + Grup',
        scheduled_at: futureIso,
        recurrence: 'once',
        target_mode: 'contacts',
        static_targets: [cIds[0], { to: '1203639999@g.us', nama: 'Grup Koordinasi RS' }],
        message_body: 'Pesan ke {{nama}}',
      }),
    });
    assert.equal(mixedCampRes.status, 201);
    const mixedCampData = (await mixedCampRes.json()).data;
    assert.equal(mixedCampData.total_targets, 2);
    const resolvedMixed = SchedulerService._resolveCampaignTargets(mixedCampData);
    assert.equal(resolvedMixed.length, 2);
    assert.ok(resolvedMixed.some((t) => t.phone_number === '1203639999@g.us'));

    const createCampRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        title: 'Awal Campaign',
        scheduled_at: futureIso,
        recurrence: 'once',
        target_mode: 'tag',
        tag_id: bedahTagId,
        message_body: 'Draft awal',
      }),
    });
    assert.equal(createCampRes.status, 201);
    const campId = (await createCampRes.json()).data.id;

    const editCampRes = await fetch(`${baseUrl}/api/campaigns/${campId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        title: 'Revisi Campaign Harian',
        recurrence: 'daily',
        message_body: 'Pesan kontrol diperbarui {{nama}}',
      }),
    });
    assert.equal(editCampRes.status, 200);
    const editedCampJson = await editCampRes.json();
    assert.equal(editedCampJson.data.title, 'Revisi Campaign Harian');
    assert.equal(editedCampJson.data.recurrence, 'daily');

    // 6. Enhanced Auto-Reply (cooldown throttling + active hours window)
    const arCreateRes = await fetch(`${baseUrl}/api/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 's-ops',
        match_type: 'contains',
        keyword: 'antrean',
        reply_text: 'Antrean poli dibuka pukul 07:30 WIB {{nama|Bapak/Ibu}}.',
        cooldown_seconds: 120,
      }),
    });
    assert.equal(arCreateRes.status, 201);

    const ar1 = await SessionManager._handleAutoReply('s-ops', '6281277001122@c.us', 'info antrean');
    const ar2SamePeer = await SessionManager._handleAutoReply('s-ops', '6281277001122@c.us', 'info antrean lagi');
    const ar3OtherPeer = await SessionManager._handleAutoReply('s-ops', '6281299990000@c.us', 'cek antrean');
    assert.ok(ar1 && ar1.ruleId);
    assert.equal(ar2SamePeer, null, 'Expected cooldown to suppress immediate repeat auto-reply');
    assert.ok(ar3OtherPeer && ar3OtherPeer.ruleId);

    await new Promise((r) => setTimeout(r, 120));

    // 7. Live Inbox Thread (/api/messages/conversations & /:peer) normalizing 08... vs 628... (outbound app/API only)
    assert.equal(
      db.createMessageLog({
        session_id: 's-ops',
        direction: 'inbound',
        target_number: '6281277001122',
        message_type: 'text',
        content: 'Pesan pribadi masuk',
        status: 'received',
      }),
      null
    );
    db.createMessageLog({
      session_id: 's-ops',
      direction: 'outbound',
      source_channel: 'api',
      target_number: '6281277001122',
      message_type: 'text',
      content: 'Pengingat konfirmasi jadwal poli',
      status: 'sent',
    });

    const convRes = await fetch(`${baseUrl}/api/messages/conversations?session_id=s-ops`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(convRes.status, 200);
    const convJson = await convRes.json();
    const pasienConv = convJson.data.find((c) => c.peer === '6281277001122');
    assert.ok(pasienConv, 'Normalized conversation thread for 6281277001122 must appear');
    assert.equal(pasienConv.name, 'Pasien Satu');
    assert.ok(pasienConv.messageCount >= 3);

    const threadRes = await fetch(`${baseUrl}/api/messages/conversations/081277001122?session_id=s-ops`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(threadRes.status, 200);
    const threadJson = await threadRes.json();
    assert.ok(threadJson.data.some((m) => m.direction === 'outbound' && m.content.includes('konfirmasi jadwal')));
    assert.ok(threadJson.data.some((m) => m.direction === 'outbound' && m.content.includes('Kuota 1')));

    // 8. System DB Backup & Enhanced Metrics
    const backupRes = await fetch(`${baseUrl}/api/system/backup`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(backupRes.status, 200);
    const backupBuf = Buffer.from(await backupRes.arrayBuffer());
    assert.equal(backupBuf.subarray(0, 15).toString('utf8'), 'SQLite format 3');

    const metricsRes = await fetch(`${baseUrl}/api/system/metrics`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(metricsRes.status, 200);
    const metricsJson = await metricsRes.json();
    assert.ok(Array.isArray(metricsJson.data.dailyChart));
    assert.equal(typeof metricsJson.data.activeBrowsers, 'number');
    assert.ok(metricsJson.data.database && metricsJson.data.database.sizeMB > 0);

    // 9. Synced WA Groups persistence + Single, Selected Bulk & Delete-All endpoints
    const syncGroupsRes = await fetch(`${baseUrl}/api/sessions/s-ops/groups/sync`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(syncGroupsRes.status, 200);
    const syncGroupsJson = await syncGroupsRes.json();
    assert.equal(syncGroupsJson.data.syncedCount, 3);

    const listGroups1 = await (
      await fetch(`${baseUrl}/api/sessions/s-ops/groups`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(listGroups1.data.length, 3);

    // Single delete by URL-encoded JID
    const delOneGroup = await fetch(`${baseUrl}/api/sessions/s-ops/groups/${encodeURIComponent('1203630001@g.us')}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    assert.equal(delOneGroup.status, 200);

    const listGroups2 = await (
      await fetch(`${baseUrl}/api/sessions/s-ops/groups`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(listGroups2.data.length, 2);
    assert.equal(listGroups2.data.some((g) => g.id === '1203630001@g.us'), false);

    // Bulk delete selected groupJids
    const bulkDelGroups = await fetch(`${baseUrl}/api/sessions/s-ops/groups/bulk-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ groupJids: ['1203630002@g.us'] }),
    });
    assert.equal(bulkDelGroups.status, 200);
    assert.equal((await bulkDelGroups.json()).data.deletedCount, 1);

    // Delete all remaining synced groups
    const delAllGroups = await fetch(`${baseUrl}/api/sessions/s-ops/groups`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ all: true }),
    });
    assert.equal(delAllGroups.status, 200);
    assert.equal((await delAllGroups.json()).data.deletedCount, 1);

    const listGroupsEmpty = await (
      await fetch(`${baseUrl}/api/sessions/s-ops/groups`, { headers: { Cookie: adminCookie } })
    ).json();
    assert.equal(listGroupsEmpty.data.length, 0);

    // Re-sync restores synced groups cleanly
    const reSyncGroups = await fetch(`${baseUrl}/api/sessions/s-ops/groups/sync`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal((await reSyncGroups.json()).data.syncedCount, 3);
  } finally {
    SchedulerService.stop();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    SessionManager.getSessionGroups = originalGetGroups;
    QueueService.setSender(null);
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
