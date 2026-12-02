const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'goal-test-master-key';
process.env.AUTH_TOKEN_SECRET = 'goal-test-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const SessionManager = require('../src/services/SessionManager');
const SchedulerService = require('../src/services/SchedulerService');
const MessageComposer = require('../src/services/MessageComposerService');
const WebhookService = require('../src/services/WebhookService');
const { loginLimiter } = require('../src/controllers/authController');
const { createApp } = require('../src/app');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0].trim();
}

test('Goal Reliability: recurrence clamping & catch-up, stale Chromium locks, numberIdCache, persisted auto-reply cooldown, chunked campaigns, shutdown reconciliation & full prune', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-goal-rel-'));
  const dbPath = path.join(tmpDir, 'rel.db');
  const authBase = path.join(tmpDir, 'wwebjs_auth');
  const prevAuthPath = process.env.WA_AUTH_PATH;
  process.env.WA_AUTH_PATH = authBase;

  db.initDb(dbPath);
  const originalSender = QueueService.sender;

  try {
    // 1. Recurrence month-end clamping and catch-up past now
    assert.equal(MessageComposer.computeNextRecurrence('2026-01-31 08:00:00', 'monthly'), '2026-02-28 08:00:00');
    assert.equal(MessageComposer.computeNextRecurrence('2024-01-31 08:00:00', 'monthly'), '2024-02-29 08:00:00');
    assert.equal(
      MessageComposer.computeNextRecurrence('2026-11-01 08:00:00', 'daily', {
        advancePast: new Date('2026-12-01T10:00:00Z'),
      }),
      '2026-12-02 08:00:00'
    );

    // 2. Stale Chromium browser lock cleanup
    const lockDir = path.join(authBase, 'session-lock-check', 'Default');
    fs.mkdirSync(lockDir, { recursive: true });
    const rootLock = path.join(authBase, 'session-lock-check', 'SingletonLock');
    const nestedSocket = path.join(lockDir, 'SingletonSocket');
    fs.writeFileSync(rootLock, 'stale');
    fs.writeFileSync(nestedSocket, 'stale');
    const removedLocks = SessionManager._cleanStaleBrowserLocks('lock-check');
    assert.equal(removedLocks, 2);
    assert.equal(fs.existsSync(rootLock), false);
    assert.equal(fs.existsSync(nestedSocket), false);

    // Create test session
    db.createSession({
      session_id: 's-rel',
      account_name: 'Sesi Reliabilitas',
      api_key: 'rel-session-key',
      status: 'connected',
    });
    SessionManager._setState('s-rel', { status: 'connected', qrDataUrl: null });

    // 3. NumberIdCache avoids duplicate getNumberId IPC lookups and invalidates on send failure
    let getNumCalls = 0;
    let shouldFailSend = false;
    const mockClient = {
      getNumberId: async (digits) => {
        getNumCalls += 1;
        return { _serialized: `${digits}@c.us` };
      },
      sendMessage: async () => {
        if (shouldFailSend) {
          throw new Error('Transient WA error');
        }
        return { id: { _serialized: 'wa-msg-1' }, timestamp: 1700000000 };
      },
    };
    SessionManager.clients.set('s-rel', mockClient);
    await SessionManager.sendMessage('s-rel', { to: '081234567890', message: 'Halo 1', simulateTyping: false });
    await SessionManager.sendMessage('s-rel', { to: '6281234567890', message: 'Halo 2', simulateTyping: false });
    assert.equal(getNumCalls, 1, 'second send should hit numberIdCache without extra IPC');
    shouldFailSend = true;
    await assert.rejects(() =>
      SessionManager.sendMessage('s-rel', { to: '6281234567890', message: 'Halo 3', simulateTyping: false })
    );
    shouldFailSend = false;
    await SessionManager.sendMessage('s-rel', { to: '6281234567890', message: 'Halo 4', simulateTyping: false });
    assert.equal(getNumCalls, 2, 'send failure must evict cached numberId for re-lookup');

    // 4. Persisted auto-reply cooldown survives in-memory Map clear
    const rule = db.createAutoReply({
      session_id: 's-rel',
      keyword: 'info jadwal',
      match_type: 'contains',
      reply_text: 'Jadwal poli buka jam 08.00 WIB.',
      cooldown_seconds: 120,
      is_active: true,
    });
    QueueService.setSender(async () => ({ waMessageId: 'ar-1', to: '6281110001@c.us' }));
    const firstAr = await SessionManager._handleAutoReply('s-rel', '6281110001@c.us', 'minta info jadwal');
    assert.ok(firstAr, 'first auto-reply triggers');
    SessionManager.autoReplyCooldowns.clear();
    const secondAr = await SessionManager._handleAutoReply('s-rel', '6281110001@c.us', 'info jadwal lagi');
    assert.equal(secondAr, null, 'DB-backed cooldown blocks rapid duplicate after in-memory cache clear');
    assert.ok(rule.id > 0);
    await QueueService.drainSessionQueue('s-rel');

    // 5. Chunked campaign processing (>250 recipients)
    const bigCsvTargets = Array.from({ length: 520 }, (_, i) => ({
      to: `62855000${String(i).padStart(4, '0')}`,
      nama: `Pasien ${i + 1}`,
    }));
    const pastIso = new Date(Date.now() - 30_000).toISOString();
    const camp = db.createScheduledCampaign({
      session_id: 's-rel',
      title: 'Campaign Chunk 520',
      message_body: 'Halo {{nama}}',
      target_mode: 'csv',
      static_targets: bigCsvTargets,
      recurrence: 'once',
      scheduled_at: pastIso,
    });
    await SchedulerService.processDueCampaigns();
    const runsPage = db.queryScheduledCampaignRuns(camp.id, { page: 1, limit: 10 });
    assert.equal(runsPage.total, 520, 'all 520 targets recorded across 250-item chunks');
    const refreshedCamp = db.getScheduledCampaignById(camp.id);
    assert.equal(refreshedCamp.status, 'completed');
    assert.equal(refreshedCamp.dispatched_count, 520);

    // 6. Memory queue shutdown reconciles active/queued logs instead of leaving orphan 'queued'
    const logPending = db.createMessageLog({
      session_id: 's-rel',
      direction: 'outbound',
      target_number: '628999888777',
      message_type: 'text',
      content: 'Tersisa saat shutdown',
      status: 'queued',
    });
    const mq = QueueService._ensureMemoryQueue('s-rel');
    mq.paused = true;
    await QueueService.enqueue('s-rel', { logId: logPending.id, to: '628999888777', message: 'Tersisa saat shutdown' });
    await QueueService.shutdown();
    const updatedPending = db.getMessageLogById(logPending.id);
    assert.equal(updatedPending.status, 'failed');
    assert.match(updatedPending.error_message || '', /shutdown/i);

    // Crash-recovery helper reconciles stranded mem_% logs
    const strandedLog = db.createMessageLog({
      session_id: 's-rel',
      direction: 'outbound',
      target_number: '628999888776',
      message_type: 'text',
      content: 'Stranded after crash',
      status: 'queued',
      job_id: 'mem_s-rel_123_1',
    });
    const recoveredCount = db.reconcileStrandedMemoryQueueLogs('Recovered crash');
    assert.ok(recoveredCount >= 1);
    assert.equal(db.getMessageLogById(strandedLog.id).status, 'failed');

    // 7. pruneOldLogs cleans old scheduled_campaign_runs & finished scheduled_messages too
    const rawDb = db.getDb();
    rawDb
      .prepare(
        `INSERT INTO scheduled_campaign_runs (campaign_id, target_number, status, created_at)
         VALUES (?, '6280000001', 'queued', datetime('now', '-120 days'))`
      )
      .run(camp.id);
    rawDb
      .prepare(
        `INSERT INTO scheduled_messages (session_id, target_number, content, scheduled_at, status, created_at)
         VALUES ('s-rel', '6280000002', 'lama', datetime('now', '-120 days'), 'dispatched', datetime('now', '-120 days'))`
      )
      .run();
    const pruneStats = db.pruneOldLogs(90);
    assert.ok(pruneStats.campaignRunsDeleted >= 1);
    assert.ok(pruneStats.scheduledMessagesDeleted >= 1);

    // 8. ShutdownAll cleans active clients concurrently
    let destroyedA = false;
    let destroyedB = false;
    SessionManager.clients.set('s-rel', {
      removeAllListeners: () => {},
      destroy: async () => {
        destroyedA = true;
      },
    });
    SessionManager.clients.set('s-rel-b', {
      removeAllListeners: () => {},
      destroy: async () => {
        destroyedB = true;
      },
    });
    await SessionManager.shutdownAll();
    assert.equal(destroyedA && destroyedB, true);
    SessionManager.shuttingDown = false;
  } finally {
    QueueService.setSender(originalSender);
    SessionManager.clients.delete('s-rel');
    SessionManager.clients.delete('s-rel-b');
    SessionManager.states.delete('s-rel');
    await QueueService.shutdown();
    db.closeDb();
    if (prevAuthPath === undefined) delete process.env.WA_AUTH_PATH;
    else process.env.WA_AUTH_PATH = prevAuthPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Goal Security, Batch Limits & OpenAPI: CSP, CSRF origin check, /api/health redaction, DNS SSRF, limits & OpenAPI spec', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-goal-sec-'));
  const dbPath = path.join(tmpDir, 'sec.db');
  loginLimiter.attempts.clear();

  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const prevMaxImport = process.env.MAX_IMPORT_CONTACTS;
  const prevMaxTargets = process.env.MAX_CAMPAIGN_TARGETS;

  try {
    // 1. Strict CSP header & no inline script in index.html
    const pageRes = await fetch(`${baseUrl}/`);
    assert.equal(pageRes.status, 200);
    const csp = pageRes.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"), 'CSP enforces script-src self without unsafe-inline');
    assert.ok(csp.includes("object-src 'none'"));
    const htmlBody = await pageRes.text();
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(htmlBody), false, 'index.html must contain zero inline scripts');
    assert.ok(htmlBody.includes('/js/theme-init.js'));

    // 2. Unauthenticated /api/health hides sensitive telemetry while preserving status & queueMode
    const publicHealth = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(publicHealth.status, 'ok');
    assert.equal(publicHealth.queueMode, 'memory');
    assert.equal(publicHealth.memoryUsageMB, undefined);
    assert.equal(publicHealth.summary, undefined);
    assert.equal(publicHealth.redis, undefined);

    // Authenticated /api/health returns full telemetry
    const authHealth = await (
      await fetch(`${baseUrl}/api/health`, {
        headers: { 'X-API-Key': 'goal-test-master-key' },
      })
    ).json();
    assert.equal(typeof authHealth.memoryUsageMB?.rss, 'number');
    assert.ok(authHealth.summary);

    // 3. Login & CSRF Origin enforcement for cookie auth vs X-API-Key
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin12345' }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = extractCookie(loginRes.headers.get('set-cookie'));

    const csrfBadOrigin = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: 'https://evil-site.example',
      },
      body: JSON.stringify({ session_id: 'csrf-blocked', account_name: 'Blocked' }),
    });
    assert.equal(csrfBadOrigin.status, 403);

    const sameOriginRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: baseUrl,
        autoStart: false,
      },
      body: JSON.stringify({ session_id: 'sec-s1', account_name: 'Sesi Aman', autoStart: false }),
    });
    assert.equal(sameOriginRes.status, 201);

    const apiKeyCrossOriginRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': 'goal-test-master-key',
        Origin: 'https://external-system.example',
      },
      body: JSON.stringify({ session_id: 'sec-s2', account_name: 'Sesi API Key', autoStart: false }),
    });
    assert.equal(apiKeyCrossOriginRes.status, 201);

    // 4. DNS SSRF guard blocks rebinding to metadata IP or private IP when enabled
    const metadataDnsVerdict = await WebhookService.validateResolvedUrl('https://rebind.example/hook', {
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
      blockPrivate: false,
    });
    assert.equal(metadataDnsVerdict.ok, false);

    const privateDnsVerdict = await WebhookService.validateResolvedUrl('https://internal.example/hook', {
      lookupFn: async () => [{ address: '10.20.30.40', family: 4 }],
      blockPrivate: true,
    });
    assert.equal(privateDnsVerdict.ok, false);

    // 5. MAX_IMPORT_CONTACTS & MAX_CAMPAIGN_TARGETS ceilings
    process.env.MAX_IMPORT_CONTACTS = '120';
    const oversizedRows = Array.from({ length: 121 }, (_, i) => ({
      phone_number: `62877000${String(i).padStart(4, '0')}`,
      name: `C${i}`,
    }));
    const importOverRes = await fetch(`${baseUrl}/api/sessions/sec-s1/contacts/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ rows: oversizedRows }),
    });
    assert.equal(importOverRes.status, 400);

    process.env.MAX_CAMPAIGN_TARGETS = '105';
    const campOverRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'sec-s1',
        title: 'Terlalu Besar',
        message_body: 'Halo',
        scheduled_at: new Date(Date.now() + 3600_000).toISOString(),
        target_mode: 'csv',
        static_targets: oversizedRows,
      }),
    });
    assert.equal(campOverRes.status, 400);

    // 6. Built-in OpenAPI 3.0 endpoint
    const openApiRes = await fetch(`${baseUrl}/api/docs/openapi.json`);
    assert.equal(openApiRes.status, 200);
    const openApi = await openApiRes.json();
    assert.match(openApi.openapi, /^3\.0/);
    assert.ok(openApi.paths['/api/messages/send']);
    assert.ok(openApi.paths['/api/schedules']);
    assert.ok(openApi.paths['/api/campaigns']);

    // 7. New UI hooks & accessibility contracts exist in DOM/modules
    assert.ok(htmlBody.includes('id="singleMediaPreview"'));
    assert.ok(htmlBody.includes('id="bulkMediaPreview"'));
    assert.ok(htmlBody.includes('id="campMediaPreview"'));
    assert.ok(htmlBody.includes('id="schedulesListContainer"'));
    assert.ok(htmlBody.includes('id="schedulesPaginationBar"'));
    assert.ok(htmlBody.includes('id="inboxTabUnreadBadge"'));
    assert.ok(htmlBody.includes('id="btnOpenApiSpec"'));
    assert.ok(htmlBody.includes('id="btnPickSingleTarget"'));
    assert.ok(htmlBody.includes('id="singleTargetSuggestions"'));
    assert.ok(htmlBody.includes('id="singleSelectedTargetBadge"'));
    assert.ok(htmlBody.includes('id="singleTargetModal"'));
    assert.ok(htmlBody.includes('id="singleTargetModalList"'));

    const uiJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'ui.js'), 'utf8');
    const histJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'history.js'), 'utf8');
    const msgJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'messaging.js'), 'utf8');
    const routerJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'router.js'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'styles', 'tailwind.css'), 'utf8');
    const cssBuilt = fs.readFileSync(path.join(__dirname, '..', 'public', 'vendor', 'tailwind.min.css'), 'utf8');
    const sessionsJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'sessions.js'), 'utf8');
    assert.ok(uiJs.includes('modalTrapListeners'), 'Modal focus trap present in ui.js');
    assert.ok(uiJs.includes('closeFloatingMenus'), 'Shared closeFloatingMenus helper present in ui.js');
    assert.ok(uiJs.includes('animatePanelEntrance'), 'Interactive panel animation helper present in ui.js');
    assert.ok(uiJs.includes('prefersReducedMotion'), 'Reduced-motion helper present in ui.js');
    assert.ok(uiJs.includes('window.Swal'), 'SweetAlert2 toast and confirm integration present in ui.js');
    assert.ok(uiJs.includes('app-swal-toast'), 'SweetAlert2 custom toast theme present in ui.js');
    assert.ok(uiJs.includes('app-swal-popup'), 'SweetAlert2 custom confirm theme present in ui.js');
    assert.ok(uiJs.includes('titleText:'), 'SweetAlert2 uses titleText for safe plain-text rendering');
    assert.ok(uiJs.includes('closeButtonAriaLabel:'), 'SweetAlert2 close button uses Indonesian aria-label');
    assert.ok(htmlBody.includes('id="sessionCardMenuPortal"'), 'Body-level session Kelola menu portal exists in index.html');
    assert.ok(sessionsJs.includes('sessionCardMenuPortal'), 'Session Kelola menu renders via body portal to avoid card transform containing block');
    assert.ok(routerJs.includes('animatePanelEntrance'), 'View transitions wired in router.js');
    assert.ok(routerJs.includes('closeFloatingMenus'), 'Router closes floating menus on route/view change');
    assert.ok(histJs.includes('inboxUnreadMap'), 'Unread thread tracking present in history.js');
    assert.ok(msgJs.includes('applySinglePickedTarget'), 'Single target picker present in messaging.js');
    assert.ok(msgJs.includes('renderSingleTargetSuggestions'), 'Single target inline autocomplete present in messaging.js');
    assert.ok(htmlBody.includes('app-modal-backdrop'), 'Modal backdrop animations wired in index.html');
    assert.ok(htmlBody.includes('app-drawer-panel'), 'Mobile drawer slide class present in index.html');
    assert.ok(cssSrc.includes('prefers-reduced-motion: reduce'), 'Reduced-motion media query present in tailwind.css');
    assert.ok(cssSrc.includes('@keyframes gwPanelEnter'), 'Panel entrance keyframe present in tailwind.css');
    assert.ok(cssSrc.includes('@keyframes gwToastLeave'), 'Toast leave keyframe present in tailwind.css');
    assert.ok(cssBuilt.includes('gwPanelEnter'), 'Compiled CSS includes interactive animation keyframes');
    assert.ok(cssBuilt.includes('gwToastEnter'), 'Compiled CSS includes gwToastEnter keyframe');
    assert.ok(cssBuilt.includes('gwToastLeave'), 'Compiled CSS includes gwToastLeave keyframe');
    assert.ok(cssBuilt.includes('.app-swal-close'), 'Compiled CSS includes .app-swal-close rule');

    // 8. Single Send resolves WhatsApp Group {{nama}} variable automatically from session_groups
    db.upsertSessionGroups('sec-s1', [
      { id: '120363000123@g.us', name: 'Tim IGD RSUD', participantCount: 14 },
    ]);
    SessionManager._setState('sec-s1', { status: 'connected', qrDataUrl: null });
    db.updateSessionStatus('sec-s1', 'connected', { phone_number: '628111000222' });
    const singleGroupRes = await fetch(`${baseUrl}/api/messages/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        session_id: 'sec-s1',
        to: '120363000123@g.us',
        message: 'Halo grup {{nama}}',
        compose: true,
        forceQueue: true,
      }),
    });
    assert.equal(singleGroupRes.status, 202);
    const singleGroupJson = await singleGroupRes.json();
    const singleGroupLog = db.getMessageLogById(singleGroupJson.data.logId);
    assert.equal(singleGroupLog.content, 'Halo grup Tim IGD RSUD');
    await QueueService.drainSessionQueue('sec-s1');
    SessionManager.states.delete('sec-s1');
  } finally {
    if (prevMaxImport === undefined) delete process.env.MAX_IMPORT_CONTACTS;
    else process.env.MAX_IMPORT_CONTACTS = prevMaxImport;
    if (prevMaxTargets === undefined) delete process.env.MAX_CAMPAIGN_TARGETS;
    else process.env.MAX_CAMPAIGN_TARGETS = prevMaxTargets;

    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LiveSelect skips SweetAlert2 internal selects and hidden selects while enhancing regular controls', () => {
  const liveSelectSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'live-select.js'), 'utf8');

  function makeClassList(el) {
    const tokens = () => String(el.className || '').split(/\s+/).filter(Boolean);
    return {
      contains: (c) => tokens().includes(c),
      add: (...cls) => {
        const set = new Set(tokens());
        cls.forEach((c) => set.add(c));
        el.className = [...set].join(' ');
      },
      remove: (...cls) => {
        const drop = new Set(cls);
        el.className = tokens().filter((t) => !drop.has(t)).join(' ');
      },
      toggle: (c, force) => {
        const has = tokens().includes(c);
        const next = force === undefined ? !has : Boolean(force);
        if (next) makeClassList(el).add(c);
        else makeClassList(el).remove(c);
        return next;
      },
    };
  }

  function createEl(tagName, opts = {}) {
    const el = {
      tagName: String(tagName).toUpperCase(),
      id: opts.id || '',
      className: opts.className || '',
      dataset: { ...(opts.dataset || {}) },
      style: { ...(opts.style || {}) },
      hidden: Boolean(opts.hidden),
      disabled: Boolean(opts.disabled),
      children: [],
      options: [],
      selectedIndex: 0,
      parentNode: null,
      attrs: {},
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(newChild, refChild) {
        const idx = this.children.indexOf(refChild);
        newChild.parentNode = this;
        if (idx === -1) this.children.push(newChild);
        else this.children.splice(idx, 0, newChild);
        return newChild;
      },
      addEventListener() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      closest(selector) {
        const wanted = selector.split(',').map((s) => s.trim().replace(/^\./, ''));
        let cur = this;
        while (cur) {
          if (wanted.some((cls) => cur.classList.contains(cls))) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
    };
    el.classList = makeClassList(el);
    return el;
  }

  class MockSelect {
    get value() {
      return this._val ?? '';
    }
    set value(v) {
      this._val = String(v);
    }
  }

  function createSelect(opts = {}) {
    const el = Object.assign(new MockSelect(), createEl('select', opts));
    el.options = opts.options || [{ value: '', textContent: 'Semua' }];
    el.selectedOptions = [el.options[0]];
    el._val = el.options[0]?.value ?? '';
    return el;
  }

  const rootContainer = createEl('div');
  const regularSelect = createSelect({ id: 'regularSel', className: 'app-input text-xs' });
  const optOutSelect = createSelect({ id: 'limitSel', dataset: { noLiveSearch: 'true' } });
  const swalSelect = createSelect({ id: 'swal2-select', className: 'swal2-select', style: { display: 'none' } });
  const swalPopup = createEl('div', { className: 'swal2-popup swal2-toast' });
  const swalChildSelect = createSelect({ id: 'customInsideSwal', className: 'app-input' });
  swalPopup.appendChild(swalSelect);
  swalPopup.appendChild(swalChildSelect);
  const hiddenSelect = createSelect({ id: 'hiddenSel', hidden: true });
  const displayNoneSelect = createSelect({ id: 'noneSel', style: { display: 'none' } });

  [regularSelect, optOutSelect, swalPopup, hiddenSelect, displayNoneSelect].forEach((n) => rootContainer.appendChild(n));

  const sandbox = {
    HTMLSelectElement: MockSelect,
    CSS: { escape: (s) => s },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    window: {
      addEventListener() {},
      matchMedia: () => ({ matches: false }),
    },
    document: {
      body: createEl('body'),
      createElement: (tag) => createEl(tag),
      createElementNS: (_ns, tag) => createEl(tag),
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [regularSelect, optOutSelect, swalSelect, swalChildSelect, hiddenSelect, displayNoneSelect],
    },
    requestAnimationFrame: (cb) => cb(),
  };
  sandbox.window.document = sandbox.document;
  vm.runInNewContext(liveSelectSrc, sandbox);
  sandbox.window.LiveSelect.enhanceAll(sandbox.document);

  assert.equal(regularSelect.dataset.liveSelectEnhanced, '1', 'Regular app select must be enhanced');
  assert.equal(regularSelect.parentNode.classList.contains('live-select-wrap'), true);
  assert.equal(optOutSelect.dataset.liveSelectEnhanced, undefined, 'data-no-live-search select must be skipped');
  assert.equal(swalSelect.dataset.liveSelectEnhanced, undefined, 'SweetAlert2 .swal2-select must be skipped');
  assert.equal(swalChildSelect.dataset.liveSelectEnhanced, undefined, 'Select inside .swal2-popup must be skipped');
  assert.equal(hiddenSelect.dataset.liveSelectEnhanced, undefined, 'Hidden-attribute select must be skipped');
  assert.equal(displayNoneSelect.dataset.liveSelectEnhanced, undefined, 'display:none select must be skipped');
});
