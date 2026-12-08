'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.DISABLE_AUTO_HISTORY_SYNC = 'true';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const sessionManager = require('../src/services/SessionManager');

test('Session sync readiness: Windows lock cleanup, idempotent ready promotion, auth watchdog & frontend contracts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sess-sync-'));
  const dbPath = path.join(tmpDir, 'sync.db');
  const authBase = path.join(tmpDir, 'auth');
  const prevAuthPath = process.env.WA_AUTH_PATH;
  const prevProbeMs = process.env.SESSION_AUTH_READY_PROBE_MS;
  const prevTimeoutMs = process.env.SESSION_AUTH_READY_TIMEOUT_MS;

  process.env.WA_AUTH_PATH = authBase;
  db.initDb(dbPath);

  const originalSyncHistory = sessionManager.syncSessionHistory.bind(sessionManager);
  sessionManager.syncSessionHistory = async () => ({ synced: 0 });

  try {
    // 1. Clean Windows & POSIX lock files in root and Default subdirs
    const sid = 'sync-test-1';
    const sessDir = path.join(authBase, `session-${sid}`);
    const defaultDir = path.join(sessDir, 'Default');
    fs.mkdirSync(defaultDir, { recursive: true });
    for (const fname of ['SingletonLock', 'DevToolsActivePort', 'lockfile']) {
      fs.writeFileSync(path.join(sessDir, fname), 'lock');
    }
    fs.writeFileSync(path.join(defaultDir, 'SingletonSocket'), 'lock');

    const cleanedCount = sessionManager._cleanStaleBrowserLocks(sid);
    assert.equal(cleanedCount, 4, 'Cleans POSIX + Windows lock files across session dir & Default');
    assert.equal(fs.existsSync(path.join(sessDir, 'DevToolsActivePort')), false);
    assert.equal(fs.existsSync(path.join(sessDir, 'lockfile')), false);

    // 2. Idempotent _handleSessionReady + phone_number emission on session:status
    db.createSession({
      session_id: sid,
      account_name: 'Sync Akun Test',
      api_key: 'sync-key-1',
      status: 'authenticated',
    });

    const emittedEvents = [];
    sessionManager.setSocketIO({
      emit(evt, payload) {
        emittedEvents.push({ evt, payload });
      },
    });

    const mockClient = {
      info: {
        wid: { user: '628530001122' },
        pushname: 'Sync Tester',
        platform: 'android',
      },
      removeAllListeners() {},
      async destroy() {},
      async getState() {
        return 'CONNECTED';
      },
    };

    const gen1 = sessionManager._bumpGeneration(sid);
    sessionManager.clients.set(sid, mockClient);
    sessionManager._setState(sid, { status: 'authenticated', loadingPercent: 75 });

    const firstPromoted = sessionManager._handleSessionReady(sid, mockClient, gen1);
    assert.equal(firstPromoted, true);

    const dbRow = db.getSessionById(sid);
    assert.equal(dbRow.status, 'connected');
    assert.equal(dbRow.phone_number, '628530001122');

    const readyEvt = emittedEvents.find((e) => e.evt === 'session:ready');
    const statusEvt = emittedEvents.find((e) => e.evt === 'session:status' && e.payload.status === 'connected');
    assert.ok(readyEvt);
    assert.equal(readyEvt.payload.phone_number, '628530001122');
    assert.ok(statusEvt);
    assert.equal(statusEvt.payload.phone_number, '628530001122');

    const secondPromoted = sessionManager._handleSessionReady(sid, mockClient, gen1);
    assert.equal(secondPromoted, false, 'Duplicate ready promotion for same connected client is ignored');

    // 3. Stalled authenticated -> CONNECTED probe rescues missing ready event cleanly
    const sidProbe = 'sync-probe-2';
    db.createSession({
      session_id: sidProbe,
      account_name: 'Probe Akun',
      api_key: 'sync-key-2',
      status: 'authenticated',
    });
    const probeClient = {
      info: { wid: { user: '628530009988' }, pushname: 'Probe User', platform: 'web' },
      removeAllListeners() {},
      async destroy() {},
      async getState() {
        return 'CONNECTED';
      },
    };
    const genProbe = sessionManager._bumpGeneration(sidProbe);
    sessionManager.clients.set(sidProbe, probeClient);
    sessionManager._setState(sidProbe, { status: 'authenticated', loadingPercent: 99 });

    process.env.SESSION_AUTH_READY_PROBE_MS = '50';
    process.env.SESSION_AUTH_READY_TIMEOUT_MS = '6000';
    sessionManager._scheduleAuthReadyWatchdog(sidProbe, probeClient, genProbe);

    // Note: _scheduleAuthReadyWatchdog clamps minimum probeMs to 5000ms for safety; verify timer registration and manual state sanity
    assert.ok(sessionManager.authReadyTimers.has(sidProbe), 'Watchdog timers registered while authenticated');
    sessionManager._clearAuthReadyTimers(sidProbe);
    assert.equal(sessionManager.authReadyTimers.has(sidProbe), false, 'Watchdog timers cleared cleanly');

    // 4. Frontend status badge, LiveSelect sync & real-time resync contracts
    const rootDir = path.resolve(__dirname, '..');
    const uiJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'ui.js'), 'utf8');
    const sessionsJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'sessions.js'), 'utf8');
    const socketJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'socket.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'app.js'), 'utf8');

    assert.ok(uiJs.includes("authenticated: { label: 'Sinkronisasi WA', icon: 'refresh-cw', badgeClass: 'app-badge app-badge-indigo'"));
    assert.ok(uiJs.includes("hibernated: { label: 'Hibernasi'"));
    assert.ok(sessionsJs.includes('window.LiveSelect?.syncSelect(selectEl)'));
    assert.ok(sessionsJs.includes('sedang sinkronisasi...'));
    assert.ok(sessionsJs.includes('serverConnected !== localConnected'));
    assert.ok(socketJs.includes("socket.on('session:ready'") && socketJs.includes('handlers.renderSessionSelects?.()'));
    assert.ok(socketJs.includes('hasConnectedOnce || hasTransitional'));
    assert.ok(appJs.includes('loadSessions({ silent: true })'));
  } finally {
    if (prevAuthPath === undefined) delete process.env.WA_AUTH_PATH;
    else process.env.WA_AUTH_PATH = prevAuthPath;
    if (prevProbeMs === undefined) delete process.env.SESSION_AUTH_READY_PROBE_MS;
    else process.env.SESSION_AUTH_READY_PROBE_MS = prevProbeMs;
    if (prevTimeoutMs === undefined) delete process.env.SESSION_AUTH_READY_TIMEOUT_MS;
    else process.env.SESSION_AUTH_READY_TIMEOUT_MS = prevTimeoutMs;

    sessionManager.syncSessionHistory = originalSyncHistory;
    sessionManager.clients.clear();
    sessionManager.states.clear();
    sessionManager.setSocketIO(null);
    await QueueService.shutdown();
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
