const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
if (process.env.REDIS_ENABLED === undefined) process.env.REDIS_ENABLED = 'false';

test('Top bar merges Logout, User Name, and Administrator Gateway card into a single accessible account dropdown', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
  const routerJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'router.js'), 'utf8');
  const uiJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'modules', 'ui.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(process.cwd(), 'public', 'js', 'app.js'), 'utf8');
  const cssBuilt = fs.readFileSync(path.join(process.cwd(), 'public', 'vendor', 'tailwind.min.css'), 'utf8');

  // 1. Unified dropdown structure inside topbar pill
  const wrapIdx = html.indexOf('id="userAccountDropdownWrap"');
  const triggerIdx = html.indexOf('id="btnUserAccountMenu"');
  const panelIdx = html.indexOf('id="userAccountMenuPanel"');
  const summaryIdx = html.indexOf('id="userAccountMenuSummary"');
  const profileBtnIdx = html.indexOf('id="btnProfileModal"');
  const apiBtnIdx = html.indexOf('id="btnAccountApiAccess"');
  const logoutBtnIdx = html.indexOf('id="btnLogoutAuth"');

  assert.ok(wrapIdx > 0, 'Top bar has #userAccountDropdownWrap');
  assert.ok(triggerIdx > wrapIdx, '#btnUserAccountMenu is inside #userAccountDropdownWrap');
  assert.ok(panelIdx > triggerIdx, '#userAccountMenuPanel follows #btnUserAccountMenu');
  assert.ok(summaryIdx > panelIdx, '#userAccountMenuSummary is inside dropdown panel');
  assert.ok(profileBtnIdx > summaryIdx, '#btnProfileModal (Kelola Profil & 2FA) is unified in account dropdown');
  assert.ok(apiBtnIdx > profileBtnIdx, '#btnAccountApiAccess (Webhook & API) is unified in account dropdown');
  assert.ok(logoutBtnIdx > apiBtnIdx, '#btnLogoutAuth (Keluar dari Konsol) is unified in account dropdown');

  // Accessible attributes & tap-target classes
  assert.match(html, /id="btnUserAccountMenu"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"[^>]*aria-controls="userAccountMenuPanel"/);
  assert.match(html, /id="userAccountMenuPanel"[^>]*role="menu"/);
  assert.match(html, /id="dashboardQuickSearchWrap"[^>]*w-44 lg:w-52 xl:w-64/);
  assert.ok(!html.includes('id="sidebarAccountSummary"'), 'Desktop sidebar duplicate card #sidebarAccountSummary removed');
  assert.ok(html.includes('id="mobileDrawerAccountBox"'), 'Mobile drawer account box retained');

  // 2. JS integration & CSS output
  assert.match(routerJs, /function getAccountDisplayMeta\(\)/);
  assert.match(routerJs, /function renderAccountMenuSummary\(/);
  assert.match(routerJs, /export function toggleUserAccountMenu\(/);
  assert.match(uiJs, /byId\('userAccountMenuPanel'\)\?\.classList\.add\('hidden'\)/);
  assert.match(appJs, /byId\('btnUserAccountMenu'\)\?\.addEventListener\('click'/);
  assert.match(appJs, /toggleUserAccountMenu\(false\)/);
  assert.ok(cssBuilt.includes('.app-topbar-account-trigger'));
  assert.ok(cssBuilt.includes('.app-topbar-menu'));
  assert.ok(cssBuilt.includes('.app-topbar-menu-header'));
});
