const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'rich-composer-master-key';
process.env.AUTH_TOKEN_SECRET = 'rich-composer-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');
const richPayload = require('../src/utils/richPayload');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('Adaptive Rich Payload Utils: GPS bounds, Poll dedup, vCard builder & Event chronology', () => {
  const emptyLoc = richPayload.normalizeLocationPayload({ latitude: '', longitude: '' });
  assert.equal(emptyLoc.error, undefined);
  assert.equal(emptyLoc.value, null);

  const badBoundsLoc = richPayload.normalizeLocationPayload({ latitude: 95.1, longitude: 100.12 });
  assert.ok(badBoundsLoc.error);

  const goodLoc = richPayload.normalizeLocationPayload({
    latitude: '-0.6258',
    longitude: '100.1204',
    name: '  RSUD Pariaman  ',
    address: '  Jl. Prof. M. Yamin SH No. 5 \n Pariaman ',
  });
  assert.equal(goodLoc.error, undefined);
  assert.deepEqual(goodLoc.value, {
    latitude: -0.6258,
    longitude: 100.1204,
    name: 'RSUD Pariaman',
    address: 'Jl. Prof. M. Yamin SH No. 5 Pariaman',
  });

  const pollRes = richPayload.normalizePollPayload({
    title: 'Pilih Poli',
    options: ['Pagi', 'Pagi', '  ', 'Siang', 'Sore'],
    allowMultipleAnswers: true,
  });
  assert.equal(pollRes.error, undefined);
  assert.deepEqual(pollRes.value, {
    title: 'Pilih Poli',
    options: ['Pagi', 'Siang', 'Sore'],
    allowMultipleAnswers: true,
  });

  const badPoll = richPayload.normalizePollPayload({ title: 'Satu', options: ['Opsi A', 'Opsi A'] });
  assert.ok(badPoll.error);

  const contactRes = richPayload.normalizeContactPayload({
    name: 'CS IGD\nFake',
    phone: '0812-3456-7890',
    org: 'RSUD Pariaman',
    email: 'igd@rsud.local',
  });
  assert.equal(contactRes.error, undefined);
  const vcard = richPayload.buildVcardText(contactRes.value);
  assert.ok(vcard.includes('BEGIN:VCARD'));
  assert.ok(vcard.includes('FN:CS IGD Fake'));
  assert.ok(vcard.includes('ORG:RSUD Pariaman'));
  assert.ok(vcard.includes('EMAIL;TYPE=INTERNET:igd@rsud.local'));
  assert.ok(vcard.includes('waid=6281234567890:+6281234567890'));

  const badEvent = richPayload.normalizeEventPayload({
    name: 'Rapat',
    startTime: '2026-12-10T10:00:00+07:00',
    endTime: '2026-12-10T09:00:00+07:00',
  });
  assert.ok(badEvent.error);
});

