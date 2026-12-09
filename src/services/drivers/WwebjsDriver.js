'use strict';

const fs = require('fs');
const path = require('path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { WaTransportAdapter, sanitizeProxyUrl } = require('./WaTransportAdapter');

function resolveExecutablePath() {
  const configured = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (configured && fs.existsSync(configured)) {
    return configured;
  }

  try {
    const puppeteer = require('puppeteer');
    const bundled = puppeteer.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return bundled;
    }
  } catch {
    // Fallback to OS browser discovery when bundled Chromium is absent.
  }

  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

const WHATSAPP_LOGIN_URL_RE = /web\.whatsapp\.com\/login(?:[/?#]|$)/i;
const WHATSAPP_MAIN_URL = 'https://web.whatsapp.com/';

function isWhatsAppLoginUrl(rawUrl) {
  return WHATSAPP_LOGIN_URL_RE.test(String(rawUrl || ''));
}

async function clearStaleLoginCookie(page) {
  if (!page || typeof page.createCDPSession !== 'function') return false;
  let cdp = null;
  try {
    cdp = await page.createCDPSession();
    await cdp.send('Network.deleteCookies', { name: 'wa_ul', domain: '.web.whatsapp.com' });
    await cdp.send('Network.deleteCookies', { name: 'wa_ul', domain: '.whatsapp.com' });
    return true;
  } catch {
    return false;
  } finally {
    if (cdp && typeof cdp.detach === 'function') {
      await cdp.detach().catch(() => {});
    }
  }
}

async function extractAndWatchLoginPageQr(client, authTimeoutMs = 45000) {
  const page = client?.pupPage;
  if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return false;

  const normalizeQrPayload = (raw) => {
    const str = String(raw || '').trim();
    if (!str) return '';
    const prefix = 'https://wa.me/settings/linked_devices#';
    return str.startsWith(prefix) ? str.slice(prefix.length) : str;
  };

  let lastEmittedQr = '';
  const emitLoginQr = (raw) => {
    if (client.__destroyed) return;
    const qr = normalizeQrPayload(raw);
    if (!qr || qr === lastEmittedQr) return;
    lastEmittedQr = qr;
    client.emit('qr', qr);
  };

  if (typeof page.exposeFunction === 'function' && !page.__waGwLoginQrExposed) {
    page.__waGwLoginQrExposed = true;
    try {
      await page.exposeFunction('__waGwOnLoginQr', (raw) => emitLoginQr(raw));
    } catch {
      // Ignore if already exposed on reused target.
    }
  }

  const waitTimeout = Math.max(10000, Math.min(Number(authTimeoutMs) || 45000, 60000));
  if (typeof page.waitForFunction === 'function') {
    await page.waitForFunction(
      () => {
        if (window.require?.('WAWebSocketModel')?.Socket?.state) return true;
        if (window.require?.('WAWebConnModel')?.Conn?.ref) return true;
        const el = document.querySelector('[data-ref]');
        return Boolean(el && el.getAttribute('data-ref'));
      },
      { timeout: waitTimeout }
    );
  }

  if (client.__destroyed || (typeof page.isClosed === 'function' && page.isClosed())) {
    return true;
  }

  // If WAWebSocketModel became ready during the wait, let native inject handle it.
  const hasSocketNow = await page
    .evaluate(() => Boolean(window.require?.('WAWebSocketModel')?.Socket?.state))
    .catch(() => false);
  if (hasSocketNow) {
    return false;
  }

  await page.evaluate(async () => {
    const emitFromDomOrConn = async (explicitRef = null) => {
      const dataRef = document.querySelector('[data-ref]')?.getAttribute('data-ref') || '';
      if (dataRef && dataRef.split(',').length >= 4) {
        if (typeof window.__waGwOnLoginQr === 'function') {
          window.__waGwOnLoginQr(dataRef);
        }
        return;
      }
      try {
        const conn = window.require?.('WAWebConnModel')?.Conn;
        const ref = explicitRef || conn?.ref;
        if (!ref) return;
        const regInfo = await window.require?.('WAWebSignalStoreApi')?.waSignalStore?.getRegistrationInfo?.();
        const noiseInfo = await window.require?.('WAWebUserPrefsInfoStore')?.waNoiseInfo?.get?.();
        const b64 = window.require?.('WABase64');
        const advSecret = await window.require?.('WAWebUserPrefsMultiDevice')?.getADVSecretKey?.();
        const platform = window.require?.('WAWebCompanionRegClientUtils')?.DEVICE_PLATFORM;
        if (regInfo && noiseInfo && b64 && advSecret && platform) {
          const qr =
            ref +
            ',' +
            b64.encodeB64(noiseInfo.staticKeyPair.pubKey) +
            ',' +
            b64.encodeB64(regInfo.identityKeyPair.pubKey) +
            ',' +
            advSecret +
            ',' +
            platform;
          if (typeof window.__waGwOnLoginQr === 'function') {
            window.__waGwOnLoginQr(qr);
          }
        }
      } catch {
        // Ignore transient store errors while /login/ initializes.
      }
    };

    if (window.__waGwLoginWatcherCleanup) {
      try {
        window.__waGwLoginWatcherCleanup();
      } catch {}
    }

    const conn = window.require?.('WAWebConnModel')?.Conn;
    const onRef = (_model, nextRef) => {
      if (nextRef) emitFromDomOrConn(nextRef);
    };
    if (conn && typeof conn.on === 'function') {
      conn.on('change:ref', onRef);
    }

    const observer =
      typeof MutationObserver === 'function' && document.body
        ? new MutationObserver(() => emitFromDomOrConn())
        : null;
    if (observer) {
      observer.observe(document.body, { attributes: true, attributeFilter: ['data-ref'], subtree: true, childList: true });
    }

    window.__waGwLoginWatcherCleanup = () => {
      if (conn && typeof conn.off === 'function') {
        conn.off('change:ref', onRef);
      }
      if (observer) observer.disconnect();
    };

    await emitFromDomOrConn();
  });

  return true;
}

/**
 * Attach recovery logic for WhatsApp Web's /login/ redirect shell (e.g. triggered by
 * stale wa_ul cookies) where WAWebSocketModel is null and whatsapp-web.js waitForFunction times out.
 */
function attachLoginRedirectWorkaround(client, authTimeoutMs = 45000) {
  if (!client || client.__loginRedirectHooked) return client;
  client.__loginRedirectHooked = true;

  if (typeof client.destroy === 'function') {
    const origDestroy = client.destroy.bind(client);
    client.destroy = async (...args) => {
      client.__destroyed = true;
      return origDestroy(...args);
    };
  }

  if (client.authStrategy && typeof client.authStrategy.afterBrowserInitialized === 'function') {
    const origAfterInit = client.authStrategy.afterBrowserInitialized.bind(client.authStrategy);
    client.authStrategy.afterBrowserInitialized = async (...args) => {
      const result = await origAfterInit(...args);
      const page = client.pupPage;
      if (page && typeof page.goto === 'function' && !page.__waLoginGotoWrapped) {
        page.__waLoginGotoWrapped = true;
        const origGoto = page.goto.bind(page);
        page.goto = async (url, opts) => {
          const response = await origGoto(url, opts);
          const targetIsWa = String(url || '').includes('web.whatsapp.com');
          const landedUrl = typeof page.url === 'function' ? page.url() : '';
          if (targetIsWa && isWhatsAppLoginUrl(landedUrl) && !client.__loginReloadAttempted && !client.__destroyed) {
            client.__loginReloadAttempted = true;
            await clearStaleLoginCookie(page);
            return origGoto(WHATSAPP_MAIN_URL, opts);
          }
          return response;
        };
      }
      return result;
    };
  }

  if (typeof client.inject === 'function') {
    const origInject = client.inject.bind(client);
    client.inject = async (...args) => {
      const page = client.pupPage;
      const curUrl = page && typeof page.url === 'function' ? page.url() : '';
      if (page && isWhatsAppLoginUrl(curUrl) && !client.__destroyed) {
        // Give WAWebSocketModel or navigation a short window before switching to /login/ QR extraction.
        const settleDeadline = Date.now() + 5000;
        while (Date.now() < settleDeadline && !client.__destroyed) {
          if (typeof page.isClosed === 'function' && page.isClosed()) return;
          if (!isWhatsAppLoginUrl(page.url())) break;
          const hasSocket = await page
            .evaluate(() => Boolean(window.require?.('WAWebSocketModel')?.Socket?.state))
            .catch(() => false);
          if (hasSocket) break;
          await new Promise((r) => setTimeout(r, 250));
        }

        if (!client.__destroyed && isWhatsAppLoginUrl(page.url())) {
          const hasSocket = await page
            .evaluate(() => Boolean(window.require?.('WAWebSocketModel')?.Socket?.state))
            .catch(() => false);
          if (!hasSocket) {
            const handled = await extractAndWatchLoginPageQr(client, authTimeoutMs);
            if (handled) return;
          }
        }
      }
      return origInject(...args);
    };
  }

  return client;
}

class WwebjsDriver extends WaTransportAdapter {
  constructor() {
    super('wwebjs');
  }

  buildPuppeteerArgs({ proxyUrl = null } = {}) {
    const args = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--no-zygote',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--mute-audio',
      '--js-flags=--max-old-space-size=256',
    ];

    const parsedProxy = sanitizeProxyUrl(proxyUrl);
    if (parsedProxy.ok && parsedProxy.serverUrl) {
      args.push(`--proxy-server=${parsedProxy.serverUrl}`);
      args.push('--proxy-bypass-list=<-loopback>');
    }
    return { args, proxyAuth: parsedProxy.hasAuth ? { username: parsedProxy.username, password: parsedProxy.password } : null };
  }

  createClient({ sessionId, dataPath, proxyUrl = null } = {}) {
    const executablePath = resolveExecutablePath();
    const { args, proxyAuth } = this.buildPuppeteerArgs({ proxyUrl });
    const cachePath = String(process.env.WWEBJS_CACHE_PATH || '').trim();
    const parsedAuthTimeout = Number(process.env.WWEBJS_AUTH_TIMEOUT_MS);
    const authTimeoutMs =
      Number.isFinite(parsedAuthTimeout) && parsedAuthTimeout > 0
        ? Math.floor(parsedAuthTimeout)
        : 45000;
    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: sessionId,
        dataPath,
      }),
      ...(cachePath ? { webVersionCache: { type: 'local', path: path.resolve(cachePath) } } : {}),
      authTimeoutMs,
      puppeteer: {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args,
      },
    });
    if (proxyAuth) {
      client.__proxyAuth = proxyAuth;
    }
    return attachLoginRedirectWorkaround(client, authTimeoutMs);
  }

  async attachProxyAuthentication(client) {
    const proxyAuth = client?.__proxyAuth;
    if (!proxyAuth || !proxyAuth.username) return;
    try {
      if (client.pupPage && typeof client.pupPage.authenticate === 'function') {
        await client.pupPage.authenticate(proxyAuth);
      }
      if (client.pupBrowser && typeof client.pupBrowser.on === 'function' && !client.__proxyTargetHooked) {
        client.__proxyTargetHooked = true;
        client.pupBrowser.on('targetcreated', async (target) => {
          try {
            const p = await target.page();
            if (p && typeof p.authenticate === 'function') {
              await p.authenticate(proxyAuth);
            }
          } catch {
            // Ignore closed targets.
          }
        });
      }
    } catch {
      // Proxy auth hook is best-effort.
    }
  }
}

module.exports = {
  WwebjsDriver,
  resolveExecutablePath,
  attachLoginRedirectWorkaround,
};
