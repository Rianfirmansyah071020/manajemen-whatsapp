const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const puppeteer = require('puppeteer');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'qr-lan-master-key';
process.env.AUTH_TOKEN_SECRET = 'qr-lan-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';
process.env.CORS_ORIGIN = '*';
process.env.COOKIE_SECURE = 'false';

const db = require('../src/config/db');
const { createApp } = require('../src/app');
const SessionManager = require('../src/services/SessionManager');
const QueueService = require('../src/services/QueueService');
const { WwebjsDriver, resolveExecutablePath, attachLoginRedirectWorkaround } = require('../src/services/drivers/WwebjsDriver');
const { loginLimiter } = require('../src/controllers/authController');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return String(setCookieHeader).split(';')[0].trim();
}

test('WwebjsDriver: default authTimeoutMs 45000 & /login/ redirect + DOM QR fallback', async () => {
  const prevAuthTimeout = process.env.WWEBJS_AUTH_TIMEOUT_MS;
  delete process.env.WWEBJS_AUTH_TIMEOUT_MS;
  try {
    const drv = new WwebjsDriver();
    const defaultClient = drv.createClient({ sessionId: 'drv-default', dataPath: os.tmpdir() });
    assert.equal(defaultClient.options.authTimeoutMs, 45000);
  } finally {
    if (prevAuthTimeout !== undefined) process.env.WWEBJS_AUTH_TIMEOUT_MS = prevAuthTimeout;
  }

  // Tier 1: goto lands on /login/ -> deletes wa_ul cookie and reloads main URL
  {
    const deletedCookies = [];
    let currentUrl = '';
    let gotoCount = 0;
    const mockPage = {
      url: () => currentUrl,
      isClosed: () => false,
      createCDPSession: async () => ({
        send: async (method, params) => {
          if (method === 'Network.deleteCookies') deletedCookies.push(params);
        },
        detach: async () => {},
      }),
      goto: async (url) => {
        gotoCount += 1;
        currentUrl = gotoCount === 1 ? 'https://web.whatsapp.com/login/' : url;
        return { status: () => 200 };
      },
    };
    const mockClient = new EventEmitter();
    mockClient.pupPage = mockPage;
    mockClient.authStrategy = { afterBrowserInitialized: async () => {} };
    mockClient.inject = async () => 'native-inject';
    mockClient.destroy = async () => {};

    attachLoginRedirectWorkaround(mockClient, 10000);
    await mockClient.authStrategy.afterBrowserInitialized();
    await mockPage.goto('https://web.whatsapp.com/', { waitUntil: 'load' });
    assert.equal(gotoCount, 2);
    assert.equal(currentUrl, 'https://web.whatsapp.com/');
    assert.ok(deletedCookies.some((c) => c.name === 'wa_ul' && c.domain === '.web.whatsapp.com'));
    assert.ok(deletedCookies.some((c) => c.name === 'wa_ul' && c.domain === '.whatsapp.com'));
  }

  // Tier 2: still stuck on /login/ with WAWebSocketModel null -> extracts QR directly instead of throwing
  {
    const exposedFns = {};
    let origInjectCalled = false;
    const mockPage = {
      url: () => 'https://web.whatsapp.com/login/',
      isClosed: () => false,
      exposeFunction: async (name, fn) => {
        exposedFns[name] = fn;
      },
      waitForFunction: async () => true,
      evaluate: async (fn) => {
        const src = fn.toString();
        if (src.includes('WAWebSocketModel')) {
          return false;
        }
        // Trigger exposed callback with WhatsApp linked_devices URL payload
        await exposedFns.__waGwOnLoginQr('https://wa.me/settings/linked_devices#2@testref,k1,k2,adv,1');
        return undefined;
      },
    };
    const mockClient = new EventEmitter();
    mockClient.pupPage = mockPage;
    mockClient.authStrategy = { afterBrowserInitialized: async () => {} };
    mockClient.inject = async () => {
      origInjectCalled = true;
      throw new Error('Waiting failed: 30000ms exceeded');
    };
    mockClient.destroy = async () => {};

    const qrs = [];
    mockClient.on('qr', (q) => qrs.push(q));

    attachLoginRedirectWorkaround(mockClient, 10000);
    await mockClient.inject();
    assert.equal(origInjectCalled, false);
    assert.deepEqual(qrs, ['2@testref,k1,k2,adv,1']);
  }
});

