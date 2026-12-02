const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'cc-master-key';
process.env.AUTH_TOKEN_SECRET = 'cc-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'AdminPassCc123!';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const MessageComposer = require('../src/services/MessageComposerService');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

test('MessageComposerService supports flexible variables, fallbacks, nested Spintax & multi-variant rotation', () => {
  const morningDate = new Date('2026-11-30T02:00:00Z'); // 09:00 WIB (pagi)
  assert.equal(MessageComposer.getGreetingTimeWord(morningDate), 'pagi');

  const tpl = '{Halo|Selamat {{sapaan_waktu}} {Bapak|Ibu}} {{nama|Sahabat}}, poli: {{poli|Umum}}. {"keep":"json"}';
  const msg0 = MessageComposer.composeMessage({
    body: tpl,
    variants: ['Alternatif {{nama|Pelanggan}} di {{poli}}'],
    variables: { poli: 'Anak' },
    recipientIndex: 0,
    now: morningDate,
    randomFn: () => 0.99,
  });
  assert.ok(msg0.includes('Selamat pagi Ibu Sahabat'));
  assert.ok(msg0.includes('poli: Anak'));
  assert.ok(msg0.includes('{"keep":"json"}'));

  const msg1 = MessageComposer.composeMessage({
    body: tpl,
    variants: ['Alternatif {{nama|Pelanggan}} di {{poli}}'],
    variables: { nama: 'Budi', poli: 'Gigi' },
    recipientIndex: 1,
    now: morningDate,
  });
  assert.equal(msg1, 'Alternatif Budi di Gigi');

  assert.equal(
    MessageComposer.computeNextRecurrence('2026-11-30 08:00:00', 'daily'),
    '2026-12-01 08:00:00'
  );
  assert.equal(MessageComposer.isWithinQuietHours('21:00', '07:00', new Date('2026-11-30T15:30:00Z')), true); // 22:30 WIB
  assert.equal(MessageComposer.isWithinQuietHours('21:00', '07:00', new Date('2026-11-30T03:00:00Z')), false); // 10:00 WIB
});