test('Adaptive Composer Backend: Permissions-Policy geolocation=(self), Bulk vCard & Schedule/Campaign rich payloads', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-rich-composer-'));
  const dbPath = path.join(tmpDir, 'app.db');
  const { server, io } = createApp({ dbPath });
  const origSender = QueueService.sender;
  const dispatchedJobs = [];
  QueueService.setSender(async (sid, payload) => {
    dispatchedJobs.push({ sid, payload });
    return { waMessageId: `wa-rich-${dispatchedJobs.length}` };
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const dashRes = await fetch(`${baseUrl}/dashboard`);
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.headers.get('permissions-policy'), 'camera=(), microphone=(self), geolocation=(self)');

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookie(loginRes.headers.get('set-cookie'));

    db.setGatewaySettings({ queue_min_delay_ms: '0', queue_max_delay_ms: '0' });
    db.createSession({
      session_id: 'rsud-utama',
      account_name: 'RSUD Utama',
      api_key: 'rich-sess-key',
      status: 'connected',
      daily_limit: 500,
    });

    const badLocRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        session_id: 'rsud-utama',
        to: '6281111111111',
        forceQueue: true,
        location: { latitude: 120, longitude: 100 },
      }),
    });
    assert.equal(badLocRes.status, 400);

    const goodLocRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        session_id: 'rsud-utama',
        to: '6281111111111',
        forceQueue: true,
        location: {
          latitude: -0.6258,
          longitude: 100.1204,
          name: 'IGD RSUD Pariaman',
          address: 'Jl. Prof. M. Yamin SH No. 5',
        },
      }),
    });
    assert.equal(goodLocRes.status, 202);
    const goodLocJson = await goodLocRes.json();
    const locLog = db.getMessageLogById(goodLocJson.data.logId);
    assert.equal(locLog.message_type, 'location');
    assert.ok(locLog.content.includes('IGD RSUD Pariaman'));
    assert.ok(locLog.content.includes('Jl. Prof. M. Yamin SH No. 5'));

    const bulkVcardRes = await fetch(`${baseUrl}/api/messages/send-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        session_id: 'rsud-utama',
        forceQueue: true,
        bypassQuietHours: true,
        simulateTyping: false,
        delayMs: 0,
        recipients: ['6281222222221', '6281222222222'],
        contact: {
          name: 'Loket Antrean',
          phone: '081234567890',
          org: 'RSUD Pariaman',
        },
      }),
    });
    assert.equal(bulkVcardRes.status, 202);
    const bulkJson = await bulkVcardRes.json();
    assert.equal(bulkJson.data.queuedCount, 2);
    const bulkLog = db.getMessageLogById(bulkJson.data.jobs[0].logId);
    assert.equal(bulkLog.message_type, 'vcard');
    assert.equal(bulkLog.content, '[Kontak: Loket Antrean]');
    for (let i = 0; i < 20; i += 1) {
      if (dispatchedJobs.some((j) => j.payload?.contact?.name === 'Loket Antrean')) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const vcardJob = dispatchedJobs.find((j) => j.payload?.contact?.name === 'Loket Antrean');
    assert.ok(vcardJob, 'Bulk vCard contact job should be dispatched with contact payload');
    assert.equal(vcardJob.payload.contact.phone, '6281234567890');
    assert.equal(vcardJob.payload.contact.org, 'RSUD Pariaman');

    const schedLocRes = await fetch(`${baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        session_id: 'rsud-utama',
        to: '6281333333333',
        scheduled_at: '2027-01-15T09:00:00+07:00',
        location: {
          latitude: -0.6258,
          longitude: 100.1204,
          name: 'Poliklinik',
          address: 'Gedung Rawat Jalan Lt. 1',
        },
      }),
    });
    assert.equal(schedLocRes.status, 201);
    const schedLocJson = await schedLocRes.json();
    assert.equal(schedLocJson.data.message_type, 'location');
    assert.equal(schedLocJson.data.send_options.location.address, 'Gedung Rawat Jalan Lt. 1');

    const campVcardRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        session_id: 'rsud-utama',
        title: 'Sebar Kontak IGD',
        scheduled_at: '2027-01-16T08:00:00+07:00',
        target_mode: 'csv',
        static_targets: [{ to: '6281444444444', nama: 'Pasien A' }],
        contact: {
          name: 'IGD 24 Jam',
          phone: '628111999888',
          org: 'RSUD Pariaman',
        },
      }),
    });
    assert.equal(campVcardRes.status, 201);
    const campJson = await campVcardRes.json();
    assert.equal(campJson.data.send_options.contact.name, 'IGD 24 Jam');
    assert.equal(campJson.data.send_options.contact.org, 'RSUD Pariaman');
  } finally {
    QueueService.setSender(origSender);
    QueueService.removeSessionQueue('rsud-utama');
    await QueueService.shutdown();
    await new Promise((resolve) => io.close(() => server.close(resolve)));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Adaptive Composer Frontend: GPS URL parser, media kind detector & DOM/CSS contracts', () => {
  const rootDir = path.resolve(__dirname, '..');
  const richSrc = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'rich-composer.js'), 'utf8');
  const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const builtCss = fs.readFileSync(path.join(rootDir, 'public', 'vendor', 'tailwind.min.css'), 'utf8');

  const sanitizedForVm = richSrc
    .replace(/^\s*import[\s\S]*?from\s+['"][^'"]+['"];\s*/gm, '')
    .replace(/\bexport\s+(?=function|const|let|async)/g, '');
  const sandbox = {
    window: { GwUtils: { escapeHtml: (s) => String(s ?? '') } },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: {},
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    RegExp,
    JSON,
    decodeURIComponent,
    CustomEvent: function CustomEvent() {},
    byId: () => null,
    openModal: () => {},
    closeModal: () => {},
    refreshIcons: () => {},
    showToast: () => {},
    apiFetch: async () => ({}),
  };
  vm.runInNewContext(sanitizedForVm, sandbox);

  const { parseLocationTextInput, inferMediaKinds, isRichNonTextMode } = sandbox;
  const clone = (v) => (v ? JSON.parse(JSON.stringify(v)) : v);
  assert.deepEqual(clone(parseLocationTextInput('https://www.google.com/maps/@-0.6258,100.1204,17z')), {
    latitude: -0.6258,
    longitude: 100.1204,
  });
  assert.deepEqual(clone(parseLocationTextInput('https://maps.google.com/?q=-0.625812,100.120456')), {
    latitude: -0.625812,
    longitude: 100.120456,
  });
  assert.deepEqual(clone(parseLocationTextInput('geo:-0.6258,100.1204')), {
    latitude: -0.6258,
    longitude: 100.1204,
  });
  assert.deepEqual(clone(parseLocationTextInput('-0.6258, 100.1204')), {
    latitude: -0.6258,
    longitude: 100.1204,
  });
  assert.equal(parseLocationTextInput('-95.0, 100.1204'), null);

  const audioKinds = inferMediaKinds({ mode: 'file', uploadedFiles: [{ mimetype: 'audio/ogg' }] });
  assert.equal(audioKinds.hasAudio, true);
  assert.equal(audioKinds.hasImage, false);

  const urlVideoKinds = inferMediaKinds({ mode: 'url', urlsText: 'https://rsud.local/demo.mp4?v=1' });
  assert.equal(urlVideoKinds.hasVideo, true);
  assert.equal(isRichNonTextMode('location'), true);
  assert.equal(isRichNonTextMode('text'), false);

  assert.ok(builtCss.includes('.app-content-type-pill'));
  for (const id of [
    'singleContentPillTray',
    'singleMessageComposerWrap',
    'singleLocAddress',
    'btnSingleUseGps',
    'singlePreviewRichCard',
    'bulkContentPillTray',
    'bulkContactBox',
    'campContentPillTray',
    'campLocationBox',
    'schedContentPillTray',
    'schedLocationBox',
    'inboxRichModal',
    'vcardPickerModal',
    'btnInboxSendLocation',
    'btnInboxSendContact',
    'btnInboxSendPoll',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing adaptive UI element #${id}`);
  }
});