test('SessionManager.startSession bounds hung prevLaunch teardown & /qr endpoint recovers stale connecting state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-qr-rec-'));
  const dbPath = path.join(tmpDir, 'qr.db');
  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const origStart = SessionManager.startSession.bind(SessionManager);
  const origCreate = SessionManager._createWhatsAppClient.bind(SessionManager);

  try {
    // 1. Verify startSession destroys stuck client first and never blocks for full 20s prevLaunch
    db.createSession({
      session_id: 's-stuck-prev',
      account_name: 'Stuck Prev',
      api_key: 'qr-rec-key-1',
      status: 'error',
    });

    let oldDestroyed = false;
    const hungClient = {
      destroy: async () => {
        oldDestroyed = true;
      },
      removeAllListeners: () => {},
    };
    SessionManager.clients.set('s-stuck-prev', hungClient);
    SessionManager.launchingClients = new Map();
    const slowPrev = new Promise((resolve) => {
      const t = setTimeout(resolve, 15000);
      t.unref?.();
    });
    SessionManager.launchingClients.set('s-stuck-prev', slowPrev);

    SessionManager._createWhatsAppClient = () => {
      const c = new EventEmitter();
      c.initialize = async () => {};
      c.destroy = async () => {};
      return c;
    };

    const t0 = Date.now();
    await SessionManager.startSession('s-stuck-prev');
    const elapsed = Date.now() - t0;
    assert.equal(oldDestroyed, true);
    assert.ok(elapsed < 4500, `startSession should finish under 4.5s, got ${elapsed}ms`);

    // 2. Verify GET /api/sessions/:id/qr?autoStart=true restarts stale DB 'connecting' session when no runtime client exists
    await SessionManager._destroyClientInstance('s-stuck-prev');
    SessionManager.clients.clear();
    SessionManager.initLocks.clear();
    SessionManager.launchingClients.clear();
    SessionManager.states.clear();

    db.createSession({
      session_id: 's-stale-conn',
      account_name: 'Stale Conn',
      api_key: 'qr-rec-key-2',
      status: 'connecting',
    });

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = extractCookie(loginRes.headers.get('set-cookie'));

    let startedIds = [];
    const isoExpires = new Date(Date.now() + 20000).toISOString();
    SessionManager.startSession = async (sid) => {
      startedIds.push(sid);
      SessionManager._setState(sid, {
        status: 'qr_ready',
        qrDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        qrRetries: 2,
        qrMaxAttempts: 8,
        qrExpiresAt: isoExpires,
      });
      return db.getSessionById(sid);
    };

    const qrRes = await fetch(`${baseUrl}/api/sessions/s-stale-conn/qr?autoStart=true`, {
      headers: { Cookie: cookie },
    });
    assert.equal(qrRes.status, 200);
    const qrJson = await qrRes.json();
    assert.deepEqual(startedIds, ['s-stale-conn']);
    assert.equal(qrJson.data.status, 'qr_ready');
    assert.equal(qrJson.data.qrAttempt, 2);
    assert.equal(qrJson.data.qrMaxAttempts, 8);
    assert.equal(qrJson.data.qrExpiresAt, isoExpires);
    assert.equal(qrJson.data.qrIntervalSeconds, 20);
    assert.ok(String(qrJson.data.qrDataUrl).startsWith('data:image/png;base64,'));
  } finally {
    SessionManager.startSession = origStart;
    SessionManager._createWhatsAppClient = origCreate;
    await SessionManager.shutdownAll().catch(() => {});
    SessionManager.shuttingDown = false;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frontend LAN E2E: QR modal polling fallback & ISO countdown work over LAN IP when Socket event is absent', async (t) => {
  const exe = resolveExecutablePath();
  if (!exe) {
    t.skip('Chrome/Edge executable not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-qr-e2e-'));
  const dbPath = path.join(tmpDir, 'e2e.db');
  if (typeof loginLimiter.resetKey === 'function') loginLimiter.resetKey('::ffff:127.0.0.1');

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;

  // Pick LAN IPv4 if available, otherwise 127.0.0.1
  const nets = os.networkInterfaces();
  let testHost = '127.0.0.1';
  for (const entries of Object.values(nets)) {
    for (const iface of entries || []) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254.')) {
        testHost = iface.address;
        break;
      }
    }
    if (testHost !== '127.0.0.1') break;
  }

  const origStart = SessionManager.startSession.bind(SessionManager);
  let browser;
  try {
    db.createSession({
      session_id: 'lan-poll-e2e',
      account_name: 'LAN Poll Test',
      api_key: 'lan-poll-key-1',
      status: 'disconnected',
    });

    // Simulate startSession returning connecting and updating state asynchronously WITHOUT emitting Socket.IO session:qr
    // to prove HTTP polling fallback retrieves QR, attempt counter, ISO countdown, and connected auto-close.
    SessionManager.startSession = async (sid) => {
      SessionManager._setState(sid, { status: 'connecting', qrDataUrl: null, lastError: null });
      db.updateSessionStatus(sid, 'connecting');
      setTimeout(() => {
        const fakeQr = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const exp = new Date(Date.now() + 20000).toISOString();
        SessionManager._setState(sid, {
          status: 'qr_ready',
          qrDataUrl: fakeQr,
          qrRetries: 3,
          qrMaxAttempts: 8,
          qrExpiresAt: exp,
        });
        db.updateSessionStatus(sid, 'qr_ready');
      }, 600);
      return db.getSessionById(sid);
    };

    browser = await puppeteer.launch({ headless: true, executablePath: exe, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });

    await page.goto(`http://${testHost}:${port}/login`, { waitUntil: 'networkidle2' });
    await page.type('#loginUsername', 'admin');
    await page.type('#loginPassword', 'admin12345');
    await Promise.all([
      page.click('#btnLoginSubmit'),
      page.waitForFunction(() => location.pathname === '/dashboard', { timeout: 10000 }),
    ]);

    await page.waitForSelector('button[data-action="qr"][data-id="lan-poll-e2e"]', { timeout: 5000 });
    await page.click('button[data-action="qr"][data-id="lan-poll-e2e"]');

    // Wait for 2s HTTP polling fallback to populate the QR image & ISO countdown
    await page.waitForFunction(
      () => {
        const img = document.getElementById('qrImageEl');
        const att = document.getElementById('qrAttemptText')?.textContent?.trim();
        return img && !img.classList.contains('hidden') && (img.getAttribute('src') || '').startsWith('data:image/png') && att === 'QR #3/8';
      },
      { timeout: 8000 }
    );

    const countdownText = await page.$eval('#qrCountdownText', (el) => el.textContent.trim());
    assert.match(countdownText, /^\d+\s+dtk$/);

    // Transition backend state to connected without socket emit; polling should close qrModal
    SessionManager._setState('lan-poll-e2e', { status: 'connected', qrDataUrl: null });
    db.updateSessionStatus('lan-poll-e2e', 'connected', { phone_number: '628111222333' });

    await page.waitForFunction(
      () => document.getElementById('qrModal')?.classList.contains('hidden'),
      { timeout: 6000 }
    );
  } finally {
    SessionManager.startSession = origStart;
    if (browser) await browser.close().catch(() => {});
    await SessionManager.shutdownAll().catch(() => {});
    SessionManager.shuttingDown = false;
    SessionManager.clients.clear();
    SessionManager.states.clear();
    await QueueService.shutdown().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