test('Per-session contacts isolation, WhatsApp sync, auto opt-out, typing indicator & recurring scheduled campaigns', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-cc-test-'));
  const dbPath = path.join(tmpDir, 'cc.db');
  loginLimiter.attempts.clear();

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);
  const originalSync = SessionManager.syncSessionContacts.bind(SessionManager);
  const originalClient = SessionManager.clients.get('s-alpha');

  const dispatchedPayloads = [];
  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, { status: 'connected', qrDataUrl: null });
    return db.updateSessionStatus(sid, 'connected', { phone_number: '628111000999' });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  QueueService.setSender(async (sid, payload) => {
    dispatchedPayloads.push({ sid, ...payload });
    return { waMessageId: `cc_${sid}_${payload.logId}`, to: `${payload.to}@c.us` };
  });

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassCc123!' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        queue_min_delay_ms: 10,
        queue_max_delay_ms: 15,
        typing_simulation_enabled: true,
        quiet_hours_enabled: false,
        auto_optout_enabled: true,
      }),
    });

    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-alpha', account_name: 'Klinik Alpha', category: 'poli' }),
    });
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ session_id: 's-beta', account_name: 'Klinik Beta', category: 'igd' }),
    });

    // Operator strictly assigned ONLY to s-alpha
    await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'op_alpha',
        full_name: 'Petugas Alpha',
        password: 'OpPassword123!',
        role: 'user',
        session_assignments: [{ session_id: 's-alpha', permission: 'operator' }],
      }),
    });
    const opLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'op_alpha', password: 'OpPassword123!' }),
    });
    const opCookie = extractCookie(opLogin.headers.get('set-cookie'));

    // Operator manages contacts & CSV flexible headers on s-alpha, blocked from s-beta
    const deniedBeta = await fetch(`${baseUrl}/api/sessions/s-beta/contacts`, {
      headers: { Cookie: opCookie },
    });
    assert.equal(deniedBeta.status, 403);

    const csvImportRes = await fetch(`${baseUrl}/api/sessions/s-alpha/contacts/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({
        tagName: 'Pasien Poli Anak',
        csvText: 'nomor,nama,poli,dokter\n081234560001,Siti,Poli Anak,dr. Ani\n081234560002,Budi,Poli Anak,dr. Rian\n081234560003,Rina,Poli Umum,dr. Doni',
      }),
    });
    assert.equal(csvImportRes.status, 201);
    const tagId = (await csvImportRes.json()).data.tagId;

    // Also add 081234560003 to s-beta to confirm opt-out isolation per session!
    await fetch(`${baseUrl}/api/sessions/s-beta/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ phone_number: '081234560003', name: 'Rina Beta' }),
    });

    // Simulate inbound "STOP" to s-alpha from 081234560003 -> opts out ONLY on s-alpha
    await SessionManager._handleInboundAutomation('s-alpha', '6281234560003@c.us', 'STOP');
    const alphaContact3 = db.getSessionContactByPhone('s-alpha', '6281234560003');
    const betaContact3 = db.getSessionContactByPhone('s-beta', '6281234560003');
    assert.equal(alphaContact3.is_opted_out, true);
    assert.equal(betaContact3.is_opted_out, false);
    assert.equal(alphaContact3.custom_fields.poli, 'Poli Umum');
    assert.equal(alphaContact3.custom_fields.dokter, 'dr. Doni');

    // Sync contacts from mocked WhatsApp client on s-alpha
    SessionManager.clients.set('s-alpha', {
      getContacts: async () => [
        { isUser: true, isGroup: false, isMe: false, number: '628199988877', name: 'Kontak WA Sync' },
        { isUser: false, isGroup: true, isMe: false, number: '120363999', name: 'Abaikan Grup' },
      ],
    });
    const syncRes = await (
      await fetch(`${baseUrl}/api/sessions/s-alpha/contacts/sync`, {
        method: 'POST',
        headers: { Cookie: opCookie },
      })
    ).json();
    assert.equal(syncRes.success, true);
    assert.equal(syncRes.data.syncedCount, 1);
    assert.equal(db.getSessionContactByPhone('s-alpha', '628199988877').name, 'Kontak WA Sync');

    // Test Template Multi-Variant + Variasi Preview
    const tplRes = await (
      await fetch(`${baseUrl}/api/templates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: opCookie },
        body: JSON.stringify({
          title: 'Kontrol Poli Fleksibel',
          category: 'poli',
          body: '{Halo|Hai} {{nama|Sahabat}}, jadwal di {{poli}} bersama {{dokter}}.',
          variants: ['Selamat {{sapaan_waktu}} {{nama}}, antrean {{poli}} ({{dokter}}).'],
        }),
      })
    ).json();
    assert.equal(tplRes.success, true);
    assert.equal(tplRes.data.variants.length, 1);

    const previewRes = await (
      await fetch(`${baseUrl}/api/templates/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: opCookie },
        body: JSON.stringify({
          body: tplRes.data.body,
          variants: tplRes.data.variants,
          variables: { nama: 'Dewi', poli: 'Poli Mata', dokter: 'dr. Adi' },
          count: 3,
        }),
      })
    ).json();
    assert.equal(previewRes.data.previews.length, 3);
    assert.ok(previewRes.data.requiredVariables.includes('dokter'));

    // Broadcast via tag_id skips opted-out contact (081234560003) and rotates variants for 001 & 002!
    const bulkTagRes = await (
      await fetch(`${baseUrl}/api/messages/send-bulk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: opCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          tag_id: tagId,
          template_id: tplRes.data.id,
        }),
      })
    ).json();
    assert.equal(bulkTagRes.success, true);
    assert.equal(bulkTagRes.data.queuedCount, 2);

    await new Promise((r) => setTimeout(r, 120));
    const bulkTexts = dispatchedPayloads.map((p) => p.message);
    assert.ok(bulkTexts.some((t) => t.includes('Siti') && t.includes('dr. Ani')));
    assert.ok(bulkTexts.some((t) => t.includes('Budi') && t.includes('dr. Rian')));
    assert.ok(bulkTexts.every((t) => !t.includes('Rina')));

    // Scheduled Multi-Recipient Daily Campaign + Grace Window while temporarily disconnected
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const campRes = await (
      await fetch(`${baseUrl}/api/campaigns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: opCookie },
        body: JSON.stringify({
          session_id: 's-alpha',
          title: 'Pengingat Harian Poli Anak',
          scheduled_at: pastIso,
          recurrence: 'daily',
          target_mode: 'tag',
          tag_id: tagId,
          template_id: tplRes.data.id,
          message_body: tplRes.data.body,
          variants: tplRes.data.variants,
        }),
      })
    ).json();
    assert.equal(campRes.success, true);
    const campId = campRes.data.id;
    assert.equal(campRes.data.total_targets, 2);

    // Temporarily disconnected -> grace window holds status = pending without failing!
    SessionManager._setState('s-alpha', { status: 'disconnected' });
    await SchedulerService.processDueCampaigns();
    assert.equal(db.getScheduledCampaignById(campId).status, 'pending');
    assert.ok(db.getScheduledCampaignById(campId).first_due_at);

    // Reconnect and process -> dispatches to 2 active tag contacts and schedules next daily run
    SessionManager._setState('s-alpha', { status: 'connected' });
    const countBeforeCamp = dispatchedPayloads.length;
    const campExec = await SchedulerService.processDueCampaigns();
    assert.equal(campExec.campaignsProcessed, 1);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(dispatchedPayloads.length, countBeforeCamp + 2);

    const updatedCamp = db.getScheduledCampaignById(campId);
    assert.equal(updatedCamp.status, 'pending');
    assert.equal(updatedCamp.dispatched_count, 2);
    assert.notEqual(updatedCamp.next_run_at, campRes.data.next_run_at);

    const runsRes = await (
      await fetch(`${baseUrl}/api/campaigns/${campId}/runs`, { headers: { Cookie: opCookie } })
    ).json();
    assert.equal(runsRes.data.runs.length, 2);

    // Test human typing indicator integration inside direct SessionManager.sendMessage
    let typingTriggered = false;
    let clearedTyping = false;
    SessionManager.clients.set('s-beta', {
      getNumberId: async (d) => ({ _serialized: `${d}@c.us` }),
      getChatById: async () => ({
        sendStateTyping: async () => {
          typingTriggered = true;
        },
        clearState: async () => {
          clearedTyping = true;
        },
      }),
      sendMessage: async () => ({ id: { _serialized: 'fake_wa_typing_id' }, timestamp: 123456 }),
    });
    SessionManager._setState('s-beta', { status: 'connected' });
    const typedSend = await SessionManager.sendMessage('s-beta', {
      to: '62855111222',
      message: 'Halo pasien',
      simulateTyping: true,
      typingMs: 10,
    });
    assert.equal(typedSend.waMessageId, 'fake_wa_typing_id');
    assert.equal(typingTriggered, true);
    assert.equal(clearedTyping, true);

    // Test bulk delete & delete-all contacts with strict session isolation + audit log
    const badBulkDel = await fetch(`${baseUrl}/api/sessions/s-alpha/contacts/bulk-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: opCookie },
      body: JSON.stringify({ contactIds: [] }),
    });
    assert.equal(badBulkDel.status, 400);

    const alphaListBefore = db.listSessionContacts('s-alpha').rows;
    const betaContactRow = db.getSessionContactByPhone('s-beta', '6281234560003');
    const c1 = alphaListBefore.find((c) => c.phone_number === '6281234560001');
    const c2 = alphaListBefore.find((c) => c.phone_number === '6281234560002');
    assert.ok(c1 && c2 && betaContactRow);

    // Include s-beta's contact ID in s-alpha bulk delete to verify isolation!
    const bulkDelJson = await (
      await fetch(`${baseUrl}/api/sessions/s-alpha/contacts/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: opCookie },
        body: JSON.stringify({ contactIds: [c1.id, c2.id, betaContactRow.id] }),
      })
    ).json();
    assert.equal(bulkDelJson.success, true);
    assert.equal(bulkDelJson.data.deletedCount, 2);
    assert.ok(db.getSessionContactById(betaContactRow.id));

    // Delete ALL remaining contacts on s-alpha via DELETE /api/sessions/:sid/contacts?all=true
    const delAllJson = await (
      await fetch(`${baseUrl}/api/sessions/s-alpha/contacts?all=true`, {
        method: 'DELETE',
        headers: { Cookie: opCookie },
      })
    ).json();
    assert.equal(delAllJson.success, true);
    assert.equal(delAllJson.data.deletedCount, 2);
    assert.equal(db.listSessionContacts('s-alpha').total, 0);
    // s-beta contact MUST remain untouched!
    assert.equal(db.listSessionContacts('s-beta').total, 1);

    const auditAfterDel = db.listAuditLogs({ limit: 20 });
    assert.ok(auditAfterDel.some((a) => a.action === 'contacts.bulk_delete'));
    assert.ok(auditAfterDel.some((a) => a.action === 'contacts.delete_all'));
  } finally {
    SchedulerService.stop();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    SessionManager.syncSessionContacts = originalSync;
    if (originalClient) SessionManager.clients.set('s-alpha', originalClient);
    else SessionManager.clients.delete('s-alpha');
    SessionManager.clients.delete('s-beta');
    QueueService.setSender(null);
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
