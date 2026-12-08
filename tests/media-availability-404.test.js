const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'ma404-master-key';
process.env.AUTH_TOKEN_SECRET = 'ma404-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const mediaStore = require('../src/utils/mediaStore');
const BackupService = require('../src/services/BackupService');
const SessionManager = require('../src/services/SessionManager');
const WebhookService = require('../src/services/WebhookService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

test('Media availability annotations prevent blind 404s across messages, automation, backups, contacts, and UI', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-media404-'));
  const dbPath = path.join(tmpDir, 'ma404.db');
  const mediaDir = path.join(tmpDir, 'media');
  const backupDir = path.join(tmpDir, 'backups');

  const prevMediaDir = process.env.MEDIA_STORAGE_PATH;
  const prevBackupDir = process.env.AUTO_BACKUP_DIR;
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  process.env.AUTO_BACKUP_DIR = backupDir;
  loginLimiter.attempts.clear();

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { 'X-API-Key': 'ma404-master-key', 'Content-Type': 'application/json' };

  const origFetchBuf = WebhookService._fetchBufferWithSsrfGuard;

  try {
    db.createSession({
      session_id: 's-404-test',
      account_name: 'Sesi Audit 404',
      api_key: 's404-key',
      status: 'connected',
    });

    const presentMedia = mediaStore.storeBase64Media({
      base64: Buffer.from('PNG_PRESENT_IMAGE').toString('base64'),
      mimetype: 'image/png',
      filename: 'present.png',
    });
    const prunedMedia = mediaStore.storeBase64Media({
      base64: Buffer.from('PNG_PRUNED_IMAGE').toString('base64'),
      mimetype: 'image/png',
      filename: 'pruned.png',
    });
    const prunedPdf = mediaStore.storeBase64Media({
      base64: Buffer.from('%PDF-1.4\n%pruned').toString('base64'),
      mimetype: 'application/pdf',
      filename: 'missing-doc.pdf',
    });

    // Delete pruned files on disk to simulate expired/pruned media references still logged in SQLite
    mediaStore.deleteLocalMediaFiles([prunedMedia.mediaRef, prunedPdf.mediaRef]);
    assert.ok(mediaStore.resolveLocalMediaPath(presentMedia.mediaRef));
    assert.equal(mediaStore.resolveLocalMediaPath(prunedMedia.mediaRef), null);
    assert.equal(mediaStore.resolveLocalMediaPath(prunedPdf.mediaRef), null);

    // 1. Message logs (present, missing, and mixed multi-media) + queued log
    const logMixed = db.createMessageLog({
      session_id: 's-404-test',
      direction: 'outbound',
      target_number: '6281234567890',
      message_type: 'image',
      content: 'Lampiran campuran',
      media_url: presentMedia.mediaRef,
      media_mime: 'image/png',
      media_filename: 'present.png',
      media_items: [
        { url: presentMedia.mediaRef, mimetype: 'image/png', filename: 'present.png' },
        { url: prunedMedia.mediaRef, mimetype: 'image/png', filename: 'pruned.png' },
      ],
      status: 'sent',
      wa_message_id: 'wa-mixed-1',
    });

    const logMissingPdf = db.createMessageLog({
      session_id: 's-404-test',
      direction: 'outbound',
      target_number: '6281234567890',
      message_type: 'document',
      content: 'PDF hilang',
      media_url: prunedPdf.mediaRef,
      media_mime: 'application/pdf',
      media_filename: 'missing-doc.pdf',
      media_items: [{ url: prunedPdf.mediaRef, mimetype: 'application/pdf', filename: 'missing-doc.pdf' }],
      status: 'queued',
    });

    // GET /api/messages/logs
    const logsRes = await (await fetch(`${baseUrl}/api/messages/logs?session_id=s-404-test&limit=10`, { headers: adminHeaders })).json();
    assert.equal(logsRes.success, true);
    const mixedRow = logsRes.data.find((r) => r.id === logMixed.id);
    const missingPdfRow = logsRes.data.find((r) => r.id === logMissingPdf.id);
    assert.equal(mixedRow.media_available, false);
    assert.equal(mixedRow.media_items[0].available, true);
    assert.equal(mixedRow.media_items[1].available, false);
    assert.equal(missingPdfRow.media_available, false);
    assert.equal(missingPdfRow.media_items[0].available, false);

    // GET /api/messages/logs/peer-thread
    const threadRes = await (
      await fetch(`${baseUrl}/api/messages/logs/peer-thread?session_id=s-404-test&peer=6281234567890`, { headers: adminHeaders })
    ).json();
    assert.equal(threadRes.success, true);
    const threadMixed = threadRes.data.find((r) => r.id === logMixed.id);
    const threadPdf = threadRes.data.find((r) => r.id === logMissingPdf.id);
    assert.equal(threadMixed.media_items[0].available, true);
    assert.equal(threadMixed.media_items[1].available, false);
    assert.equal(threadPdf.media_available, false);

    // GET /api/messages/conversations/:peer
    const convRes = await (
      await fetch(`${baseUrl}/api/messages/conversations/6281234567890?session_id=s-404-test`, { headers: adminHeaders })
    ).json();
    assert.equal(convRes.success, true);
    const convPdf = convRes.data.find((r) => r.id === logMissingPdf.id);
    assert.equal(convPdf.media_available, false);
    assert.equal(convPdf.media_items[0].available, false);

    // GET /api/messages/queues/:sessionId/jobs returns queued items cleanly
    const queueRes = await (
      await fetch(`${baseUrl}/api/messages/queues/s-404-test/jobs`, { headers: adminHeaders })
    ).json();
    assert.equal(queueRes.success, true);
    const queuedPdf = queueRes.data.find((r) => r.id === logMissingPdf.id);
    assert.equal(queuedPdf.id, logMissingPdf.id);

    // SessionManager._emit annotates live Socket.IO message payloads
    let emittedPayload = null;
    const prevIo = SessionManager.io;
    SessionManager.io = { emit: (_ev, p) => { emittedPayload = p; } };
    SessionManager._emit('message:status', logMissingPdf);
    SessionManager.io = prevIo;
    assert.equal(emittedPayload.media_available, false);
    assert.equal(emittedPayload.media_items[0].available, false);

    // POST /api/messages/star
    const starRes = await (
      await fetch(`${baseUrl}/api/messages/star`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ session_id: 's-404-test', logId: logMixed.id, starred: true }),
      })
    ).json();
    assert.equal(starRes.success, true);
    assert.equal(starRes.data.log.media_available, false);
    assert.equal(starRes.data.log.media_items[0].available, true);
    assert.equal(starRes.data.log.media_items[1].available, false);

    // 2. Automation endpoints (Auto-Reply, Schedule, Campaign)
    const arMissing = db.createAutoReply({
      session_id: 's-404-test',
      keyword: 'brosur',
      reply_text: 'Berikut brosur',
      media_url: prunedMedia.mediaRef,
    });
    const arListRes = await (await fetch(`${baseUrl}/api/auto-replies?session_id=s-404-test`, { headers: adminHeaders })).json();
    const arListItem = arListRes.data.find((r) => r.id === arMissing.id);
    assert.equal(arListItem.media_available, false);
    const arGetRes = await (await fetch(`${baseUrl}/api/auto-replies/${arMissing.id}`, { headers: adminHeaders })).json();
    assert.equal(arGetRes.data.media_available, false);

    const schedMissing = db.createScheduledMessage({
      session_id: 's-404-test',
      target_number: '6281234567890',
      content: 'Jadwal PDF',
      media_url: prunedPdf.mediaRef,
      media_items: [{ url: prunedPdf.mediaRef, mimetype: 'application/pdf', filename: 'missing-doc.pdf' }],
      scheduled_at: '2027-01-01 09:00:00',
    });
    const schedListRes = await (await fetch(`${baseUrl}/api/schedules?session_id=s-404-test`, { headers: adminHeaders })).json();
    const schedListItem = schedListRes.data.find((r) => r.id === schedMissing.id);
    assert.equal(schedListItem.media_available, false);
    const schedGetRes = await (await fetch(`${baseUrl}/api/schedules/${schedMissing.id}`, { headers: adminHeaders })).json();
    assert.equal(schedGetRes.data.media_available, false);
    assert.equal(schedGetRes.data.media_items[0].available, false);

    const campMissing = db.createScheduledCampaign({
      session_id: 's-404-test',
      title: 'Camp Hilang',
      message_body: 'Halo',
      media_url: prunedMedia.mediaRef,
      media_items: [{ url: prunedMedia.mediaRef, mimetype: 'image/png', filename: 'pruned.png' }],
      scheduled_at: '2027-01-01 10:00:00',
      total_targets: 1,
    });
    const campListRes = await (await fetch(`${baseUrl}/api/campaigns?session_id=s-404-test`, { headers: adminHeaders })).json();
    const campListItem = campListRes.data.find((r) => r.id === campMissing.id);
    assert.equal(campListItem.media_available, false);
    const campGetRes = await (await fetch(`${baseUrl}/api/campaigns/${campMissing.id}`, { headers: adminHeaders })).json();
    assert.equal(campGetRes.data.media_available, false);

    // 3. Backups list marks file_available accurately
    const backupRec = await BackupService.runBackup({ triggerType: 'manual', createdBy: 'admin', encrypt: false });
    const bList1 = await (await fetch(`${baseUrl}/api/system/backups`, { headers: adminHeaders })).json();
    assert.equal(bList1.data.backups.find((b) => b.id === backupRec.id).file_available, true);
    fs.unlinkSync(backupRec.file_path);
    const bList2 = await (await fetch(`${baseUrl}/api/system/backups`, { headers: adminHeaders })).json();
    assert.equal(bList2.data.backups.find((b) => b.id === backupRec.id).file_available, false);

    // 4. Contact profile sets avatarFetchFailed when upstream WA CDN fetch fails while preserving avatarUrl
    SessionManager._setState('s-404-test', { status: 'connected' });
    SessionManager.clients.set('s-404-test', {
      getProfilePicUrl: async () => 'https://example.com/expired-avatar.jpg',
      getContactById: async () => ({ isBlocked: false, pushname: 'Budi' }),
    });
    WebhookService._fetchBufferWithSsrfGuard = async () => {
      throw new Error('404 Not Found');
    };
    const profRes = await (
      await fetch(`${baseUrl}/api/sessions/s-404-test/contacts/profile?peer=6281234567890`, { headers: adminHeaders })
    ).json();
    assert.equal(profRes.data.avatarUrl, 'https://example.com/expired-avatar.jpg');
    assert.equal(profRes.data.avatarDataUrl, null);
    assert.equal(profRes.data.avatarFetchFailed, true);

    // 5. Frontend static HTML/JS regressions
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    assert.equal(/<img[^>]*\bsrc\s*=\s*["']\s*["']/i.test(html), false, 'index.html must not contain empty <img src="">');

    const historyJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'history.js'), 'utf8');
    assert.match(historyJs, /function isLocalMediaMissing/);
    assert.match(historyJs, /function markMediaMissingInDom/);
    assert.match(historyJs, /function downloadLogMediaAttachment/);
    assert.match(historyJs, /missingMediaKeys\.has\(cacheKey\)/);
    assert.equal(/imgEl\.src\s*=\s*['"]['"]/.test(historyJs), false, 'history.js must use removeAttribute("src") instead of src=""');

    const sessionsJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'sessions.js'), 'utf8');
    assert.match(sessionsJs, /img\.removeAttribute\('src'\)/);

    const richJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'rich-composer.js'), 'utf8');
    assert.match(richJs, /data-url-thumb="1"/);
    assert.match(richJs, /imgEl\.addEventListener\('error'/);
  } finally {
    WebhookService._fetchBufferWithSsrfGuard = origFetchBuf;
    SessionManager.clients.delete('s-404-test');
    SessionManager.states.delete('s-404-test');
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    if (prevMediaDir === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaDir;
    if (prevBackupDir === undefined) delete process.env.AUTO_BACKUP_DIR;
    else process.env.AUTO_BACKUP_DIR = prevBackupDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
