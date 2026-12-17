const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'media-fname-master-key';
process.env.AUTH_TOKEN_SECRET = 'media-fname-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const { CloudApiDriver } = require('../src/services/drivers/CloudApiDriver');
const mediaStore = require('../src/utils/mediaStore');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let v = len;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}
function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}
function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}
function derInt(numOrBuf) {
  let buf = Buffer.isBuffer(numOrBuf) ? numOrBuf : Buffer.from([numOrBuf]);
  if (buf.length === 0) buf = Buffer.from([0]);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0]), buf]);
  return derTag(0x02, buf);
}
function derOid(parts) {
  const bytes = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}
function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), buf]));
}
function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear()).slice(-2);
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(
    date.getUTCMinutes()
  )}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(str, 'ascii'));
}
function createSelfSignedCert(commonName = '127.0.0.1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'der' },
  });
  const sigAlg = derSequence([derOid([1, 2, 840, 113549, 1, 1, 11]), Buffer.from([0x05, 0x00])]);
  const rdnName = derSequence([
    derSet([derSequence([derOid([2, 5, 4, 3]), derTag(0x0c, Buffer.from(commonName, 'utf8'))])]),
  ]);
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
  const basicConstraintsExt = derSequence([
    derOid([2, 5, 29, 19]),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSequence([Buffer.from([0x01, 0x01, 0xff])])),
  ]);
  const sanExt = derSequence([
    derOid([2, 5, 29, 17]),
    derTag(0x04, derSequence([derTag(0x82, Buffer.from('localhost', 'ascii')), derTag(0x87, Buffer.from([127, 0, 0, 1]))])),
  ]);
  const tbs = derSequence([
    derTag(0xa0, derInt(2)),
    derInt(crypto.randomBytes(8)),
    sigAlg,
    rdnName,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    rdnName,
    publicKey,
    derTag(0xa3, derSequence([basicConstraintsExt, sanExt])),
  ]);
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = derSequence([tbs, sigAlg, derBitString(signature)]);
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  return { keyPem: privateKey, certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n` };
}

test('API media filename preservation and local caching for chat history preview/download', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-media-fname-'));
  const dbPath = path.join(tmpDir, 'fname.db');
  const mediaDir = path.join(tmpDir, 'media');
  const pdfPayload = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
  const { keyPem, certPem } = createSelfSignedCert('127.0.0.1');

  const envBackup = {
    BLOCK_PRIVATE_WEBHOOKS: process.env.BLOCK_PRIVATE_WEBHOOKS,
    ALLOW_INSECURE_TLS_HOSTS: process.env.ALLOW_INSECURE_TLS_HOSTS,
    MEDIA_STORAGE_PATH: process.env.MEDIA_STORAGE_PATH,
  };
  process.env.BLOCK_PRIVATE_WEBHOOKS = 'false';
  process.env.ALLOW_INSECURE_TLS_HOSTS = '127.0.0.1';
  process.env.MEDIA_STORAGE_PATH = mediaDir;
  loginLimiter.attempts.clear();

  let oneTimeConsumed = false;
  const httpsServer = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    const reqPath = String(req.url || '').split('?')[0];
    if (reqPath === '/webservice/notifikasi-wa/dokumen/unduh/one-time-tok/Resume_Medis_2026-12-09.pdf') {
      if (oneTimeConsumed) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=UTF-8' });
        res.end('<html><body>A 404 error occurred</body></html>');
        return;
      }
      oneTimeConsumed = true;
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfPayload.length),
      });
      res.end(pdfPayload);
      return;
    }
    if (reqPath === '/webservice/notifikasi-wa/dokumen/unduh/query-endpoint') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': "attachment; filename*=UTF-8''Sbpk%20Surat%20Bukti%20Layanan%20Pasien%202026-11-28.pdf",
        'Content-Length': String(pdfPayload.length),
      });
      res.end(pdfPayload);
      return;
    }
    if (reqPath === '/webservice/notifikasi-wa/dokumen/unduh/legacy-row/Resume_Lama.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdfPayload.length),
      });
      res.end(pdfPayload);
      return;
    }
    if (reqPath === '/webservice/notifikasi-wa/dokumen/unduh/expired-row/Surat_Hilang.pdf') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 404, detail: 'Token sudah kedaluwarsa' }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  const httpsPort = httpsServer.address().port;

  // Simulate SIMRS Apache HTTP->HTTPS path-stripping redirect to /webservice/index.php
  const httpRedirectServer = http.createServer((req, res) => {
    res.writeHead(301, { Location: `https://127.0.0.1:${httpsPort}/webservice/index.php` });
    res.end();
  });
  await new Promise((resolve) => httpRedirectServer.listen(0, '127.0.0.1', resolve));
  const httpPort = httpRedirectServer.address().port;

  const origEnqueue = QueueService.enqueue.bind(QueueService);
  const capturedPayloads = [];
  QueueService.enqueue = async (sid, payload) => {
    capturedPayloads.push({ sid, payload });
    return { jobId: `fname-job-${capturedPayloads.length}`, mode: 'memory' };
  };

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    db.createSession({
      session_id: 'simrs-s1',
      account_name: 'Sesi SIMRS',
      api_key: 'simrs-s1-key',
      status: 'connected',
    });
    SessionManager._setState('simrs-s1', { status: 'connected', qrDataUrl: null });

    const sentToWa = [];
    SessionManager.clients.set('simrs-s1', {
      getNumberId: async (digits) => ({ _serialized: `${digits}@c.us` }),
      sendMessage: async (chatId, media, opts) => {
        sentToWa.push({ chatId, filename: media.filename, mimetype: media.mimetype, caption: opts?.caption });
        return { id: { _serialized: `wa-simrs-${sentToWa.length}` }, timestamp: 1700000100 };
      },
    });

    // 1. Send via mediaUrl WITHOUT explicit filename field -> extracts filename & MIME from URL,
    //    delivers proper filename to WA (never attachment.pdf), caches locally so one-time token 404s later don't break history/retry
    const oneTimeHttpUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/one-time-tok/Resume_Medis_2026-12-09.pdf`;
    const sendRes1 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'simrs-s1-key' },
      body: JSON.stringify({
        to: '6282384896865',
        mediaUrl: oneTimeHttpUrl,
      }),
    });
    assert.equal(sendRes1.status, 202);
    const logId1 = (await sendRes1.json()).data.logId;
    const preSendLog1 = db.getMessageLogById(logId1);
    assert.equal(preSendLog1.media_filename, 'Resume_Medis_2026-12-09.pdf');
    assert.equal(preSendLog1.media_mime, 'application/pdf');
    assert.equal(preSendLog1.content, '[Media: Resume_Medis_2026-12-09.pdf]');

    await SessionManager.sendMessage('simrs-s1', capturedPayloads[0].payload);
    assert.equal(sentToWa.length, 1);
    assert.equal(sentToWa[0].filename, 'Resume_Medis_2026-12-09.pdf');
    assert.equal(sentToWa[0].mimetype, 'application/pdf');

    const postSendLog1 = db.getMessageLogById(logId1);
    assert.ok(postSendLog1.media_url.startsWith('local://outbound/'), 'mediaUrl should be cached locally after send');
    assert.equal(postSendLog1.media_filename, 'Resume_Medis_2026-12-09.pdf');
    assert.equal(postSendLog1.media_items[0].sourceUrl, oneTimeHttpUrl);

    // Upstream one-time token now returns 404, yet GET /api/messages/media/:logId still opens/downloads cleanly
    const dl1 = await fetch(`${baseUrl}/api/messages/media/${logId1}?index=0`, {
      headers: { 'X-API-Key': 'simrs-s1-key' },
    });
    assert.equal(dl1.status, 200);
    assert.equal(dl1.headers.get('content-type').split(';')[0], 'application/pdf');
    assert.match(dl1.headers.get('content-disposition') || '', /Resume_Medis_2026-12-09\.pdf/);
    assert.equal(await dl1.text(), pdfPayload.toString('utf8'));

    // Retry also succeeds from local cache without touching expired upstream URL
    db.updateMessageLogStatus(logId1, { status: 'failed', error_message: 'Simulated' });
    const retryRes = await fetch(`${baseUrl}/api/messages/retry/${logId1}`, {
      method: 'POST',
      headers: { 'X-API-Key': 'simrs-s1-key' },
    });
    assert.equal(retryRes.status, 202);
    const retryPayload = capturedPayloads.at(-1).payload;
    assert.ok(String(retryPayload.mediaRef || '').startsWith('local://outbound/'));
    assert.equal(retryPayload.filename, 'Resume_Medis_2026-12-09.pdf');

    // 2. Send via mediaUrl WITHOUT filename in URL path -> resolves from Content-Disposition header
    const queryHttpUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/query-endpoint?doc=123`;
    const sendRes2 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'simrs-s1-key' },
      body: JSON.stringify({
        to: '6282384896865',
        mediaUrl: queryHttpUrl,
      }),
    });
    assert.equal(sendRes2.status, 202);
    const logId2 = (await sendRes2.json()).data.logId;
    await SessionManager.sendMessage('simrs-s1', capturedPayloads.at(-1).payload);
    assert.equal(sentToWa[1].filename, 'Sbpk Surat Bukti Layanan Pasien 2026-11-28.pdf');
    const postSendLog2 = db.getMessageLogById(logId2);
    assert.equal(postSendLog2.media_filename, 'Sbpk Surat Bukti Layanan Pasien 2026-11-28.pdf');
    assert.equal(postSendLog2.content, '[Media: Sbpk Surat Bukti Layanan Pasien 2026-11-28.pdf]');
    assert.ok(postSendLog2.media_url.startsWith('local://outbound/'));

    // 3. mediaBase64 PDF without filename gets 'attachment.pdf' (never extensionless 'attachment') and multipart respects form filename
    const sendB64 = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'simrs-s1-key' },
      body: JSON.stringify({
        to: '6282384896865',
        mediaBase64: pdfPayload.toString('base64'),
        mimetype: 'application/pdf',
      }),
    });
    assert.equal(sendB64.status, 202);
    const logIdB64 = (await sendB64.json()).data.logId;
    assert.equal(db.getMessageLogById(logIdB64).media_filename, 'attachment.pdf');

    const fd = new FormData();
    fd.append('to', '6282384896865');
    fd.append('filename', 'Hasil_Lab_Pasien.pdf');
    fd.append('file', new Blob([pdfPayload], { type: 'application/pdf' }), 'blob');
    const sendMp = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'X-API-Key': 'simrs-s1-key' },
      body: fd,
    });
    assert.equal(sendMp.status, 202);
    const logIdMp = (await sendMp.json()).data.logId;
    assert.equal(db.getMessageLogById(logIdMp).media_filename, 'Hasil_Lab_Pasien.pdf');

    // 4. Historical uncached http:// row in message_logs is lazily fetched, cached locally, and served with application/pdf
    const legacyHttpUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/legacy-row/Resume_Lama.pdf`;
    const legacyLog = db.createMessageLog({
      session_id: 'simrs-s1',
      direction: 'outbound',
      target_number: '6282384896865',
      message_type: 'media',
      content: `[Media: ${legacyHttpUrl}]`,
      media_url: legacyHttpUrl,
      media_mime: null,
      media_filename: null,
      media_items: [{ url: legacyHttpUrl, mimetype: null, filename: null }],
      status: 'read',
    });
    const legacyDl = await fetch(`${baseUrl}/api/messages/media/${legacyLog.id}?index=0`, {
      headers: { 'X-API-Key': 'simrs-s1-key' },
    });
    assert.equal(legacyDl.status, 200);
    assert.equal(legacyDl.headers.get('content-type').split(';')[0], 'application/pdf');
    assert.match(legacyDl.headers.get('content-disposition') || '', /Resume_Lama\.pdf/);
    const legacyUpdated = db.getMessageLogById(legacyLog.id);
    assert.ok(legacyUpdated.media_url.startsWith('local://outbound/'));
    assert.equal(legacyUpdated.media_filename, 'Resume_Lama.pdf');
    assert.equal(legacyUpdated.content, '[Media: Resume_Lama.pdf]');

    // Expired upstream URL returns clean 404 JSON
    const expiredHttpUrl = `http://127.0.0.1:${httpPort}/webservice/notifikasi-wa/dokumen/unduh/expired-row/Surat_Hilang.pdf`;
    const expiredLog = db.createMessageLog({
      session_id: 'simrs-s1',
      direction: 'outbound',
      target_number: '6282384896865',
      message_type: 'media',
      content: `[Media: ${expiredHttpUrl}]`,
      media_url: expiredHttpUrl,
      media_mime: null,
      media_filename: null,
      media_items: [{ url: expiredHttpUrl, mimetype: null, filename: null }],
      status: 'read',
    });
    const expiredDl = await fetch(`${baseUrl}/api/messages/media/${expiredLog.id}?index=0`, {
      headers: { 'X-API-Key': 'simrs-s1-key' },
    });
    assert.equal(expiredDl.status, 404);
    const expiredJson = await expiredDl.json();
    assert.equal(expiredJson.success, false);
    assert.match(expiredJson.error || '', /kedaluwarsa|404/i);

    // 5. CloudApiDriver filename extraction on mediaUrl with query string
    const cloudDriver = new CloudApiDriver();
    const cloudBuilt = await cloudDriver._buildMediaObject(
      'https://graph.facebook.com/v21.0',
      '123',
      'tok',
      { mediaUrl: 'https://example.org/files/Surat%20Kontrol.pdf?token=xyz' },
      ''
    );
    assert.equal(cloudBuilt.mediaType, 'document');
    assert.equal(cloudBuilt.bodyObj.filename, 'Surat Kontrol.pdf');

    // 6. Frontend history.js preserves media availability helpers & renders preview/download for http(s) media
    const historyJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'history.js'), 'utf8');
    assert.match(historyJs, /function extractFilenameFromUrlClient/);
    assert.match(historyJs, /function formatMediaPlaceholderLabel/);
    assert.match(historyJs, /function isLocalMediaMissing/);
    assert.match(historyJs, /function markMediaMissingInDom/);
    assert.match(historyJs, /function downloadLogMediaAttachment/);
    assert.match(historyJs, /missingMediaKeys\.has\(cacheKey\)/);
    assert.equal(/imgEl\.src\s*=\s*['"]['"]/.test(historyJs), false);

    // Query-string MIME helper check
    assert.equal(mediaStore.inferMimeFromFilename('https://example.org/doc/Resume_Medis.pdf?token=abc'), 'application/pdf');
    assert.equal(mediaStore.extractFilenameFromUrl('https://example.org/webservice/download.php?id=1'), '');
  } finally {
    QueueService.enqueue = origEnqueue;
    SessionManager.clients.delete('simrs-s1');
    SessionManager.states.delete('simrs-s1');
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => httpRedirectServer.close(resolve));
    await new Promise((resolve) => httpsServer.close(resolve));
    db.closeDb();
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
