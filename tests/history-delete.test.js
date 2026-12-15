const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'histdel-master-key';
process.env.AUTH_TOKEN_SECRET = 'histdel-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';
process.env.COOKIE_SECURE = 'false';

const db = require('../src/config/db');
const { loginLimiter } = require('../src/controllers/authController');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const mediaStore = require('../src/utils/mediaStore');
const { resolveExecutablePath } = require('../src/services/drivers/WwebjsDriver');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0];
}

async function loginAs(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  return { Cookie: extractCookie(res.headers.get('set-cookie')), 'Content-Type': 'application/json' };
}

test('History Deletion (#view=riwayat&sub=main): single, bulk, peer & filtered delete with RBAC, queue safety, orphan media cleanup, quota ledger, and API log retention', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-histdel-'));
  const dbPath = path.join(tmpDir, 'histdel.db');
  const prevMediaPath = process.env.MEDIA_STORAGE_PATH;
  process.env.MEDIA_STORAGE_PATH = path.join(tmpDir, 'media');
  loginLimiter.attempts.clear();

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  const origSender = QueueService.sender;
  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (id) => db.deleteSessionById(id);
  QueueService.sender = async () => ({ waMessageId: `mock_wa_${Date.now()}` });

  let server;
  let io;

  try {
    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    const adminHeaders = await loginAs(baseUrl, 'admin', 'admin12345');

    // Create 2 sessions (s-del-1 managed by users, s-del-2 separate)
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-del-1',
        account_name: 'Sesi Hapus 1',
        api_key: 'sdel-key-1',
        daily_limit: 5,
        hourly_limit: 5,
      }),
    });
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-del-2',
        account_name: 'Sesi Hapus 2',
        api_key: 'sdel-key-2',
      }),
    });
    SessionManager._setState('s-del-1', { status: 'connected' });
    SessionManager._setState('s-del-2', { status: 'connected' });
    db.updateSessionStatus('s-del-1', 'connected');
    db.updateSessionStatus('s-del-2', 'connected');

    // Create viewer, agent, operator, owner users assigned ONLY to s-del-1
    const mkUser = async (username, perm) => {
      const uHttp = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ username, password: 'Password123!', full_name: username, role: 'user' }),
      });
      assert.equal(uHttp.status, 201);
      const uRes = await uHttp.json();
      const assignRes = await fetch(`${baseUrl}/api/users/${uRes.data.id}/sessions`, {
        method: 'PUT',
        headers: adminHeaders,
        body: JSON.stringify({ assignments: [{ session_id: 's-del-1', permission: perm }] }),
      });
      assert.equal(assignRes.status, 200);
      return loginAs(baseUrl, username, 'Password123!');
    };
    const viewerHeaders = await mkUser('del_viewer', 'viewer');
    const agentHeaders = await mkUser('del_agent', 'agent');
    const opHeaders = await mkUser('del_operator', 'operator');
    const ownerHeaders = await mkUser('del_owner', 'owner');

    // Store two local files: orphan media (only in log) + shared media (protected by auto-reply)
    const orphanStored = mediaStore.storeBase64Media({
      base64: Buffer.from('orphan-media-bytes').toString('base64'),
      mimetype: 'text/plain',
      filename: 'orphan.txt',
      subdir: 'outbound',
      skipMagicCheck: true,
    });
    const sharedStored = mediaStore.storeBase64Media({
      base64: Buffer.from('shared-media-bytes').toString('base64'),
      mimetype: 'text/plain',
      filename: 'shared.txt',
      subdir: 'outbound',
      skipMagicCheck: true,
    });
    db.createAutoReply({
      session_id: 's-del-1',
      keyword: 'brosur',
      reply_text: 'Terlampir',
      media_url: sharedStored.mediaRef,
    });

    // Seed logs across statuses, peers & sessions
    const logSingleDel = db.createMessageLog({
      session_id: 's-del-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111000111',
      message_type: 'media',
      content: 'Lampiran yatim akan terhapus',
      media_url: orphanStored.mediaRef,
      status: 'sent',
      wa_message_id: 'wa-del-orphan-1',
      triggered_by: 'user:1',
    });
    const logPeerBKeep = db.createMessageLog({
      session_id: 's-del-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111000111',
      content: 'Pesan kedua tetap ada agar conversations direcompute',
      status: 'delivered',
      wa_message_id: 'wa-keep-b2',
      triggered_by: 'user:1',
    });
    const logQueued = db.createMessageLog({
      session_id: 's-del-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111000222',
      content: 'Sedang antre tidak boleh dihapus',
      status: 'queued',
    });
    const logProcessing = db.createMessageLog({
      session_id: 's-del-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111000222',
      content: 'Sedang diproses tidak boleh dihapus',
      status: 'processing',
    });
    const logSharedMedia = db.createMessageLog({
      session_id: 's-del-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111000222',
      message_type: 'media',
      content: 'Shared media protected',
      media_url: sharedStored.mediaRef,
      status: 'failed',
    });
    const logOtherSession = db.createMessageLog({
      session_id: 's-del-2',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: '628111000333',
      content: 'Milik sesi 2',
      status: 'sent',
    });

    // 1. RBAC: viewer and agent must receive 403 on all delete endpoints
    for (const h of [viewerHeaders, agentHeaders]) {
      assert.equal((await fetch(`${baseUrl}/api/messages/logs/${logSingleDel.id}`, { method: 'DELETE', headers: h })).status, 403);
      assert.equal(
        (
          await fetch(`${baseUrl}/api/messages/logs/delete-bulk`, {
            method: 'POST',
            headers: h,
            body: JSON.stringify({ logIds: [logSingleDel.id] }),
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/api/messages/logs/delete-peer`, {
            method: 'POST',
            headers: h,
            body: JSON.stringify({ peer: '628111000111', session_id: 's-del-1' }),
          })
        ).status,
        403
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/api/messages/logs/delete-filtered`, {
            method: 'POST',
            headers: h,
            body: JSON.stringify({ session_id: 's-del-1' }),
          })
        ).status,
        403
      );
    }

    // Operator cannot delete from unassigned s-del-2
    assert.equal(
      (await fetch(`${baseUrl}/api/messages/logs/${logOtherSession.id}`, { method: 'DELETE', headers: opHeaders })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/messages/logs/delete-bulk`, {
          method: 'POST',
          headers: opHeaders,
          body: JSON.stringify({ logIds: [logOtherSession.id] }),
        })
      ).status,
      403
    );

    // 2. Single delete rejects queued/processing with 400
    assert.equal(
      (await fetch(`${baseUrl}/api/messages/logs/${logQueued.id}`, { method: 'DELETE', headers: opHeaders })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/messages/logs/${logProcessing.id}`, { method: 'DELETE', headers: opHeaders })).status,
      400
    );

    // 3. Single delete deletes row, cleans orphan file, preserves shared/remaining conversation
    const orphanDiskPath = mediaStore.resolveLocalMediaPath(orphanStored.mediaRef);
    const sharedDiskPath = mediaStore.resolveLocalMediaPath(sharedStored.mediaRef);
    assert.ok(fs.existsSync(orphanDiskPath));
    assert.ok(fs.existsSync(sharedDiskPath));

    const singleDelRes = await (
      await fetch(`${baseUrl}/api/messages/logs/${logSingleDel.id}`, {
        method: 'DELETE',
        headers: opHeaders,
      })
    ).json();
    assert.equal(singleDelRes.success, true);
    assert.equal(singleDelRes.data.deletedCount, 1);
    assert.equal(singleDelRes.data.deletedMediaCount, 1);
    assert.equal(db.getMessageLogById(logSingleDel.id), null);
    assert.equal(fs.existsSync(orphanDiskPath), false, 'Orphaned local media deleted from disk');

    // Recomputed conversation for 628111000111 now reflects remaining 1 message
    const convAfterSingle = db
      .getDb()
      .prepare("SELECT * FROM conversations WHERE session_id = 's-del-1' AND peer_key = '628111000111'")
      .get();
    assert.equal(convAfterSingle.message_count, 1);
    assert.equal(convAfterSingle.last_log_id, logPeerBKeep.id);
    assert.equal(convAfterSingle.last_message, logPeerBKeep.content);

    // 4. Bulk delete skips queued/processing & protects shared auto-reply media
    const bulkRes = await (
      await fetch(`${baseUrl}/api/messages/logs/delete-bulk`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ logIds: [logQueued.id, logProcessing.id, logSharedMedia.id] }),
      })
    ).json();
    assert.equal(bulkRes.success, true);
    assert.equal(bulkRes.data.deletedCount, 1);
    assert.equal(bulkRes.data.skippedQueuedCount, 2);
    assert.equal(bulkRes.data.deletedMediaCount, 0);
    assert.ok(fs.existsSync(sharedDiskPath), 'Media still referenced by auto-reply stays protected');
    assert.ok(db.getMessageLogById(logQueued.id));
    assert.ok(db.getMessageLogById(logProcessing.id));

    // 5. Delete by peer cleans conversations, inbox_read_state, inbox_meta, internal notes, poll_votes & FTS
    const peerDelTarget = '628111000444';
    const pollMsg = db.createMessageLog({
      session_id: 's-del-1',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: peerDelTarget,
      message_type: 'poll',
      content: 'KataUnikHapusPeerRSUD survey',
      status: 'sent',
      wa_message_id: 'wa-poll-del-1',
      poll_options: ['Ya', 'Tidak'],
    });
    db.upsertPollVote({
      session_id: 's-del-1',
      parent_wa_message_id: 'wa-poll-del-1',
      voter_jid: `${peerDelTarget}@c.us`,
      selected_options: ['Ya'],
    });
    db.upsertConversationMeta('s-del-1', peerDelTarget, { ticket_status: 'pending' });
    db.addInternalNote({
      session_id: 's-del-1',
      peerKey: peerDelTarget,
      authorUserId: 1,
      content: 'Catatan internal sementara',
    });
    // Also place same peer on s-del-2 so cross-session isolation by operator is proven
    db.createMessageLog({
      session_id: 's-del-2',
      direction: 'outbound',
      source_channel: 'dashboard',
      target_number: peerDelTarget,
      content: 'Pesan peer ini di s-del-2 tetap ada',
      status: 'sent',
    });

    const ftsBefore = db.queryMessageLogs({ q: 'KataUnikHapusPeerRSUD' }).total;
    assert.equal(ftsBefore, 1);

    const delPeerRes = await (
      await fetch(`${baseUrl}/api/messages/logs/delete-peer`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ peer: peerDelTarget, groupScope: 'peer' }),
      })
    ).json();
    assert.equal(delPeerRes.success, true);
    assert.equal(delPeerRes.data.deletedCount, 1);
    assert.equal(db.getMessageLogById(pollMsg.id), null);
    assert.equal(
      db.getDb().prepare("SELECT COUNT(*) AS cnt FROM conversations WHERE session_id = 's-del-1' AND peer_key = ?").get(peerDelTarget).cnt,
      0
    );
    assert.equal(
      db.getDb().prepare("SELECT COUNT(*) AS cnt FROM inbox_conversations_meta WHERE session_id = 's-del-1' AND peer_key = ?").get(peerDelTarget).cnt,
      0
    );
    assert.equal(
      db.getDb().prepare("SELECT COUNT(*) AS cnt FROM inbox_internal_notes WHERE session_id = 's-del-1' AND peer_key = ?").get(peerDelTarget).cnt,
      0
    );
    assert.equal(
      db.getDb().prepare("SELECT COUNT(*) AS cnt FROM poll_votes WHERE session_id = 's-del-1' AND parent_wa_message_id = 'wa-poll-del-1'").get().cnt,
      0
    );
    assert.equal(db.queryMessageLogs({ q: 'KataUnikHapusPeerRSUD' }).total, 0);
    // Peer messages in s-del-2 remain untouched because operator only had access to s-del-1
    assert.equal(
      db.queryMessageLogs({ session_id: 's-del-2', q: peerDelTarget }).total,
      1
    );

    // 6. Quota Ledger integrity + API Send Logs retention:
    // Set daily_limit=2 on s-del-1, send 2 API messages -> delete them -> Quota must remain exhausted (429)!
    await fetch(`${baseUrl}/api/sessions/s-del-1`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ daily_limit: 2, hourly_limit: 10 }),
    });
    // First remove remaining non-queued messages in s-del-1 via delete-filtered
    const delFilteredPre = await (
      await fetch(`${baseUrl}/api/messages/logs/delete-filtered`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ session_id: 's-del-1' }),
      })
    ).json();
    assert.equal(delFilteredPre.success, true);
    assert.equal(delFilteredPre.data.deletedCount, 1); // logPeerBKeep
    assert.equal(delFilteredPre.data.skippedQueuedCount, 2); // logQueued & logProcessing

    // Note: s-del-1 had 2 non-failed queued/processing logs (countTodayOutboundMessages counts queued/processing + ledger!)
    // Clear queued/processing from quota count cleanly or mark logSingleDel + logPeerBKeep already put 2 entries in ledger!
    // Check current usedToday on s-del-1:
    // logSingleDel (sent, deleted -> ledger=1) + logPeerBKeep (delivered, deleted -> ledger=2) + pollMsg (sent, deleted -> ledger=3) + logQueued + logProcessing = 5 >= daily_limit(2)!
    const quotaBlockRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sdel-key-1' },
      body: JSON.stringify({ to: '628111000555', message: 'Harus ditolak kuota', forceQueue: true }),
    });
    assert.equal(quotaBlockRes.status, 429, 'Deleting sent history must NOT reset daily anti-ban quota');

    // Pure ledger test on dedicated session with ZERO active/queued rows in message_logs
    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 's-del-quota',
        account_name: 'Quota Pure Ledger',
        api_key: 'sdel-quota-key',
        daily_limit: 2,
        hourly_limit: 2,
      }),
    });
    SessionManager._setState('s-del-quota', { status: 'connected' });
    db.updateSessionStatus('s-del-quota', 'connected');
    const qLog1 = db.createMessageLog({ session_id: 's-del-quota', direction: 'outbound', target_number: '628111000771', content: 'Q1', status: 'sent' });
    const qLog2 = db.createMessageLog({ session_id: 's-del-quota', direction: 'outbound', target_number: '628111000772', content: 'Q2', status: 'sent' });
    const qDel = await (
      await fetch(`${baseUrl}/api/messages/logs/delete-bulk`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ logIds: [qLog1.id, qLog2.id] }),
      })
    ).json();
    assert.equal(qDel.data.deletedCount, 2);
    assert.equal(db.getTotalMessageCount(['s-del-quota']), 0, 'Zero rows remain in message_logs for s-del-quota');
    assert.equal(db.countTodayOutboundMessages('s-del-quota'), 2);
    assert.equal(db.countThisHourOutboundMessages('s-del-quota').count, 2);
    const pureLedgerBlock = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sdel-quota-key' },
      body: JSON.stringify({ to: '628111000773', message: 'Blocked purely by quota ledger', forceQueue: true }),
    });
    assert.equal(pureLedgerBlock.status, 429);

    // Raise daily limit to 10, send 1 API message, delete it from message_logs, verify api_send_logs STILL intact!
    await fetch(`${baseUrl}/api/sessions/s-del-1`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ daily_limit: 10 }),
    });
    const apiSendOkRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'sdel-key-1' },
      body: JSON.stringify({ to: '628111000666', message: 'Kirim API untuk audit retention' }),
    });
    assert.equal(apiSendOkRes.status, 202);
    const apiSendBody = await apiSendOkRes.json();
    const apiMsgLogId = apiSendBody.data.logId;
    await new Promise((r) => setTimeout(r, 80));

    const apiLogsBefore = await (
      await fetch(`${baseUrl}/api/messages/api-logs?session_id=s-del-1`, { headers: adminHeaders })
    ).json();
    const targetApiAudit = apiLogsBefore.data.find((x) => Number(x.log_id) === Number(apiMsgLogId));
    assert.ok(targetApiAudit);

    // Delete message_log row via delete-filtered with status/q
    const delApiMsgRes = await (
      await fetch(`${baseUrl}/api/messages/logs/delete-filtered`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ session_id: 's-del-1', q: '628111000666' }),
      })
    ).json();
    assert.equal(delApiMsgRes.data.deletedCount, 1);
    assert.equal(db.getMessageLogById(apiMsgLogId), null);

    // API send log and its detail remain accessible!
    const apiLogDetailAfter = await (
      await fetch(`${baseUrl}/api/messages/api-logs/${targetApiAudit.id}`, { headers: adminHeaders })
    ).json();
    assert.equal(apiLogDetailAfter.success, true);
    assert.equal(apiLogDetailAfter.data.id, targetApiAudit.id);

    // Audit log recorded deletion operations
    const audits = db.queryAuditLogs({ q: 'message.delete' }).rows;
    assert.ok(audits.some((a) => a.action === 'message.delete'));
    assert.ok(audits.some((a) => a.action === 'message.delete_bulk'));
    assert.ok(audits.some((a) => a.action === 'message.delete_peer'));
    assert.ok(audits.some((a) => a.action === 'message.delete_filtered'));

    // 7. OpenAPI parity + Frontend HTML/JS contract verification
    const openApiRes = await (await fetch(`${baseUrl}/api/docs/openapi.json`)).json();
    for (const p of [
      '/api/messages/logs/{logId}',
      '/api/messages/logs/delete-bulk',
      '/api/messages/logs/delete-peer',
      '/api/messages/logs/delete-filtered',
    ]) {
      assert.ok(openApiRes.paths[p], `OpenAPI missing path: ${p}`);
    }

    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const stateJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'state.js'), 'utf8');
    const historyJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'history.js'), 'utf8');
    for (const id of [
      'btnBulkDeleteHistory',
      'btnDeleteFilteredHistory',
      'btnModalDeleteMessage',
      'btnInboxBulkDelete',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `public/index.html contains #${id}`);
    }
    assert.ok(!html.includes('Baca pesan masuk dan keluar'));
    assert.ok(!stateJs.includes('audit pesan keluar/masuk'));
    assert.ok(stateJs.includes('historySelectedIds'));
    assert.ok(historyJs.includes('data-delete-group-peer='));
    assert.ok(historyJs.includes('id="btnHistoryDeletePeer"'));
    assert.ok(historyJs.includes('data-delete-inbox-peer='));
    assert.ok(historyJs.includes('id="btnInboxDeletePeer"'));
    assert.ok(historyJs.includes("action === 'delete'"));
    assert.ok(historyJs.includes('data-delete-log='));
    assert.ok(historyJs.includes('/api/messages/logs/delete-peer'));
    assert.ok(historyJs.includes('/api/messages/logs/delete-bulk'));
    assert.ok(historyJs.includes('/api/messages/logs/delete-filtered'));

    // Verify no-cache revalidation headers for non-vendor HTML/JS assets vs cached /vendor
    const dashHead = await fetch(`${baseUrl}/dashboard`);
    const jsHead = await fetch(`${baseUrl}/js/modules/history.js`);
    const vendorHead = await fetch(`${baseUrl}/vendor/tailwind.min.css`);
    assert.match(dashHead.headers.get('cache-control') || '', /no-cache/i);
    assert.match(dashHead.headers.get('cache-control') || '', /must-revalidate/i);
    assert.match(jsHead.headers.get('cache-control') || '', /no-cache/i);
    assert.match(jsHead.headers.get('cache-control') || '', /must-revalidate/i);
    assert.match(vendorHead.headers.get('cache-control') || '', /max-age=/i);
  } finally {
    QueueService.sender = origSender;
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown();
    io?.close?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    if (prevMediaPath === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Browser E2E: tombol hapus tampil dan berfungsi pada tab Riwayat & Antrean serta Live Inbox', async (t) => {
  const exe = resolveExecutablePath();
  if (!exe) {
    t.skip('Chrome/Edge executable not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-histdel-e2e-'));
  const dbPath = path.join(tmpDir, 'e2e.db');
  if (typeof loginLimiter.resetKey === 'function') {
    loginLimiter.resetKey('::ffff:127.0.0.1');
    loginLimiter.resetKey('127.0.0.1');
  }

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origDelete = SessionManager.deleteSession.bind(SessionManager);
  SessionManager.startSession = async () => {};
  SessionManager.deleteSession = async (id) => db.deleteSessionById(id);

  let server;
  let io;
  let browser;
  try {
    const created = createApp({ dbPath });
    server = created.server;
    io = created.io;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const adminHeaders = await loginAs(baseUrl, 'admin', 'admin12345');

    await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 'e2e-inbox-del',
        account_name: 'Sesi Live Inbox E2E',
        api_key: 'e2e-inbox-del-key',
      }),
    });
    SessionManager._setState('e2e-inbox-del', { status: 'connected' });
    db.updateSessionStatus('e2e-inbox-del', 'connected');

    // Create a viewer user assigned to e2e-inbox-del to confirm delete UI is hidden for viewer
    const viewerCreate = await (
      await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          username: 'inbox_viewer',
          password: 'Password123!',
          full_name: 'Inbox Viewer',
          role: 'user',
        }),
      })
    ).json();
    await fetch(`${baseUrl}/api/users/${viewerCreate.data.id}/sessions`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ assignments: [{ session_id: 'e2e-inbox-del', permission: 'viewer' }] }),
    });

    // Seed 3 peers in Live Inbox / Riwayat
    const seedMsg = (target, content, waId) =>
      db.createMessageLog({
        session_id: 'e2e-inbox-del',
        direction: 'outbound',
        source_channel: 'dashboard',
        target_number: target,
        content,
        status: 'sent',
        wa_message_id: waId,
        triggered_by: 'user:1',
      });
    seedMsg('628111999111', 'Pesan E2E Satu A', 'wa-e2e-1a');
    seedMsg('628111999111', 'Pesan E2E Satu B', 'wa-e2e-1b');
    seedMsg('628111999222', 'Pesan E2E Dua', 'wa-e2e-2a');
    seedMsg('628111999333', 'Pesan E2E Tiga', 'wa-e2e-3a');

    browser = await puppeteer.launch({ headless: true, executablePath: exe, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 1050 });

    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('dialog', (dialog) => dialog.accept().catch(() => {}));

    const waitWorkspaceSettled = async (targetPage = page) => {
      await targetPage.waitForFunction(
        () => {
          const ws = document.getElementById('dashboardWorkspace');
          return ws && !ws.classList.contains('hidden') && getComputedStyle(ws).transform === 'none';
        },
        { timeout: 8000 }
      );
    };

    const clickTarget = async (selector, targetPage = page) => {
      await waitWorkspaceSettled(targetPage);
      await targetPage.waitForSelector(selector, { visible: true, timeout: 8000 });
      await targetPage.$eval(selector, (el) => el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' }));
      await targetPage.click(selector);
    };

    const confirmModalAction = async (targetPage = page) => {
      await clickTarget('.swal2-confirm', targetPage);
      await targetPage.waitForFunction(() => !document.querySelector('.swal2-container'), { timeout: 6000 });
    };

    const loginViaBrowser = async (targetPage, username, password) => {
      await targetPage.goto(`${baseUrl}/login`, { waitUntil: 'networkidle2' });
      await targetPage.waitForSelector('#loginUsername', { visible: true, timeout: 8000 });
      await targetPage.waitForSelector('#btnLoginSubmit', { visible: true, timeout: 8000 });
      await targetPage.$eval('#btnLoginSubmit', (el) => el.scrollIntoView({ behavior: 'instant', block: 'center' }));
      await targetPage.type('#loginUsername', username);
      await targetPage.type('#loginPassword', password);
      await Promise.all([
        targetPage.click('#btnLoginSubmit'),
        targetPage.waitForFunction(() => location.pathname === '/dashboard', { timeout: 10000 }),
      ]);
      await waitWorkspaceSettled(targetPage);
    };

    // 1. Login as admin and inspect BOTH tabs
    await loginViaBrowser(page, 'admin', 'admin12345');

    await page.goto(`${baseUrl}/dashboard#view=riwayat&sub=main`, { waitUntil: 'networkidle2' });
    await page.waitForSelector('#btnDeleteFilteredHistory', { visible: true, timeout: 8000 });
    await page.waitForSelector('[data-delete-group-peer]', { visible: true, timeout: 8000 });
    await clickTarget('button[data-history-group-peer="628111999111"]');
    await page.waitForSelector('#btnHistoryDeletePeer', { visible: true, timeout: 8000 });
    await page.waitForSelector('#historyThreadContainer [data-delete-log]', { visible: true, timeout: 8000 });

    // Switch to Live Inbox tab (#view=riwayat&sub=inbox)
    await clickTarget('#tabRiwayatInbox');
    await page.waitForSelector('#inboxConversationsList button[data-inbox-peer="628111999111"]', {
      visible: true,
      timeout: 8000,
    });
    const cardTrashCount = await page.$$eval('#inboxConversationsList button[data-delete-inbox-peer]', (els) =>
      els.filter((el) => el.getBoundingClientRect().width > 0 && Boolean(el.querySelector('svg'))).length
    );
    assert.equal(cardTrashCount, 3, 'Live Inbox cards show visible trash delete buttons with SVG icon');

    // Open thread and verify header Hapus Riwayat + bubble Hapus buttons
    await clickTarget('#inboxConversationsList button[data-inbox-peer="628111999111"]');
    await page.waitForSelector('#btnInboxDeletePeer', { visible: true, timeout: 8000 });
    await page.waitForSelector('#inboxThreadContainer button[data-delete-log]', { visible: true, timeout: 8000 });

    const headerSvgCount = await page.$eval('#btnInboxDeletePeer', (el) => el.querySelectorAll('svg').length);
    assert.equal(headerSvgCount, 1);

    // Interactive Test 1: Delete single message bubble from Live Inbox thread
    assert.equal((await page.$$('#inboxThreadContainer [data-msg-row-id]')).length, 2);
    await clickTarget('#inboxThreadContainer button[data-delete-log]');
    await confirmModalAction();
    await page.waitForFunction(
      () => document.querySelectorAll('#inboxThreadContainer [data-msg-row-id]').length === 1,
      { timeout: 8000 }
    );

    // Interactive Test 2: Delete whole peer from Live Inbox active header button (#btnInboxDeletePeer)
    await clickTarget('#btnInboxDeletePeer');
    await confirmModalAction();
    await page.waitForFunction(
      () => !document.querySelector('#inboxConversationsList button[data-inbox-peer="628111999111"]'),
      { timeout: 8000 }
    );

    // Interactive Test 3: Bulk delete from Live Inbox Pilih Massal bar (#btnInboxBulkDelete)
    await clickTarget('#btnToggleInboxBulk');
    await page.waitForSelector('#btnInboxBulkDelete', { visible: true, timeout: 5000 });
    await clickTarget('#inboxConversationsList input[data-inbox-bulk-check="628111999222"]');
    await clickTarget('#btnInboxBulkDelete');
    await confirmModalAction();
    await page.waitForFunction(
      () => !document.querySelector('#inboxConversationsList button[data-inbox-peer="628111999222"]'),
      { timeout: 8000 }
    );

    // Interactive Test 4: Delete remaining peer directly via card trash icon ([data-delete-inbox-peer])
    await clickTarget('#inboxConversationsList button[data-delete-inbox-peer="628111999333"]');
    await confirmModalAction();
    await page.waitForFunction(
      () => !document.querySelector('#inboxConversationsList button[data-inbox-peer="628111999333"]'),
      { timeout: 8000 }
    );
    const remainingCount = db
      .getDb()
      .prepare('SELECT COUNT(*) AS cnt FROM message_logs WHERE session_id = ?')
      .get('e2e-inbox-del').cnt;
    assert.equal(remainingCount, 0);

    // 2. Re-seed one message and verify viewer role in an isolated browser context sees NO delete controls
    seedMsg('628111999444', 'Hanya Boleh Dilihat Viewer', 'wa-e2e-4a');
    const viewerCtx = await browser.createBrowserContext();
    try {
      const viewerPage = await viewerCtx.newPage();
      await viewerPage.setViewport({ width: 1366, height: 1050 });
      viewerPage.on('pageerror', (err) => pageErrors.push(err.message));
      viewerPage.on('console', (msg) => {
        if (msg.type() === 'error' && !msg.text().includes('403 (Forbidden)')) {
          consoleErrors.push(msg.text());
        }
      });
      await loginViaBrowser(viewerPage, 'inbox_viewer', 'Password123!');

      await viewerPage.goto(`${baseUrl}/dashboard#view=riwayat&sub=inbox`, { waitUntil: 'networkidle2' });
      await clickTarget('#inboxConversationsList button[data-inbox-peer="628111999444"]', viewerPage);
      await viewerPage.waitForSelector('#inboxThreadContainer [data-msg-row-id]', { visible: true, timeout: 8000 });
      await clickTarget('#btnToggleInboxBulk', viewerPage);
      await viewerPage.waitForSelector('#inboxBulkBar:not(.hidden)', { timeout: 5000 });
      const viewerDeleteControls = await viewerPage.evaluate(() => ({
        cardTrash: document.querySelectorAll('#inboxConversationsList [data-delete-inbox-peer]').length,
        headerDel: document.querySelectorAll('#btnInboxDeletePeer').length,
        bubbleDel: document.querySelectorAll('#inboxThreadContainer [data-delete-log]').length,
        bulkDelHidden: document.getElementById('btnInboxBulkDelete')?.classList.contains('hidden') === true,
      }));
      assert.deepEqual(viewerDeleteControls, { cardTrash: 0, headerDel: 0, bubbleDel: 0, bulkDelHidden: true });
    } finally {
      await viewerCtx.close();
    }

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join('; ')}`);
  } finally {
    if (browser) await browser.close();
    SessionManager.startSession = origStart;
    SessionManager.deleteSession = origDelete;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown();
    io?.close?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
