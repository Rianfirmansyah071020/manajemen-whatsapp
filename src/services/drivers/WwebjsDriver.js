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
    const authTimeoutMs = Number(process.env.WWEBJS_AUTH_TIMEOUT_MS || 0);
    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: sessionId,
        dataPath,
      }),
      ...(cachePath ? { webVersionCache: { type: 'local', path: path.resolve(cachePath) } } : {}),
      ...(Number.isFinite(authTimeoutMs) && authTimeoutMs > 0 ? { authTimeoutMs: Math.floor(authTimeoutMs) } : {}),
      puppeteer: {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args,
      },
    });
    if (proxyAuth) {
      client.__proxyAuth = proxyAuth;
    }
    return client;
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
};
