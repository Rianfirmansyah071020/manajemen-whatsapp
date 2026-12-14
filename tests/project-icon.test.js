const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
if (process.env.REDIS_ENABLED === undefined) process.env.REDIS_ENABLED = 'false';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');

function readPngDimensions(buf) {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(pngSig), 'File must start with valid PNG signature');
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', 'PNG must begin with IHDR chunk');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    colorType: buf[25],
  };
}

test('Project icon assets, web manifest, favicon links, and brand marks are properly configured and served', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const publicDir = path.join(rootDir, 'public');

  const expectedPngs = [
    { rel: 'images/project-icon.png', width: 256, height: 256, expectAlpha: true },
    { rel: 'images/favicon-32x32.png', width: 32, height: 32, expectAlpha: true },
    { rel: 'images/favicon-16x16.png', width: 16, height: 16, expectAlpha: true },
    { rel: 'images/apple-touch-icon.png', width: 180, height: 180, expectAlpha: false },
    { rel: 'images/icon-192.png', width: 192, height: 192, expectAlpha: true },
    { rel: 'images/icon-512.png', width: 512, height: 512, expectAlpha: true },
  ];

  for (const item of expectedPngs) {
    const full = path.join(publicDir, item.rel);
    assert.ok(fs.existsSync(full), `Missing icon asset public/${item.rel}`);
    const dims = readPngDimensions(fs.readFileSync(full));
    assert.equal(dims.width, item.width, `Unexpected width for ${item.rel}`);
    assert.equal(dims.height, item.height, `Unexpected height for ${item.rel}`);
    if (item.expectAlpha) {
      assert.equal(dims.colorType, 6, `${item.rel} should be RGBA PNG`);
    } else {
      assert.equal(dims.colorType, 2, `${item.rel} should be opaque RGB PNG`);
    }
  }

  const icoBuf = fs.readFileSync(path.join(publicDir, 'favicon.ico'));
  assert.equal(icoBuf.readUInt16LE(0), 0, 'ICO reserved field must be 0');
  assert.equal(icoBuf.readUInt16LE(2), 1, 'ICO type field must be 1');
  assert.ok(icoBuf.readUInt16LE(4) >= 3, 'favicon.ico must bundle multiple icon resolutions');

  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'wa-multi-gateway');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const iconEntry of manifest.icons) {
    const targetPath = path.join(publicDir, iconEntry.src.replace(/^\//, ''));
    assert.ok(fs.existsSync(targetPath), `Manifest icon exists: ${iconEntry.src}`);
  }

  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  assert.equal(html.includes('data:image/svg+xml'), false, 'Old inline SVG WA favicon should be replaced');
  for (const ref of [
    'href="/favicon.ico"',
    'href="/images/favicon-32x32.png"',
    'href="/images/favicon-16x16.png"',
    'href="/images/apple-touch-icon.png"',
    'href="/manifest.webmanifest"',
  ]) {
    assert.ok(html.includes(ref), `index.html includes ${ref}`);
  }

  const iconMatches = html.match(/src="\/images\/project-icon\.png"/g) || [];
  assert.equal(
    iconMatches.length,
    4,
    'project-icon.png should replace all 4 brand icon slots (header, mobile drawer, footer, sidebar)'
  );

  // Verify live HTTP static serving of all new assets
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-project-icon-'));
  const dbPath = path.join(tmpDir, 'icon.db');
  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const endpoints = [
      { url: '/favicon.ico', typeRe: /icon|ico/i },
      { url: '/manifest.webmanifest', typeRe: /manifest|json/i },
      { url: '/images/project-icon.png', typeRe: /image\/png/i },
      { url: '/images/favicon-32x32.png', typeRe: /image\/png/i },
      { url: '/images/favicon-16x16.png', typeRe: /image\/png/i },
      { url: '/images/apple-touch-icon.png', typeRe: /image\/png/i },
      { url: '/images/icon-192.png', typeRe: /image\/png/i },
      { url: '/images/icon-512.png', typeRe: /image\/png/i },
    ];
    for (const ep of endpoints) {
      const res = await fetch(`${baseUrl}${ep.url}`);
      assert.equal(res.status, 200, `${ep.url} should serve HTTP 200`);
      assert.match(res.headers.get('content-type') || '', ep.typeRe, `${ep.url} Content-Type`);
      const bytes = await res.arrayBuffer();
      assert.ok(bytes.byteLength > 0, `${ep.url} body should be non-empty`);
    }
  } finally {
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
