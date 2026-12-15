const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'stage1-master-key';
process.env.AUTH_TOKEN_SECRET = 'stage1-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const SchedulerService = require('../src/services/SchedulerService');
const { createApp } = require('../src/app');

function httpGetRaw(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
  });
}

test('Stage 1: pagination, QR omission, campaign mediaRef, streaming CSV export, gzip & settings cache', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-stage1-perf-'));
  const dbPath = path.join(tmpDir, 'stage1.db');
  const prevMediaPath = process.env.MEDIA_STORAGE_PATH;
  const prevExportMax = process.env.EXPORT_MAX_ROWS;
  process.env.MEDIA_STORAGE_PATH = path.join(tmpDir, 'media');

  const originalStart = SessionManager.startSession.bind(SessionManager);
  const originalDelete = SessionManager.deleteSession.bind(SessionManager);
  const originalEnqueueBulk = QueueService.enqueueBulk.bind(QueueService);

  const capturedBulks = [];
  SessionManager.startSession = async (sid) => {
    SessionManager._setState(sid, {
      status: sid === 'sess-1' ? 'connected' : 'qr_ready',
      qrDataUrl: sid === 'sess-1' ? null : 'data:image/png;base64,FAKEQRDATA',
    });
    return db.updateSessionStatus(sid, sid === 'sess-1' ? 'connected' : 'qr_ready', {
      phone_number: sid === 'sess-1' ? '628111000001' : null,
    });
  };
  SessionManager.deleteSession = async (sid) => {
    await QueueService.removeSessionQueue(sid);
    SessionManager.states.delete(sid);
    return db.deleteSessionById(sid);
  };
  QueueService.enqueueBulk = async (sessionId, payloads) => {
    capturedBulks.push({ sessionId, payloads });
    return payloads.map((p, idx) => ({ id: `mock-job-${idx + 1}`, data: p }));
  };

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = {
    'X-API-Key': process.env.MASTER_API_KEY,
    'Content-Type': 'application/json',
  };

  try {
    // Seed 5 sessions, assign operators, verify pagination + QR omission
    for (let i = 1; i <= 5; i += 1) {
      const sRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ session_id: `sess-${i}`, account_name: `Akun Unit ${i}` }),
      });
      assert.equal(sRes.status, 201);
    }

    for (let i = 1; i <= 4; i += 1) {
      const uRes = await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          username: `operator_${i}`,
          full_name: `Operator Poli ${i}`,
          password: 'Password123',
          role: i === 4 ? 'admin' : 'user',
          is_active: i !== 3,
          session_assignments: [{ session_id: 'sess-1', permission: 'manage' }],
        }),
      });
      assert.equal(uRes.status, 201);
    }

    const sessPageRes = await fetch(`${baseUrl}/api/sessions?page=2&limit=2`, { headers: adminHeaders });
    assert.equal(sessPageRes.status, 200);
    const sessPage = await sessPageRes.json();
    assert.equal(sessPage.data.length, 2);
    assert.deepEqual(sessPage.pagination, { page: 2, limit: 2, total: 5, totalPages: 3 });
    for (const s of sessPage.data) {
      assert.equal(s.qrDataUrl, null, 'qrDataUrl nulled by default on GET /api/sessions');
      if (s.status === 'qr_ready') {
        assert.equal(s.hasQr, true);
      }
    }

    const sessWithQrRes = await fetch(`${baseUrl}/api/sessions?includeQr=true`, { headers: adminHeaders });
    const sessWithQr = await sessWithQrRes.json();
    const sess2 = sessWithQr.data.find((s) => s.session_id === 'sess-2');
    assert.equal(sess2.qrDataUrl, 'data:image/png;base64,FAKEQRDATA');
    const sess1 = sessWithQr.data.find((s) => s.session_id === 'sess-1');
    assert.equal(sess1.assignedUsers.length, 4, 'getSessionUsersMap attaches assignedUsers cleanly');

    // Users pagination & filters
    const usersRes = await fetch(`${baseUrl}/api/users?role=user&q=operator&page=1&limit=2`, {
      headers: adminHeaders,
    });
    const usersJson = await usersRes.json();
    assert.equal(usersJson.data.length, 2);
    assert.equal(usersJson.pagination.total, 3);
    assert.equal(usersJson.pagination.totalPages, 2);

    // Templates & Auto-replies pagination
    for (let i = 1; i <= 5; i += 1) {
      const tRes = await fetch(`${baseUrl}/api/templates`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          title: `Template Kontrol ${i}`,
          category: i <= 3 ? 'poli' : 'farmasi',
          body: `Halo {{nama|Pasien}}, pesan ${i}`,
        }),
      });
      assert.equal(tRes.status, 201);

      const arRes = await fetch(`${baseUrl}/api/auto-replies`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          session_id: 'sess-1',
          keyword: `kata_${i}`,
          reply_text: `Balasan otomatis ${i}`,
          is_active: i <= 4,
        }),
      });
      assert.equal(arRes.status, 201);
    }

    const tplPage = await (
      await fetch(`${baseUrl}/api/templates?category=poli&q=Kontrol&page=2&limit=2`, { headers: adminHeaders })
    ).json();
    assert.equal(tplPage.data.length, 1);
    assert.equal(tplPage.pagination.total, 3);

    const arPage = await (
      await fetch(`${baseUrl}/api/auto-replies?session_id=sess-1&isActive=true&page=2&limit=2`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(arPage.data.length, 2);
    assert.equal(arPage.pagination.total, 4);

    // Contacts + Streaming CSV export with truncation headers
    for (let i = 1; i <= 5; i += 1) {
      db.upsertSessionContact({
        session_id: 'sess-1',
        phone_number: `62812345000${i}`,
        name: `Pasien ${i}`,
        custom_fields: { poli: i <= 3 ? 'Poli Anak' : 'Poli Gigi' },
      });
    }

    process.env.EXPORT_MAX_ROWS = '3';
    const contactsTruncRes = await fetch(`${baseUrl}/api/sessions/sess-1/contacts/export`, {
      headers: adminHeaders,
    });
    assert.equal(contactsTruncRes.status, 200);
    assert.equal(contactsTruncRes.headers.get('x-export-total'), '5');
    assert.equal(contactsTruncRes.headers.get('x-export-truncated'), 'true');
    const contactsCsvLines = (await contactsTruncRes.text()).trim().split('\n');
    assert.equal(contactsCsvLines.length, 4, 'header + 3 truncated rows');

    delete process.env.EXPORT_MAX_ROWS;
    const contactsFullRes = await fetch(`${baseUrl}/api/sessions/sess-1/contacts/export`, {
      headers: adminHeaders,
    });
    assert.equal(contactsFullRes.headers.get('x-export-truncated'), 'false');
    assert.equal((await contactsFullRes.text()).trim().split('\n').length, 6);

    // Campaigns: mediaBase64 offloaded to local://, omitted in GET /api/campaigns, dispatched with mediaRef
    const tinyPngBase64 = Buffer.from('fake-png-binary-payload-for-test').toString('base64');
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const campCreateRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        session_id: 'sess-1',
        title: 'Broadcast Poster Poli',
        target_mode: 'csv',
        static_targets: ['628123450001', '628123450002'],
        message_body: 'Halo {{nama}}, berikut pengingat jadwal.',
        scheduled_at: pastIso,
        mediaBase64: tinyPngBase64,
        mimetype: 'image/png',
        filename: 'jadwal.png',
      }),
    });
    assert.equal(campCreateRes.status, 201);
    const campCreateJson = await campCreateRes.json();
    const campId = campCreateJson.data.id;
    assert.ok(campCreateJson.data.media_url.startsWith('local://outbound/'));
    assert.equal(campCreateJson.data.media_base64, null);

    const campPutRes = await fetch(`${baseUrl}/api/campaigns/${campId}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        title: 'Broadcast Poster Poli Revisi',
        mediaBase64: Buffer.from('updated-png-payload').toString('base64'),
        mimetype: 'image/png',
        filename: 'jadwal-v2.png',
      }),
    });
    assert.equal(campPutRes.status, 200);
    const campPutJson = await campPutRes.json();
    assert.ok(campPutJson.data.media_url.startsWith('local://outbound/'));

    const campListJson = await (
      await fetch(`${baseUrl}/api/campaigns?page=1&limit=10`, { headers: adminHeaders })
    ).json();
    assert.equal(campListJson.pagination.total, 1);
    assert.equal(campListJson.data[0].has_media, true);
    assert.equal(campListJson.data[0].media_base64, undefined);

    await SchedulerService.processDueCampaigns();
    assert.equal(capturedBulks.length, 1);
    assert.equal(capturedBulks[0].payloads.length, 2);
    assert.equal(capturedBulks[0].payloads[0].mediaRef, campPutJson.data.media_url);
    assert.equal(capturedBulks[0].payloads[0].message, 'Halo Pasien 1, berikut pengingat jadwal.');
    assert.equal(capturedBulks[0].payloads[1].message, 'Halo Pasien 2, berikut pengingat jadwal.');

    const runsJson = await (
      await fetch(`${baseUrl}/api/campaigns/${campId}/runs?page=1&limit=1`, { headers: adminHeaders })
    ).json();
    assert.equal(runsJson.data.runs.length, 1);
    assert.deepEqual(runsJson.pagination, { page: 1, limit: 1, total: 2, totalPages: 2 });

    // Groups pagination
    db.upsertSessionGroups('sess-1', [
      { id: '111@g.us', name: 'Grup Dokter', participantCount: 12 },
      { id: '222@g.us', name: 'Grup Perawat', participantCount: 30 },
      { id: '333@g.us', name: 'Grup Farmasi', participantCount: 15 },
    ]);
    const groupsJson = await (
      await fetch(`${baseUrl}/api/sessions/sess-1/groups?q=Grup&page=2&limit=2`, { headers: adminHeaders })
    ).json();
    assert.equal(groupsJson.data.length, 1);
    assert.deepEqual(groupsJson.pagination, { page: 2, limit: 2, total: 3, totalPages: 2 });

    // Webhook logs pagination & filter
    for (let i = 1; i <= 4; i += 1) {
      db.createWebhookLog({
        session_id: 'sess-1',
        event: i <= 3 ? 'message.sent' : 'message.failed',
        target_url: 'https://example.invalid/hook',
        http_status: i % 2 === 0 ? 500 : 200,
        success: i % 2 !== 0,
      });
    }
    const whJson = await (
      await fetch(`${baseUrl}/api/sessions/sess-1/webhook-logs?event=message.sent&page=2&limit=2`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(whJson.data.length, 1);
    assert.equal(whJson.pagination.total, 3);

    // Audit logs pagination
    const auditJson = await (
      await fetch(`${baseUrl}/api/system/audit-logs?page=1&limit=3`, { headers: adminHeaders })
    ).json();
    assert.equal(auditJson.data.length, 3);
    assert.ok(auditJson.pagination.total >= 3);

    // Conversations & cursor thread pagination + logs limit clamping + logs streaming CSV (outbound app/API only)
    for (let i = 1; i <= 6; i += 1) {
      db.createMessageLog({
        session_id: 'sess-1',
        direction: 'outbound',
        source_channel: i % 2 === 0 ? 'api' : 'dashboard',
        target_number: i <= 4 ? '628999000111' : `62899900022${i}`,
        content: `Pesan percakapan ke-${i}`,
        status: 'sent',
      });
    }

    const convJson = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=sess-1&page=1&limit=2`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(convJson.data.length, 2);
    assert.equal(convJson.pagination.total, 5);
    assert.equal(convJson.pagination.totalPages, 3);

    const convSearchJson = await (
      await fetch(`${baseUrl}/api/messages/conversations?session_id=sess-1&q=628999&page=2&limit=2`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(convSearchJson.data.length, 1);
    assert.equal(convSearchJson.pagination.total, 3);
    assert.equal(convSearchJson.pagination.totalPages, 2);

    const threadPage1 = await (
      await fetch(`${baseUrl}/api/messages/conversations/628999000111?session_id=sess-1&limit=2`, {
        headers: adminHeaders,
      })
    ).json();
    assert.equal(threadPage1.data.length, 2);
    assert.equal(threadPage1.pagination.hasMore, true);
    assert.ok(threadPage1.pagination.oldestId);

    const threadPage2 = await (
      await fetch(
        `${baseUrl}/api/messages/conversations/628999000111?session_id=sess-1&limit=2&beforeId=${threadPage1.pagination.oldestId}`,
        { headers: adminHeaders }
      )
    ).json();
    assert.equal(threadPage2.data.length, 2);
    assert.equal(threadPage2.pagination.hasMore, false);

    // Message logs limit clamping (default 25, max 200)
    const clampedLogs = await (
      await fetch(`${baseUrl}/api/messages/logs?limit=9999`, { headers: adminHeaders })
    ).json();
    assert.equal(clampedLogs.pagination.limit, 200);

    process.env.EXPORT_MAX_ROWS = '3';
    const logsTruncRes = await fetch(`${baseUrl}/api/messages/logs/export?session_id=sess-1`, {
      headers: adminHeaders,
    });
    assert.equal(logsTruncRes.headers.get('x-export-truncated'), 'true');
    assert.ok(Number(logsTruncRes.headers.get('x-export-total')) >= 6);
    assert.equal((await logsTruncRes.text()).trim().split('\n').length, 4, 'header + 3 exported log rows');

    // Gzip compression on >= 1024B payload vs bypass on < 1024B payload
    for (let i = 1; i <= 15; i += 1) {
      db.createAuditLog({
        actor: 'stage1-test',
        action: 'perf.bulk_check',
        target: `item-${i}`,
        detail: `Payload padding untuk memicu kompresi gzip respons JSON baris ke-${i}`,
      });
    }
    const gzipRes = await httpGetRaw(`${baseUrl}/api/system/audit-logs?page=1&limit=25`, {
      'X-API-Key': process.env.MASTER_API_KEY,
      'Accept-Encoding': 'gzip',
    });
    assert.equal(gzipRes.status, 200);
    assert.equal(gzipRes.headers['content-encoding'], 'gzip');
    const decompressedAudit = JSON.parse(zlib.gunzipSync(gzipRes.body).toString('utf8'));
    assert.equal(decompressedAudit.success, true);
    assert.ok(decompressedAudit.data.length >= 15);

    const smallRes = await httpGetRaw(`${baseUrl}/api/health`, {
      'Accept-Encoding': 'gzip',
    });
    assert.equal(smallRes.status, 200);
    assert.equal(smallRes.headers['content-encoding'], undefined, 'small payload below 1KB stays uncompressed');

    // Static asset >16KB over gzip finishes cleanly without backpressure stall
    const cssGzipRes = await httpGetRaw(`${baseUrl}/vendor/tailwind.min.css`, {
      'Accept-Encoding': 'gzip',
    });
    assert.equal(cssGzipRes.status, 200);
    assert.equal(cssGzipRes.headers['content-encoding'], 'gzip');
    assert.ok(zlib.gunzipSync(cssGzipRes.body).length > 1024);

    // Settings cache updates immediately on PUT /api/system/settings
    assert.equal(db.getGatewaySetting('default_daily_limit'), '0');
    const putSettingRes = await fetch(`${baseUrl}/api/system/settings`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ default_daily_limit: 450 }),
    });
    assert.equal(putSettingRes.status, 200);
    assert.equal(db.getGatewaySetting('default_daily_limit'), '450');
  } finally {
    if (prevExportMax === undefined) delete process.env.EXPORT_MAX_ROWS;
    else process.env.EXPORT_MAX_ROWS = prevExportMax;

    if (prevMediaPath === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaPath;

    SessionManager.clients.clear();
    SessionManager.states.clear();
    SessionManager.startSession = originalStart;
    SessionManager.deleteSession = originalDelete;
    QueueService.enqueueBulk = originalEnqueueBulk;
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
