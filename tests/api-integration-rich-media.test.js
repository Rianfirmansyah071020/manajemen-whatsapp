const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'integ-rich-master-key';
process.env.AUTH_TOKEN_SECRET = 'integ-rich-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_BASE64, 'base64');
const TINY_PDF_BUF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('API Integration: multipart/form-data uploads, auto-MIME base64, strict booleans, rich payloads & OpenAPI explorer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-integ-rich-'));
  const dbPath = path.join(tmpDir, 'integ-rich.db');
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
    return { jobId: `integ-single-${capturedSingleEnqueues.length}`, mode: 'memory' };
  };
  QueueService.enqueueBulk = async (sid, payloads) => {
    capturedBulkEnqueues.push({ sid, payloads });
    return payloads.map((p, idx) => ({
      jobId: `integ-bulk-${capturedBulkEnqueues.length}-${idx}`,
      mode: 'memory',
      to: p.to,
      logId: p.logId,
    }));
  };

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    db.createSession({
      session_id: 'integ-s1',
      account_name: 'Sesi Integrasi Rich Media',
      api_key: 'integ-s1-key',
      status: 'connected',
    });
    SessionManager._setState('integ-s1', { status: 'connected', qrDataUrl: null });

    db.createSession({
      session_id: 'integ-offline',
      account_name: 'Sesi Offline',
      api_key: 'integ-offline-key',
      status: 'disconnected',
    });
    SessionManager._setState('integ-offline', { status: 'disconnected', qrDataUrl: null });

    // 1. Multipart upload on /api/messages/send with PNG + PDF & string booleans ('true' / 'false')
    const fdMulti = new FormData();
    fdMulti.append('to', '6281234567890');
    fdMulti.append('caption', 'Berkas hasil pemeriksaan');
    fdMulti.append('sendMediaAsHd', 'true');
    fdMulti.append('sendMediaAsDocument', 'false');
    fdMulti.append('isViewOnce', 'false');
    fdMulti.append('files', new Blob([TINY_PNG_BUF], { type: 'image/png' }), 'foto-lab.png');
    fdMulti.append('files', new Blob([TINY_PDF_BUF], { type: 'application/pdf' }), 'hasil-lab.pdf');

    const resMulti = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'X-API-Key': 'integ-s1-key' },
      body: fdMulti,
    });
    const jsonMulti = await resMulti.json();
    assert.equal(resMulti.status, 202);
    assert.equal(jsonMulti.success, true);
    assert.equal(jsonMulti.data.mediaCount, 2);

    const lastSingle1 = capturedSingleEnqueues.at(-1);
    assert.equal(lastSingle1.sid, 'integ-s1');
    assert.equal(lastSingle1.payload.mediaItems.length, 2);
    assert.equal(lastSingle1.payload.mediaItems[0].mimetype, 'image/png');
    assert.equal(lastSingle1.payload.mediaItems[1].mimetype, 'application/pdf');
    assert.equal(lastSingle1.payload.caption, 'Berkas hasil pemeriksaan');
    assert.equal(lastSingle1.payload.sendMediaAsHd, true);
    assert.equal(Boolean(lastSingle1.payload.sendMediaAsDocument), false);
    assert.equal(Boolean(lastSingle1.payload.isViewOnce), false);

    // 2. Offline session with forceQueue='true' as multipart form field
    const fdOffline = new FormData();
    fdOffline.append('to', '6281234567891');
    fdOffline.append('forceQueue', 'true');
    fdOffline.append('location', JSON.stringify({ latitude: -0.6258, longitude: 100.1204, name: 'RSUD Pariaman' }));
    fdOffline.append(
      'poll',
      JSON.stringify({ title: 'Konfirmasi kontrol?', options: ['Pagi', 'Siang'], allowMultipleAnswers: true })
    );

    const resOffline = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'X-API-Key': 'integ-offline-key' },
      body: fdOffline,
    });
    const jsonOffline = await resOffline.json();
    assert.equal(resOffline.status, 202);
    assert.equal(jsonOffline.success, true);
    const lastSingle2 = capturedSingleEnqueues.at(-1);
    assert.equal(lastSingle2.payload.location.name, 'RSUD Pariaman');
    assert.equal(lastSingle2.payload.poll.allowMultipleAnswers, true);

    // Invalid JSON field inside multipart returns 400
    const fdBadJson = new FormData();
    fdBadJson.append('to', '6281234567891');
    fdBadJson.append('poll', '{invalid-json');
    const resBadJson = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'X-API-Key': 'integ-s1-key' },
      body: fdBadJson,
    });
    assert.equal(resBadJson.status, 400);

    // 3. Base64 JSON with auto-MIME inference (data URI prefix + filename extension)
    const resBase64Auto = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'integ-s1-key',
      },
      body: JSON.stringify({
        to: '6281234567892',
        mediaItems: [
          {
            mediaBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
            filename: 'auto-from-uri',
          },
          {
            mediaBase64: TINY_PDF_BUF.toString('base64'),
            filename: 'auto-from-ext.pdf',
          },
        ],
        sendMediaAsDocument: 'false',
      }),
    });
    const jsonBase64Auto = await resBase64Auto.json();
    assert.equal(resBase64Auto.status, 202);
    assert.equal(jsonBase64Auto.data.mediaCount, 2);
    const lastSingle3 = capturedSingleEnqueues.at(-1);
    assert.equal(lastSingle3.payload.mediaItems[0].mimetype, 'image/png');
    assert.equal(lastSingle3.payload.mediaItems[1].mimetype, 'application/pdf');
    assert.equal(Boolean(lastSingle3.payload.sendMediaAsDocument), false);

    // 4. Multipart bulk send (/api/messages/send-bulk) with binary attachment & recipients JSON string
    const fdBulk = new FormData();
    fdBulk.append('recipients', JSON.stringify(['6281111111111', '6282222222222']));
    fdBulk.append('caption', 'Surat edaran bersama');
    fdBulk.append('sendMediaAsDocument', 'true');
    fdBulk.append('file', new Blob([TINY_PDF_BUF], { type: 'application/pdf' }), 'edaran.pdf');

    const resBulk = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'X-API-Key': 'integ-s1-key' },
      body: fdBulk,
    });
    const jsonBulk = await resBulk.json();
    assert.equal(resBulk.status, 202);
    assert.equal(jsonBulk.success, true);
    assert.equal(jsonBulk.data.queuedCount, 2);
    const lastBulk = capturedBulkEnqueues.at(-1);
    assert.equal(lastBulk.payloads.length, 2);
    assert.equal(lastBulk.payloads[0].mediaItems[0].mimetype, 'application/pdf');
    assert.equal(lastBulk.payloads[0].sendMediaAsDocument, true);
    assert.equal(lastBulk.payloads[0].mediaRef, lastBulk.payloads[1].mediaRef);

    // 5. Security: disguised MZ executable & HTML spoof rejected without leaving orphan files
    const mediaFilesBeforeBad = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : [];
    const fdEvil = new FormData();
    fdEvil.append('to', '6281234567890');
    fdEvil.append('file', new Blob([Buffer.from('MZ\x90\x00\x03\x00')], { type: 'image/png' }), 'evil.png');
    const resEvil = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'X-API-Key': 'integ-s1-key' },
      body: fdEvil,
    });
    assert.equal(resEvil.status, 400);
    const mediaFilesAfterBad = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : [];
    assert.deepEqual(mediaFilesAfterBad, mediaFilesBeforeBad, 'No orphan media file should remain on rejected upload');

    // Oversized multipart payload (> 45MB) returns HTTP 413
    const hugeBuf = Buffer.alloc(46 * 1024 * 1024, 65);
    const fdHuge = new FormData();
    fdHuge.append('to', '6281234567890');
    fdHuge.append('file', new Blob([hugeBuf], { type: 'application/pdf' }), 'huge.pdf');
    const resHuge = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'X-API-Key': 'integ-s1-key' },
      body: fdHuge,
    });
    assert.equal(resHuge.status, 413);

    // 6. OpenAPI & Postman spec verify multipart + BulkSendRequest schemas
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    const openApiRes = await fetch(`${baseUrl}/api/docs/openapi.json`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(openApiRes.status, 200);
    const spec = await openApiRes.json();

    assert.ok(spec.paths['/api/messages/send'].post.requestBody.content['multipart/form-data']);
    assert.ok(spec.paths['/api/messages/send'].post.requestBody.content['application/json']);
    assert.ok(spec.paths['/api/messages/send-bulk'].post.requestBody.content['multipart/form-data']);
    assert.ok(spec.components.schemas.BulkSendRequest.properties.mediaItems);
    assert.ok(spec.components.schemas.BulkSendRequest.properties.location);
    assert.ok(spec.components.schemas.BulkSendRequest.properties.poll);
    assert.ok(spec.components.schemas.BulkSendRequest.properties.contact);
    assert.ok(spec.components.schemas.BulkSendRequest.properties.event);

    const postmanRes = await fetch(`${baseUrl}/api/docs/postman.json`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(postmanRes.status, 200);
    const postman = await postmanRes.json();
    assert.ok(Array.isArray(postman.item) && postman.item.length > 0);

    // 7. Frontend Integration Explorer & Tester UI contracts
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const apiJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'api.js'), 'utf8');
    const integJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'integration.js'), 'utf8');
    const snippetsJsPath = path.join(__dirname, '..', 'public', 'js', 'modules', 'codeSnippets.js');
    const snippetsJsSrc = fs.readFileSync(snippetsJsPath, 'utf8');

    for (const reqId of [
      'integContentTypeTray',
      'integApiTesterForm',
      'integFileModeSelect',
      'integTestFileInput',
      'apiSnippetTablist',
      'tabSnippetCurl',
      'tabSnippetNode',
      'tabSnippetPhp',
      'tabSnippetPython',
      'tabSnippetGo',
      'tabSnippetJava',
      'tabSnippetRuby',
      'tabSnippetDotnet',
      'tabSnippetDart',
      'tabSnippetRust',
      'tabSnippetKotlin',
      'tabSnippetSwift',
      'tabSnippetPowerShell',
      'apiSnippetRuntimeHint',
      'apiSnippetContentTypeBadge',
      'btnIntegPickMap',
      'btnIntegPickContact',
    ]) {
      assert.ok(html.includes(`id="${reqId}"`), `Missing #${reqId} in public/index.html`);
    }
    assert.equal(html.includes('\u2014'), false, 'public/index.html must not contain em-dash');
    assert.equal(integJs.includes('\u2014'), false, 'integration.js must not contain em-dash');
    assert.equal(snippetsJsSrc.includes('\u2014'), false, 'codeSnippets.js must not contain em-dash');
    assert.equal(/text-\[10px\]/.test(integJs), false, 'integration.js must not use text-[10px]');
    assert.ok(apiJs.includes('options.body instanceof FormData'), 'apiFetch must guard Content-Type for FormData');
    assert.ok(integJs.includes('openInteractiveMapPicker'));
    assert.ok(integJs.includes('openVcardContactPicker'));
    assert.ok(integJs.includes('OPENAPI_SEND_PRESETS'));
    assert.ok(integJs.includes('resolveOpenApiSchema'));
    assert.ok(integJs.includes('generateApiCodeSnippet'));

    // 8. Verify all 13 language snippet generators across JSON & Multipart modes
    const snippetsMod = await import(pathToFileURL(snippetsJsPath).href);
    assert.equal(snippetsMod.SNIPPET_LANGUAGES.length, 13);
    const jsonSpec = {
      isMultipart: false,
      bodyObj: {
        to: '6281234567890',
        message: 'Halo "RSUD" $(test) \\ line1\nline2 `code` #{ruby}',
        poll: { title: 'Survei', options: ['Puas', 'Cukup'], allowMultipleAnswers: false },
      },
    };
    const multiSpecSingle = {
      isMultipart: true,
      multipartFields: { to: '6281234567890', caption: "Dokumen 'Pasien' $ok", forceQueue: 'true' },
      snippetFiles: [{ name: 'hasil-lab.pdf', type: 'application/pdf' }],
    };
    const multiSpecDual = {
      isMultipart: true,
      multipartFields: { to: '6281234567890', sendMediaAsDocument: 'true' },
      snippetFiles: [
        { name: 'halaman-1.png', type: 'image/png' },
        { name: 'halaman-2.png', type: 'image/png' },
      ],
    };
    for (const langMeta of snippetsMod.SNIPPET_LANGUAGES) {
      assert.ok(html.includes(`id="${langMeta.tabId}"`), `Missing DOM tab #${langMeta.tabId}`);
      assert.ok(html.includes(`data-snippet-lang="${langMeta.id}"`), `Missing data-snippet-lang="${langMeta.id}"`);
      const outJson = snippetsMod.generateApiCodeSnippet({
        lang: langMeta.id,
        origin: 'http://localhost:3000',
        apiKey: 'sess_key_123',
        spec: jsonSpec,
      });
      assert.ok(outJson.code.includes('http://localhost:3000/api/messages/send'), `${langMeta.id} JSON missing endpoint URL`);
      assert.ok(outJson.code.includes('sess_key_123'), `${langMeta.id} JSON missing API key`);
      assert.ok(outJson.code.includes('6281234567890'), `${langMeta.id} JSON missing target`);

      const outMultiSingle = snippetsMod.generateApiCodeSnippet({
        lang: langMeta.id,
        origin: 'http://localhost:3000',
        apiKey: 'sess_key_123',
        spec: multiSpecSingle,
      });
      assert.ok(outMultiSingle.code.includes('hasil-lab.pdf'), `${langMeta.id} multipart missing single filename`);
      assert.ok(outMultiSingle.code.includes('X-API-Key'), `${langMeta.id} multipart missing X-API-Key`);

      const outMultiDual = snippetsMod.generateApiCodeSnippet({
        lang: langMeta.id,
        origin: 'http://localhost:3000',
        apiKey: 'sess_key_123',
        spec: multiSpecDual,
      });
      assert.ok(outMultiDual.code.includes('files'), `${langMeta.id} multi-file multipart should use field "files"`);
      assert.ok(outMultiDual.code.includes('halaman-2.png'), `${langMeta.id} multi-file multipart missing second file`);
    }
  } finally {
    QueueService.enqueue = originalEnqueue;
    QueueService.enqueueBulk = originalEnqueueBulk;
    SessionManager.clients.delete('integ-s1');
    SessionManager.states.delete('integ-s1');
    SessionManager.clients.delete('integ-offline');
    SessionManager.states.delete('integ-offline');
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
