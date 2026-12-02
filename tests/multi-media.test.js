const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'mm-test-master-key';
process.env.AUTH_TOKEN_SECRET = 'mm-test-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const SchedulerService = require('../src/services/SchedulerService');
const mediaStore = require('../src/utils/mediaStore');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0].trim();
}

test('Multi-Media: SessionManager dispatches ordered mediaItems and API + Scheduler + Retry + Media download handle multi-media end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-multimedia-'));
  const dbPath = path.join(tmpDir, 'mm.db');
  const mediaDir = path.join(tmpDir, 'media');
  const prevMediaDir = process.env.MEDIA_STORAGE_PATH;
  const prevMaxItems = process.env.MAX_MEDIA_ITEMS;
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  process.env.MAX_MEDIA_ITEMS = '5';
  loginLimiter.attempts.clear();

  const originalEnqueue = QueueService.enqueue.bind(QueueService);
  const originalEnqueueBulk = QueueService.enqueueBulk.bind(QueueService);
  const capturedSingleEnqueues = [];
  const capturedBulkEnqueues = [];

  QueueService.enqueue = async (sid, payload) => {
    capturedSingleEnqueues.push({ sid, payload });
    return { jobId: `mm-single-${capturedSingleEnqueues.length}`, mode: 'memory' };
  };
  QueueService.enqueueBulk = async (sid, payloads) => {
    capturedBulkEnqueues.push({ sid, payloads });
    return payloads.map((p, idx) => ({
      jobId: `mm-bulk-${capturedBulkEnqueues.length}-${idx}`,
      mode: 'memory',
      to: p.to,
      logId: p.logId,
    }));
  };

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Direct SessionManager.sendMessage with multiple local mediaRefs
    const storedA = mediaStore.storeBase64Media({
      base64: Buffer.from('PNG_ONE').toString('base64'),
      mimetype: 'image/png',
      filename: 'foto-1.png',
    });
    const storedB = mediaStore.storeBase64Media({
      base64: Buffer.from('PDF_TWO').toString('base64'),
      mimetype: 'application/pdf',
      filename: 'brosur-2.pdf',
    });
    const storedC = mediaStore.storeBase64Media({
      base64: Buffer.from('PNG_THREE').toString('base64'),
      mimetype: 'image/png',
      filename: 'foto-3.png',
    });

    db.createSession({
      session_id: 'mm-s1',
      account_name: 'Sesi Multi Media',
      api_key: 'mm-s1-key',
      status: 'connected',
    });
    SessionManager._setState('mm-s1', { status: 'connected', qrDataUrl: null });

    const waSentCalls = [];
    SessionManager.clients.set('mm-s1', {
      getNumberId: async (digits) => ({ _serialized: `${digits}@c.us` }),
      sendMessage: async (chatId, media, opts) => {
        waSentCalls.push({
          chatId,
          mimetype: media.mimetype,
          filename: media.filename,
          caption: opts?.caption,
        });
        return { id: { _serialized: `wa-mm-${waSentCalls.length}` }, timestamp: 1700000010 };
      },
    });

    const directResult = await SessionManager.sendMessage('mm-s1', {
      to: '081234560099',
      message: 'Caption utama album',
      simulateTyping: false,
      mediaItems: [
        { mediaRef: storedA.mediaRef, mimetype: 'image/png', filename: 'foto-1.png' },
        { mediaRef: storedB.mediaRef, mimetype: 'application/pdf', filename: 'brosur-2.pdf' },
        { mediaRef: storedC.mediaRef, mimetype: 'image/png', filename: 'foto-3.png', caption: 'Caption khusus ke-3' },
      ],
    });
    assert.equal(waSentCalls.length, 3);
    assert.equal(directResult.waMessageIds.length, 3);
    assert.equal(waSentCalls[0].caption, 'Caption utama album');
    assert.equal(waSentCalls[0].filename, 'foto-1.png');
    assert.equal(waSentCalls[1].caption, '');
    assert.equal(waSentCalls[1].filename, 'brosur-2.pdf');
    assert.equal(waSentCalls[2].caption, 'Caption khusus ke-3');

    // Login Admin for API verification
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    const pngB64 = Buffer.from('FAKE_PNG_BYTES_1').toString('base64');
    const pdfB64 = Buffer.from('%PDF-1.4-FAKE-BYTES').toString('base64');

    // 2. Reject SSRF URL inside mediaItems and enforce MAX_MEDIA_ITEMS
    const ssrfRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'mm-s1',
        to: '628123450011',
        mediaItems: [{ mediaUrl: 'http://169.254.169.254/secret.png' }],
      }),
    });
    assert.equal(ssrfRes.status, 400);

    const tooManyRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'mm-s1',
        to: '628123450011',
        mediaItems: Array.from({ length: 6 }, (_, i) => ({
          mediaBase64: pngB64,
          mimetype: 'image/png',
          filename: `img-${i}.png`,
        })),
      }),
    });
    assert.equal(tooManyRes.status, 400);

    // 3. POST /api/messages/send with 2 attachments -> offload & enqueue + indexed media download
    const sendRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'mm-s1',
        to: '628123450011',
        message: 'Hasil lab & resume medis',
        compose: true,
        mediaItems: [
          { mediaBase64: pngB64, mimetype: 'image/png', filename: 'hasil-lab.png' },
          { mediaBase64: pdfB64, mimetype: 'application/pdf', filename: 'resume-medis.pdf' },
        ],
      }),
    });
    assert.equal(sendRes.status, 202);
    const sendJson = await sendRes.json();
    assert.equal(sendJson.data.mediaCount, 2);
    const logId = sendJson.data.logId;

    const storedLog = db.getMessageLogById(logId);
    assert.equal(storedLog.media_items.length, 2);
    assert.ok(storedLog.media_url.startsWith('local://outbound/'));
    assert.equal(capturedSingleEnqueues[0].payload.mediaItems.length, 2);
    assert.equal(capturedSingleEnqueues[0].payload.mediaRef, storedLog.media_url);

    // Verify GET /api/messages/media/:logId?index=0, index=1, and out-of-range index=5
    const dl0 = await fetch(`${baseUrl}/api/messages/media/${logId}?index=0`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dl0.status, 200);
    assert.equal(dl0.headers.get('content-type').split(';')[0], 'image/png');
    assert.equal(await dl0.text(), 'FAKE_PNG_BYTES_1');

    const dl1 = await fetch(`${baseUrl}/api/messages/media/${logId}?index=1`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dl1.status, 200);
    assert.equal(dl1.headers.get('content-type').split(';')[0], 'application/pdf');
    assert.equal(await dl1.text(), '%PDF-1.4-FAKE-BYTES');

    const dlOut = await fetch(`${baseUrl}/api/messages/media/${logId}?index=5`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(dlOut.status, 404);

    // 4. Retry failed multi-media message re-enqueues all attachments
    db.updateMessageLogStatus(logId, { status: 'failed', error_message: 'Simulated drop' });
    const retryRes = await fetch(`${baseUrl}/api/messages/retry/${logId}`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    assert.equal(retryRes.status, 202);
    const retriedEnqueue = capturedSingleEnqueues[1];
    assert.equal(retriedEnqueue.payload.mediaItems.length, 2);
    assert.equal(db.getMessageLogById((await retryRes.json()).data.logId).media_items.length, 2);

    // 5. POST /api/messages/send-bulk with multi-media
    const bulkRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'mm-s1',
        recipients: ['628123450011', '628123450022'],
        message: 'Informasi dua dokumen',
        mediaItems: [
          { mediaBase64: pngB64, mimetype: 'image/png', filename: 'poster.png' },
          { mediaBase64: pdfB64, mimetype: 'application/pdf', filename: 'panduan.pdf' },
        ],
      }),
    });
    assert.equal(bulkRes.status, 202);
    assert.equal(capturedBulkEnqueues[0].payloads.length, 2);
    assert.equal(capturedBulkEnqueues[0].payloads[0].mediaItems.length, 2);

    // 6. Campaign & single Schedule with multi-media + Scheduler dispatch
    const pastIso = new Date(Date.now() - 30_000).toISOString();
    const campRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'mm-s1',
        title: 'Campaign Multi-Media',
        target_mode: 'csv',
        static_targets: ['628123450033'],
        message_body: 'Halo peserta',
        scheduled_at: pastIso,
        mediaItems: [
          { mediaBase64: pngB64, mimetype: 'image/png', filename: 'slide1.png' },
          { mediaBase64: pdfB64, mimetype: 'application/pdf', filename: 'modul.pdf' },
        ],
      }),
    });
    assert.equal(campRes.status, 201);
    const campData = (await campRes.json()).data;
    assert.equal(campData.media_items.length, 2);
    assert.equal(campData.has_media, true);

    const schedRes = await fetch(`${baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'mm-s1',
        to: '628123450044',
        message: 'Jadwal multi lampiran',
        scheduled_at: pastIso,
        mediaItems: [
          { mediaBase64: pngB64, mimetype: 'image/png', filename: 's1.png' },
          { mediaBase64: pdfB64, mimetype: 'application/pdf', filename: 's2.pdf' },
        ],
      }),
    });
    assert.equal(schedRes.status, 201);
    assert.equal((await schedRes.json()).data.media_items.length, 2);

    const beforeSingle = capturedSingleEnqueues.length;
    const beforeBulk = capturedBulkEnqueues.length;
    await SchedulerService.processDueSchedules();
    assert.equal(capturedSingleEnqueues.length, beforeSingle + 1);
    assert.equal(capturedSingleEnqueues[beforeSingle].payload.mediaItems.length, 2);
    assert.equal(capturedBulkEnqueues.length, beforeBulk + 1);
    assert.equal(capturedBulkEnqueues[beforeBulk].payloads[0].mediaItems.length, 2);

    // 7. Frontend multi-media DOM & module checks
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    for (const fileInputId of ['singleMediaFile', 'bulkMediaFile', 'campMediaFile', 'inboxMediaFile']) {
      const m = html.match(new RegExp(`<input[^>]*id="${fileInputId}"[^>]*>`));
      assert.ok(m, `Missing input #${fileInputId}`);
      assert.ok(/\bmultiple\b/.test(m[0]), `#${fileInputId} must support multiple file selection`);
    }
    const uiJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'ui.js'), 'utf8');
    const historyJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'history.js'), 'utf8');
    assert.ok(uiJs.includes('readFilesIntoMediaSlot'));
    assert.ok(uiJs.includes('parseMediaUrlsInput'));
    assert.ok(historyJs.includes('data-media-index'));
  } finally {
    QueueService.enqueue = originalEnqueue;
    QueueService.enqueueBulk = originalEnqueueBulk;
    SessionManager.clients.delete('mm-s1');
    SessionManager.states.delete('mm-s1');
    if (prevMediaDir === undefined) delete process.env.MEDIA_STORAGE_PATH;
    else process.env.MEDIA_STORAGE_PATH = prevMediaDir;
    if (prevMaxItems === undefined) delete process.env.MAX_MEDIA_ITEMS;
    else process.env.MAX_MEDIA_ITEMS = prevMaxItems;

    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
