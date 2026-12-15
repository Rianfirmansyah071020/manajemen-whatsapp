'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'grouped-hist-master-key';
process.env.AUTH_TOKEN_SECRET = 'grouped-hist-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');

test('Grouped message history per phone number, drill-down thread, filters & RBAC isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-grouped-hist-'));
  const dbPath = path.join(tmpDir, 'grouped.db');

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = {
    'X-API-Key': process.env.MASTER_API_KEY,
    'Content-Type': 'application/json',
  };

  try {
    db.createSession({ session_id: 's-a', account_name: 'Loket Pendaftaran', api_key: 'session-key-sa' });
    db.createSession({ session_id: 's-b', account_name: 'Farmasi', api_key: 'session-key-sb' });

    // Create viewer user scoped ONLY to s-a
    const userRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        username: 'viewer_sa',
        full_name: 'Petugas Loket A',
        password: 'Password123',
        role: 'user',
        is_active: true,
        session_assignments: [{ session_id: 's-a', permission: 'viewer' }],
      }),
    });
    assert.equal(userRes.status, 201);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'viewer_sa', password: 'Password123' }),
    });
    assert.equal(loginRes.status, 200);
    const viewerCookie = loginRes.headers.get('set-cookie').split(';')[0];
    const scopedApiKey = 'session-key-sa';

    // Seed saved contact and group metadata
    db.upsertSessionContact({
      session_id: 's-a',
      phone_number: '628111222333',
      name: 'Budi RSUD',
    });
    db.upsertSessionGroups('s-a', [
      {
        group_jid: '120363000111@g.us',
        name: 'Grup Koordinasi IGD',
        participant_count: 12,
      },
    ]);

    // Seed mixed messages for 628111222333 across normalized formats in s-a
    const m1 = db.createMessageLog({
      session_id: 's-a',
      direction: 'outbound',
      target_number: '08111222333',
      message_type: 'text',
      content: 'Selamat pagi Pak Budi, jadwal kontrol besok',
      status: 'sent',
      wa_message_id: 'wa-msg-1',
    });
    const m2 = db.createMessageLog({
      session_id: 's-a',
      direction: 'outbound',
      source_channel: 'api',
      triggered_by: 'apikey:s-a',
      target_number: '628111222333@c.us',
      message_type: 'text',
      content: 'Pengingat antrean poli besok via API',
      status: 'delivered',
      wa_message_id: 'wa-msg-2',
      quoted_message_id: 'wa-msg-1',
    });
    const m3 = db.createMessageLog({
      session_id: 's-a',
      direction: 'outbound',
      target_number: '628111222333',
      message_type: 'text',
      content: 'Lampiran resep gagal terkirim',
      status: 'failed',
      error_message: 'Timeout mengirim ke WhatsApp',
    });

    // Seed second contact on s-a
    db.createMessageLog({
      session_id: 's-a',
      direction: 'outbound',
      target_number: '628999888777',
      message_type: 'text',
      content: 'Pesan untuk nomor lain',
      status: 'delivered',
    });

    // Seed same number 628111222333 on s-b to verify session_peer vs cross-session peer merge
    db.createMessageLog({
      session_id: 's-b',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111222333',
      message_type: 'text',
      content: 'Obat sudah bisa diambil di farmasi',
      status: 'sent',
      wa_message_id: 'wa-msg-sb-1',
    });

    // Seed group outbound message on s-a with triggered_by campaign
    db.createMessageLog({
      session_id: 's-a',
      direction: 'outbound',
      source_channel: 'automation',
      triggered_by: 'campaign:1',
      target_number: '120363000111@g.us',
      sender_jid: '628555000111@c.us',
      message_type: 'text',
      content: 'Pengumuman shift malam IGD',
      status: 'sent',
      wa_message_id: 'wa-grp-1',
    });

    // Private inbound & phone_sync logs must be rejected cleanly by DB helper
    assert.equal(
      db.createMessageLog({
        session_id: 's-a',
        direction: 'inbound',
        target_number: '628111222333',
        content: 'Chat pribadi pasien',
        status: 'received',
      }),
      null
    );
    assert.equal(
      db.createMessageLog({
        session_id: 's-a',
        direction: 'outbound',
        target_number: '628111222333',
        content: 'Pesan dari HP',
        status: 'sent',
        triggered_by: 'phone_sync',
      }),
      null
    );

    // 1. Default session_peer grouping
    const spRes = await fetch(`${baseUrl}/api/messages/logs/grouped`, { headers: adminHeaders });
    assert.equal(spRes.status, 200);
    const spJson = await spRes.json();
    assert.equal(spJson.success, true);
    assert.equal(spJson.meta.groupScope, 'session_peer');
    assert.equal(spJson.data.length, 4, '4 groups: Budi@s-a, Other@s-a, Budi@s-b, IGD@s-a');

    const budiSa = spJson.data.find((g) => g.peer_key === '628111222333' && g.session_id === 's-a');
    assert.ok(budiSa, 'Normalized 08111222333 and 628111222333@c.us into one group');
    assert.equal(budiSa.display_name, 'Budi RSUD');
    assert.equal(budiSa.total_count, 3);
    assert.equal(budiSa.inbound_count, 0);
    assert.equal(budiSa.outbound_count, 3);
    assert.equal(budiSa.failed_count, 1);
    assert.equal(budiSa.last_log_id, m3.id);
    assert.equal(budiSa.last_status, 'failed');

    const igdGroup = spJson.data.find((g) => g.peer_key === '120363000111@g.us');
    assert.ok(igdGroup);
    assert.equal(igdGroup.is_group, true);
    assert.equal(igdGroup.display_name, 'Grup Koordinasi IGD');
    assert.equal(igdGroup.last_sender_jid, '628555000111@c.us');

    // 2. Cross-session peer merge
    const peerRes = await fetch(`${baseUrl}/api/messages/logs/grouped?groupScope=peer`, { headers: adminHeaders });
    assert.equal(peerRes.status, 200);
    const peerJson = await peerRes.json();
    assert.equal(peerJson.meta.groupScope, 'peer');
    assert.equal(peerJson.data.length, 3, 'Merges s-a + s-b for 628111222333 into 1 group');
    const mergedBudi = peerJson.data.find((g) => g.peer_key === '628111222333');
    assert.equal(mergedBudi.total_count, 4);
    assert.equal(mergedBudi.inbound_count, 0);
    assert.equal(mergedBudi.outbound_count, 4);
    assert.equal(mergedBudi.session_count, 2);
    assert.deepEqual([...mergedBudi.sessions].sort(), ['s-a', 's-b']);

    // 3. Contact name, direction & status audit filters on grouped list
    const qNameJson = await (
      await fetch(`${baseUrl}/api/messages/logs/grouped?q=RSUD`, { headers: adminHeaders })
    ).json();
    assert.equal(qNameJson.data.length, 1, 'Matches contact name "Budi RSUD" in s-a even when not in message text');
    assert.equal(qNameJson.data[0].session_id, 's-a');
    assert.equal(qNameJson.data[0].peer_key, '628111222333');

    const qNameThreadJson = await (
      await fetch(
        `${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&session_id=s-a&q=RSUD&applyFilters=true`,
        { headers: adminHeaders }
      )
    ).json();
    assert.equal(qNameThreadJson.data.length, 3, 'Opening peer searched by contact name still shows all its messages');

    const inboundJson = await (
      await fetch(`${baseUrl}/api/messages/logs/grouped?direction=inbound`, { headers: adminHeaders })
    ).json();
    assert.equal(inboundJson.data.length, 0, 'Inbound direction filter never returns private incoming logs');

    const apiJson = await (
      await fetch(`${baseUrl}/api/messages/logs/grouped?source=api`, { headers: adminHeaders })
    ).json();
    assert.equal(apiJson.data.length, 1);
    assert.equal(apiJson.data[0].peer_key, '628111222333');

    const failedJson = await (
      await fetch(`${baseUrl}/api/messages/logs/grouped?status=failed`, { headers: adminHeaders })
    ).json();
    assert.equal(failedJson.data.length, 1);
    assert.equal(failedJson.data[0].peer_key, '628111222333');
    assert.equal(failedJson.data[0].total_count, 1);
    assert.equal(failedJson.data[0].failed_count, 1);

    // Flat logs endpoint remains backwards compatible
    const flatJson = await (
      await fetch(`${baseUrl}/api/messages/logs?limit=25`, { headers: adminHeaders })
    ).json();
    assert.equal(flatJson.pagination.total, 6);

    // 4. Drill-down peer thread validation & cursor pagination + filter toggling
    const badMissingPeer = await fetch(`${baseUrl}/api/messages/logs/peer-thread`, { headers: adminHeaders });
    assert.equal(badMissingPeer.status, 400);

    const badMissingSession = await fetch(
      `${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&groupScope=session_peer`,
      { headers: adminHeaders }
    );
    assert.equal(badMissingSession.status, 400);

    const threadPage1 = await (
      await fetch(
        `${baseUrl}/api/messages/logs/peer-thread?peer=08111222333&session_id=s-a&groupScope=session_peer&limit=2`,
        { headers: adminHeaders }
      )
    ).json();
    assert.equal(threadPage1.success, true);
    assert.equal(threadPage1.data.length, 2);
    assert.equal(threadPage1.pagination.hasMore, true);
    assert.equal(threadPage1.data[0].id, m2.id, 'Newest 2 returned in chronological order: m2 then m3');
    assert.equal(threadPage1.data[1].id, m3.id);
    assert.equal(threadPage1.data[0].quoted_preview, 'Selamat pagi Pak Budi, jadwal kontrol besok');
    assert.equal(threadPage1.summary.totalCount, 3);
    assert.equal(threadPage1.peerInfo.display_name, 'Budi RSUD');

    const threadPage2 = await (
      await fetch(
        `${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&session_id=s-a&groupScope=session_peer&limit=2&beforeId=${threadPage1.pagination.oldestId}`,
        { headers: adminHeaders }
      )
    ).json();
    assert.equal(threadPage2.data.length, 1);
    assert.equal(threadPage2.pagination.hasMore, false);
    assert.equal(threadPage2.data[0].id, m1.id);

    const filteredThread = await (
      await fetch(
        `${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&session_id=s-a&status=failed&applyFilters=true`,
        { headers: adminHeaders }
      )
    ).json();
    assert.equal(filteredThread.data.length, 1);
    assert.equal(filteredThread.summary.totalCount, 3);
    assert.equal(filteredThread.summary.matchedCount, 1);
    assert.equal(filteredThread.summary.hasActiveFilter, true);

    const unfilteredThread = await (
      await fetch(
        `${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&session_id=s-a&status=failed&applyFilters=false`,
        { headers: adminHeaders }
      )
    ).json();
    assert.equal(unfilteredThread.data.length, 3);
    assert.equal(unfilteredThread.summary.hasActiveFilter, false);

    // 5. RBAC & API key isolation across session boundaries
    const viewerGrouped = await (
      await fetch(`${baseUrl}/api/messages/logs/grouped?groupScope=peer`, {
        headers: { Cookie: viewerCookie },
      })
    ).json();
    const viewerBudi = viewerGrouped.data.find((g) => g.peer_key === '628111222333');
    assert.ok(viewerBudi);
    assert.equal(viewerBudi.total_count, 3, 'Viewer never counts s-b messages even when groupScope=peer');
    assert.deepEqual(viewerBudi.sessions, ['s-a']);

    const viewerThread = await (
      await fetch(`${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&groupScope=peer`, {
        headers: { Cookie: viewerCookie },
      })
    ).json();
    assert.equal(viewerThread.data.length, 3);
    assert.ok(viewerThread.data.every((r) => r.session_id === 's-a'));

    const scopedKeyDenyOtherSession = await fetch(
      `${baseUrl}/api/messages/logs/peer-thread?peer=628111222333&session_id=s-b`,
      { headers: { 'X-API-Key': scopedApiKey } }
    );
    assert.equal(scopedKeyDenyOtherSession.status, 403);

    // 6. UI markup presence check
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const id of [
      'btnHistoryModeGrouped',
      'btnHistoryModeFlat',
      'histGroupScopeSelect',
      'historyGroupedWorkspace',
      'historyPeerListPane',
      'historyThreadPane',
      'historyThreadHeader',
      'historyThreadContainer',
      'btnHistoryThreadBack',
      'btnHistoryScrollBottom',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `public/index.html contains #${id}`);
    }

    // 7. OpenAPI parity & defensive 404 client-side fallback contract
    const openapiRes = await fetch(`${baseUrl}/api/docs/openapi.json`);
    assert.equal(openapiRes.status, 200);
    assert.ok(
      String(openapiRes.headers.get('permissions-policy') || '').includes('geolocation=(self)'),
      'Permissions-Policy reflects latest server middleware'
    );
    const openapiJson = await openapiRes.json();
    assert.ok(openapiJson.paths?.['/api/messages/logs/grouped'], 'OpenAPI exposes /api/messages/logs/grouped');
    assert.ok(openapiJson.paths?.['/api/messages/logs/peer-thread'], 'OpenAPI exposes /api/messages/logs/peer-thread');

    const historyJs = fs.readFileSync(
      path.join(__dirname, '..', 'public', 'js', 'modules', 'history.js'),
      'utf8'
    );
    assert.ok(historyJs.includes('function buildClientSideGroupedFallback('));
    assert.ok(historyJs.includes('err?.status === 404'));
  } finally {
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
