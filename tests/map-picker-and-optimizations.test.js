const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'map-opt-master-key';
process.env.AUTH_TOKEN_SECRET = 'map-opt-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const WebhookService = require('../src/services/WebhookService');
const geoController = require('../src/controllers/geoController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('Map Picker Geo Proxy, Tile Cache, Media URL Probe & Vendor Leaflet Assets', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-map-opt-'));
  const dbPath = path.join(tmpDir, 'map.db');
  const geoCacheDir = path.join(tmpDir, 'geo_cache');
  const prevGeoCacheDir = process.env.GEO_CACHE_DIR;
  process.env.GEO_CACHE_DIR = geoCacheDir;
  geoController.resetGeoCaches();

  const { server, io } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const origValidateUrl = WebhookService.validateResolvedUrl;
  const origGlobalFetch = global.fetch;

  try {
    // 1. Local Leaflet assets served from self + CSP script-src 'self' preserved
    const dashRes = await origGlobalFetch(`${baseUrl}/dashboard`);
    assert.equal(dashRes.status, 200);
    const csp = dashRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"));

    const leafletJsRes = await origGlobalFetch(`${baseUrl}/vendor/leaflet/leaflet.js`);
    assert.equal(leafletJsRes.status, 200);
    const leafletCssRes = await origGlobalFetch(`${baseUrl}/vendor/leaflet/leaflet.css`);
    assert.equal(leafletCssRes.status, 200);
    const leafletIconRes = await origGlobalFetch(`${baseUrl}/vendor/leaflet/images/marker-icon.png`);
    assert.equal(leafletIconRes.status, 200);

    // 2. Tile route rejects unauthenticated access & invalid coordinates
    const unauthTile = await origGlobalFetch(`${baseUrl}/geo-tiles/15/25496/16443.png`);
    assert.equal(unauthTile.status, 401);

    const loginRes = await origGlobalFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookie(loginRes.headers.get('set-cookie'));

    const badZoomTile = await origGlobalFetch(`${baseUrl}/geo-tiles/25/0/0.png`, {
      headers: { Cookie: cookie },
    });
    assert.equal(badZoomTile.status, 400);

    const outOfRangeTile = await origGlobalFetch(`${baseUrl}/geo-tiles/2/99/0.png`, {
      headers: { Cookie: cookie },
    });
    assert.equal(outOfRangeTile.status, 400);

    // 3. Tile download -> disk cache MISS then HIT
    const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    let upstreamTileCalls = 0;
    let searchMode = 'ok';
    geoController.setFetchImpl(async (targetUrl) => {
      const u = String(targetUrl);
      if (u.includes('tile.openstreetmap.org')) {
        upstreamTileCalls += 1;
        return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      if (u.includes('/search')) {
        if (searchMode === 'offline') throw new Error('network unreachable');
        return new Response(
          JSON.stringify([
            {
              lat: '-0.6258',
              lon: '100.1204',
              name: 'RSUD Pariaman',
              display_name: 'RSUD Pariaman, Jl. Prof. M. Yamin SH, Pariaman',
              type: 'hospital',
              address: {
                hospital: 'RSUD Pariaman',
                road: 'Jl. Prof. M. Yamin SH',
                city: 'Pariaman',
                state: 'Sumatera Barat',
              },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('/reverse')) {
        return new Response(
          JSON.stringify({
            name: 'Poli Rawat Jalan',
            display_name: 'Poli Rawat Jalan, Jl. Prof. M. Yamin SH, Pariaman',
            address: {
              road: 'Jl. Prof. M. Yamin SH',
              village: 'Kampung Baru',
              city: 'Pariaman',
              state: 'Sumatera Barat',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(null, { status: 404 });
    });

    const firstTile = await origGlobalFetch(`${baseUrl}/geo-tiles/15/25496/16443.png`, {
      headers: { Cookie: cookie },
    });
    assert.equal(firstTile.status, 200);
    assert.equal(firstTile.headers.get('x-geo-cache'), 'MISS');
    assert.equal(upstreamTileCalls, 1);

    const secondTile = await origGlobalFetch(`${baseUrl}/geo-tiles/15/25496/16443.png`, {
      headers: { Cookie: cookie },
    });
    assert.equal(secondTile.status, 200);
    assert.equal(secondTile.headers.get('x-geo-cache'), 'HIT');
    assert.equal(upstreamTileCalls, 1);

    // 4. Geo search, reverse geocode & graceful offline mode
    const searchRes = await origGlobalFetch(`${baseUrl}/api/geo/search?q=RSUD%20Pariaman`, {
      headers: { Cookie: cookie },
    });
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.data[0].name, 'RSUD Pariaman');
    assert.equal(searchJson.data[0].latitude, -0.6258);

    searchMode = 'offline';
    const offlineSearchRes = await origGlobalFetch(`${baseUrl}/api/geo/search?q=Pasar%20Baru`, {
      headers: { Cookie: cookie },
    });
    assert.equal(offlineSearchRes.status, 200);
    const offlineJson = await offlineSearchRes.json();
    assert.equal(offlineJson.offline, true);
    assert.deepEqual(offlineJson.data, []);

    const badRevRes = await origGlobalFetch(`${baseUrl}/api/geo/reverse?lat=95&lng=100`, {
      headers: { Cookie: cookie },
    });
    assert.equal(badRevRes.status, 400);

    const revRes = await origGlobalFetch(`${baseUrl}/api/geo/reverse?lat=-0.6258&lng=100.1204`, {
      headers: { Cookie: cookie },
    });
    assert.equal(revRes.status, 200);
    const revJson = await revRes.json();
    assert.equal(revJson.data.name, 'Poli Rawat Jalan');
    assert.ok(revJson.data.address.includes('Jl. Prof. M. Yamin SH'));

    // 5. Probe Media URL blocks SSRF & detects MIME cleanly
    const ssrfProbe = await origGlobalFetch(`${baseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data' }),
    });
    assert.equal(ssrfProbe.status, 400);

    WebhookService.validateResolvedUrl = async () => ({ ok: true });
    global.fetch = async (url, init) => {
      if (String(url).startsWith('https://media.example.org/voice-stream')) {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Type': 'audio/ogg; codecs=opus', 'Content-Length': '24576' },
        });
      }
      return origGlobalFetch(url, init);
    };

    const audioProbe = await origGlobalFetch(`${baseUrl}/api/messages/probe-media-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ url: 'https://media.example.org/voice-stream' }),
    });
    assert.equal(audioProbe.status, 200);
    const probeJson = await audioProbe.json();
    assert.equal(probeJson.data.reachable, true);
    assert.equal(probeJson.data.mediaKind, 'audio');
    assert.equal(probeJson.data.contentType, 'audio/ogg');
    assert.equal(probeJson.data.contentLength, 24576);
  } finally {
    global.fetch = origGlobalFetch;
    WebhookService.validateResolvedUrl = origValidateUrl;
    geoController.setFetchImpl(null);
    geoController.resetGeoCaches();
    if (prevGeoCacheDir === undefined) delete process.env.GEO_CACHE_DIR;
    else process.env.GEO_CACHE_DIR = prevGeoCacheDir;
    await QueueService.shutdown();
    await new Promise((resolve) => io.close(() => server.close(resolve)));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend Contracts: Map Picker Modal & Cross-Content Optimization UI Elements & CSS Classes', () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const builtCss = fs.readFileSync(path.join(rootDir, 'public', 'vendor', 'tailwind.min.css'), 'utf8');

  assert.ok(html.includes('/vendor/leaflet/leaflet.css'));
  assert.ok(html.includes('/vendor/leaflet/leaflet.js'));
  assert.ok(builtCss.includes('.app-map-canvas'));
  assert.ok(builtCss.includes('.app-format-toolbar'));
  assert.ok(builtCss.includes('.app-dropzone'));

  for (const id of [
    'mapPickerModal',
    'mapPickerCanvas',
    'mapPickerSearchInput',
    'btnMapPickerConfirm',
    'btnSingleOpenMap',
    'btnBulkOpenMap',
    'btnCampOpenMap',
    'btnSchedOpenMap',
    'btnInboxOpenMap',
    'singleFormatToolbar',
    'bulkFormatToolbar',
    'campFormatToolbar',
    'singleFileDropzone',
    'bulkFileDropzone',
    'singleAutoCompressCheck',
    'btnSingleRecordVoice',
    'btnBulkRecordVoice',
    'btnSingleProbeMediaUrl',
    'singleUrlCardsPreview',
    'singlePollPresetsTray',
    'singleContactPresetsTray',
    'btnCheckSingleVcardWa',
    'singleEventDurationNote',
    'btnSingleEventMap',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing map/optimization element #${id}`);
  }
});
