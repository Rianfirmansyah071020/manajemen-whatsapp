const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.REDIS_ENABLED = 'false';
process.env.MASTER_API_KEY = 'stage2-master-key';
process.env.AUTH_TOKEN_SECRET = 'stage2-jwt-secret';
process.env.INITIAL_ADMIN_USERNAME = 'admin';
process.env.INITIAL_ADMIN_PASSWORD = 'admin12345';

const db = require('../src/config/db');
const QueueService = require('../src/services/QueueService');
const { createApp } = require('../src/app');

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function extractExports(sourceText) {
  const names = new Set();
  for (const m of sourceText.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([a-zA-Z0-9_$]+)/g)) {
    names.add(m[1]);
  }
  for (const m of sourceText.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const aliasSplit = part.trim().split(/\s+as\s+/);
      const exported = (aliasSplit[1] || aliasSplit[0] || '').trim();
      if (exported) names.add(exported);
    }
  }
  return names;
}

function relativeLuminance(hex) {
  const clean = hex.replace('#', '');
  const nums = [0, 2, 4].map((i) => {
    const c = parseInt(clean.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * nums[0] + 0.7152 * nums[1] + 0.0722 * nums[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssVarsBlock(blockText) {
  const vars = {};
  for (const m of blockText.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    vars[m[1]] = m[2].toLowerCase();
  }
  return vars;
}

test('Stage 2: UI structural integrity, ESM graph, WCAG contrast, pagination defaults & CSS bundle', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const htmlPath = path.join(rootDir, 'public', 'index.html');
  const cssSrcPath = path.join(rootDir, 'src', 'styles', 'tailwind.css');
  const cssPath = path.join(rootDir, 'public', 'vendor', 'tailwind.min.css');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const cssSrc = fs.readFileSync(cssSrcPath, 'utf8');
  const css = fs.readFileSync(cssPath, 'utf8');
  const jsFiles = collectJsFiles(path.join(rootDir, 'public', 'js'));

  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const dynamicIds = new Set();
  const byIdCalls = new Set();

  // Check ES module imports against actual module exports
  const esmFiles = [
    path.join(rootDir, 'public', 'js', 'app.js'),
    ...collectJsFiles(path.join(rootDir, 'public', 'js', 'modules')),
  ];
  const exportMap = new Map();
  for (const f of esmFiles) {
    exportMap.set(path.resolve(f), extractExports(fs.readFileSync(f, 'utf8')));
  }
  for (const f of esmFiles) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
      const targetPath = path.resolve(path.dirname(f), m[2]);
      const exportsSet = exportMap.get(targetPath);
      assert.ok(exportsSet, `Missing ESM module target ${m[2]} imported by ${path.basename(f)}`);
      for (const spec of m[1].split(',')) {
        const imported = spec.trim().split(/\s+as\s+/)[0].trim();
        if (imported) {
          assert.ok(exportsSet.has(imported), `Export "${imported}" missing in ${path.basename(targetPath)} (imported by ${path.basename(f)})`);
        }
      }
    }
  }

  for (const filePath of jsFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(content.includes('\u2014'), false, `Zero em dashes in ${path.basename(filePath)}`);
    assert.equal(content.includes('text-[10px]'), false, `Avoid <11px micro text in ${path.basename(filePath)}`);

    for (const m of content.matchAll(/\bid="([^"$]+)"/g)) {
      dynamicIds.add(m[1]);
    }
    for (const m of content.matchAll(/\bbyId\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      byIdCalls.add(m[1]);
    }
  }

  assert.equal(html.includes('\u2014'), false, 'Zero em dashes in index.html');
  assert.equal(html.includes('text-[10px]'), false, 'Avoid <11px micro text in index.html');
  assert.equal(html.includes('cdn.tailwindcss.com'), false, 'No external Tailwind CDN');

  const missingIds = [...byIdCalls].filter((id) => !htmlIds.has(id) && !dynamicIds.has(id));
  assert.deepEqual(missingIds, [], 'Every static byId() reference resolves in HTML or dynamic builders');

  const expectedPaginationBars = [
    'sessionsPaginationBar',
    'historyPaginationBar',
    'contactsPaginationBar',
    'groupsPaginationBar',
    'groupsModalPaginationBar',
    'campaignsPaginationBar',
    'campaignRunsPaginationBar',
    'templatesPaginationBar',
    'autoRepliesPaginationBar',
    'webhookLogsPaginationBar',
    'usersPaginationBar',
    'auditLogsPaginationBar',
  ];
  for (const barId of expectedPaginationBars) {
    assert.ok(htmlIds.has(barId), `Missing pagination bar container #${barId}`);
  }

  for (const cls of [
    '.app-table',
    '.app-pagination-bar',
    '.app-limit-select',
    '.app-banner-slim',
    '.app-kpi-tile',
    '.app-sidebar-shell',
    '.app-topbar-pill',
    '.app-kpi-icon-circle',
    '.app-sidebar-promo',
    '.app-horizon-bar-grad',
  ]) {
    assert.ok(css.includes(cls), `Compiled CSS bundle includes ${cls}`);
  }

  for (const dashId of [
    'dashboardQuickSearchInput',
    'analyticsTrendLineBox',
    'analyticsDailyCapsuleBox',
    'metricInboundTotal',
    'metricAutoReplyHits',
  ]) {
    assert.ok(htmlIds.has(dashId), `Missing Horizon dashboard element #${dashId}`);
  }

  // Verify WCAG AA contrast on all color token pairs in Light (:root) and Dark (html.dark) themes
  const rootMatch = cssSrc.match(/:root\s*\{([^}]+)\}/);
  const darkMatch = cssSrc.match(/html\.dark\s*\{([^}]+)\}/);
  assert.ok(rootMatch && darkMatch, 'Both :root and html.dark token blocks exist');
  for (const [modeName, vars] of [
    ['light', parseCssVarsBlock(rootMatch[1])],
    ['dark', parseCssVarsBlock(darkMatch[1])],
  ]) {
    assert.ok(contrastRatio(vars['--text-primary'], vars['--bg-surface']) >= 4.5, `${modeName} text-primary/surface`);
    assert.ok(contrastRatio(vars['--text-secondary'], vars['--bg-subtle']) >= 4.5, `${modeName} text-secondary/subtle`);
    assert.ok(contrastRatio(vars['--text-muted'], vars['--bg-subtle']) >= 4.5, `${modeName} text-muted/subtle`);
    assert.ok(contrastRatio(vars['--brand-ink'], vars['--brand-primary']) >= 4.5, `${modeName} brand button`);
    assert.ok(contrastRatio(vars['--brand-surface-text'], vars['--brand-surface']) >= 4.5, `${modeName} brand tint`);
    assert.ok(contrastRatio(vars['--amber-text'], vars['--amber-surface']) >= 4.5, `${modeName} amber alert`);
    assert.ok(contrastRatio(vars['--danger-text'], vars['--danger-surface']) >= 4.5, `${modeName} danger alert`);
    assert.ok(contrastRatio(vars['--danger-solid-ink'], vars['--danger-solid']) >= 4.5, `${modeName} danger button`);
    assert.ok(contrastRatio(vars['--border-control'], vars['--bg-surface']) >= 3.0, `${modeName} border-control/surface`);
  }

  const stateJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'state.js'), 'utf8');
  const uiJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'ui.js'), 'utf8');
  const pickerJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'target-picker.js'), 'utf8');
  const authJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'auth.js'), 'utf8');
  const sessionsJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'sessions.js'), 'utf8');
  const automationJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'automation.js'), 'utf8');
  const routerJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'router.js'), 'utf8');
  const clientAppJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'app.js'), 'utf8');
  assert.ok(stateJs.includes('createDefaultPagination(25)'), 'Default pagination limit is 25');
  assert.ok(stateJs.includes('isBootstrappingRoute: false'), 'State tracks route bootstrap flag');
  assert.ok(authJs.includes('state.isBootstrappingRoute = true'), 'Bootstrap defers view analytics until target view resolves');
  assert.ok(clientAppJs.includes("registerViewLoader('dasbor'"), 'Dasbor view loader fetches analytics cleanly');
  assert.ok(sessionsJs.includes("state.activeView === 'dasbor' && !state.isBootstrappingRoute"), 'loadSessions skips analytics outside active dasbor view or during bootstrap');
  assert.ok(sessionsJs.includes('if (err?.isAborted) return;'), 'Analytics ignores view-switch abort errors');
  assert.ok(automationJs.includes('inflightTokenOptionsPromise'), 'Message token options deduplicate concurrent fetches');
  assert.ok(
    routerJs.includes("mainContent.className = 'w-full lg:pl-[276px]'") &&
      routerJs.includes("'px-4', 'sm:px-6', 'lg:px-8'") &&
      html.includes('id="dashboardWorkspace" class="hidden max-w-[1440px] mx-auto w-full px-4 sm:px-6 lg:px-8'),
    'Sidebar clearance lg:pl-[276px] stays separate from inner dashboard px gutter'
  );
  assert.ok(uiJs.includes('PAGINATION_LIMITS = [10, 25, 50, 100]'), 'Limit selector provides 10/25/50/100');
  assert.ok(uiJs.includes('data-pg-limit data-no-live-search="true"'), 'Pagination limit select skips LiveSelect portal');
  assert.ok(pickerJs.includes('PAGE_LIMIT = 50'), 'Target picker paginates by 50 instead of preloading 2500');
  assert.equal(pickerJs.includes('limit=500'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-stage2-ui-'));
  const dbPath = path.join(tmpDir, 'stage2.db');
  const { server } = createApp({ dbPath });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const dashRes = await fetch(`${baseUrl}/dashboard`);
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes('id="messageDetailModal"'));
    assert.ok(dashHtml.includes('id="btnSessionsViewTable"'));

    const cssRes = await fetch(`${baseUrl}/vendor/tailwind.min.css`);
    assert.equal(cssRes.status, 200);
    assert.ok((await cssRes.text()).includes('.app-pagination-bar'));
  } finally {
    await QueueService.shutdown();
    await new Promise((resolve) => server.close(resolve));
    db.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
