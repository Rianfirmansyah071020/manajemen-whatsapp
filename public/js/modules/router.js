import { MENU_ITEMS, VALID_ROUTES, state } from './state.js';
import { animatePanelEntrance, byId, closeFloatingMenus, closeModal, refreshIcons, updateSocketBadge } from './ui.js';
import { registerViewSignalProvider } from './api.js';

const { escapeHtml } = window.GwUtils;

const viewLoaders = new Map();
let policyUiRenderer = () => {};
let lastNavSignature = '';
let viewAbortController = typeof AbortController === 'function' ? new AbortController() : null;

registerViewSignalProvider(() => viewAbortController?.signal || null);

export function registerViewLoader(viewId, loaderFn) {
  viewLoaders.set(viewId, loaderFn);
}

export function registerPolicyUiRenderer(fn) {
  policyUiRenderer = fn;
}

export function isAdminRole() {
  return state.role === 'admin' || state.role === 'master';
}

export function canCreateSession() {
  if (isAdminRole()) return true;
  if (state.authType === 'user' && state.currentUser) {
    return Boolean(state.currentUser.can_create_sessions);
  }
  return false;
}

export function normalizeRoutePath(rawPath) {
  const clean = String(rawPath || '/').replace(/\/+$/, '') || '/';
  return VALID_ROUTES.has(clean) ? clean : '/';
}

export function renderPublicNavHighlights() {
  const hideGuest = Boolean(state.authType);
  document.querySelectorAll('[data-public-nav]').forEach((link) => {
    const target = link.dataset.publicNav;
    const isCurrent = state.currentRoute === target;
    link.setAttribute('aria-current', isCurrent ? 'page' : 'false');
    if (target === '/register') {
      link.className = isCurrent
        ? 'app-btn app-btn-primary text-sm px-2.5 xl:px-4 ring-2 ring-[var(--brand-primary)]/40'
        : 'app-btn app-btn-primary text-sm px-2.5 xl:px-4';
    } else if (isCurrent) {
      link.className =
        'app-btn app-btn-secondary text-sm px-2.5 xl:px-3.5 border-[var(--brand-primary)] bg-[var(--brand-surface)] text-[var(--brand-surface-text)]';
    } else {
      link.className = 'app-btn app-btn-ghost text-sm px-2.5 xl:px-3.5';
    }
    if (hideGuest && link.dataset.publicGuest === 'true') {
      link.classList.add('hidden');
    }
  });
  document.querySelectorAll('[data-home-anchor]').forEach((link) => {
    link.classList.toggle('hidden', state.currentRoute !== '/');
  });
}

function buildHomeSectionNavHtml() {
  if (state.currentRoute !== '/') return '';
  const anchors = [
    { id: 'kapabilitas', label: 'Kapabilitas', icon: 'layers' },
    { id: 'alur-kerja', label: 'Alur Kerja', icon: 'git-branch' },
    { id: 'studi-kasus', label: 'Demo & API', icon: 'terminal' },
  ];
  return `
    <div class="space-y-1 pb-2 mb-2 border-b border-[var(--border-subtle)]">
      <p class="px-3 pt-1 text-[11px] font-bold uppercase tracking-wide app-text-muted">Jelajahi Beranda</p>
      ${anchors
        .map(
          (a) => `
            <a
              href="#${a.id}"
              data-home-anchor="${a.id}"
              data-mobile-nav="true"
              class="app-nav-item"
            >
              <i data-lucide="${a.icon}" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
              <span class="truncate">${a.label}</span>
            </a>
          `
        )
        .join('')}
    </div>
  `;
}

function getInitials(label) {
  const words = String(label || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'AK';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

function resolveActiveSearchInputId() {
  if (state.activeView === 'dasbor') return 'sessionSearchInput';
  if (state.activeView === 'kirim') {
    return state.activeSendTab === 'schedule' ? 'campSearchInput' : null;
  }
  if (state.activeView === 'kontak') {
    if (state.activeKontakSubtab === 'blocked') return null;
    return state.activeKontakSubtab === 'groups' ? 'groupSearchInput' : 'contactSearchInput';
  }
  if (state.activeView === 'riwayat') {
    if (state.activeRiwayatSubtab === 'inbox') return 'inboxSearchInput';
    if (state.activeRiwayatSubtab === 'api-logs') return 'apiLogQueryInput';
    return 'histQueryInput';
  }
  if (state.activeView === 'otomasi') {
    if (state.activeOtomasiSubtab === 'autoreply') return 'arSearchInput';
    if (state.activeOtomasiSubtab === 'tokens') return 'tokenSearchInput';
    if (state.activeOtomasiSubtab === 'flows') return null;
    return 'templateSearchInput';
  }
  if (state.activeView === 'integrasi') return 'apiExplorerSearchInput';
  if (state.activeView === 'sistem') {
    if (state.activeSistemSubtab === 'metrics') return 'auditSearchInput';
    if (state.activeSistemSubtab === 'settings') return null;
    return 'userSearchInput';
  }
  return 'sessionSearchInput';
}

function syncQuickSearchFromActiveView() {
  const quickEl = byId('dashboardQuickSearchInput');
  if (!quickEl) return;
  const targetId = resolveActiveSearchInputId();
  const targetInput = targetId ? byId(targetId) : null;
  if (!targetInput) {
    quickEl.value = '';
    quickEl.disabled = true;
    quickEl.placeholder = 'Tidak ada filter pencarian di tab ini';
    return;
  }
  quickEl.disabled = false;
  quickEl.placeholder = targetInput.placeholder || 'Cari cepat di halaman ini...';
  quickEl.value = targetInput.value || '';
}

function getAccountDisplayMeta() {
  if (state.authType === 'user' && state.currentUser) {
    const u = state.currentUser;
    const roleLabel = u.role === 'admin' ? 'Administrator' : 'Operator';
    const initials = getInitials(u.full_name || u.username);
    const owned = Number(state.quota?.ownedCount ?? 0);
    const maxSess = Number(u.max_sessions || 0);
    const showQuotaBar = u.role !== 'admin' && u.can_create_sessions && maxSess > 0;
    const quotaPct = showQuotaBar ? Math.min(100, Math.round((owned / maxSess) * 100)) : 0;
    const quotaLine =
      u.role === 'admin'
        ? 'Akses penuh semua sesi'
        : u.can_create_sessions
          ? `Kuota sesi: ${owned} / ${maxSess === 0 ? 'Bebas' : maxSess}`
          : 'Sesi ditugaskan Admin';

    return {
      isUser: true,
      initials,
      displayName: u.full_name || u.username,
      subLine: `@${u.username} | ${roleLabel}`,
      quotaLine,
      showQuotaBar,
      quotaPct,
    };
  }

  const roleLabel = state.role === 'master' ? 'Master API Key' : `API Key (${state.role})`;
  return {
    isUser: false,
    initials: 'AK',
    displayName: roleLabel,
    subLine: 'Autentikasi via X-API-Key',
    quotaLine: state.role === 'master' ? 'Akses Master Key penuh' : `Scope akses: ${state.role || 'terbatas'}`,
    showQuotaBar: false,
    quotaPct: 0,
  };
}

function renderAccountMenuSummary(targetEl) {
  if (!targetEl) return;
  if (!state.authType) {
    targetEl.innerHTML = '';
    return;
  }
  const meta = getAccountDisplayMeta();
  targetEl.innerHTML = `
    <div class="flex items-center gap-3 min-w-0">
      <span class="w-10 h-10 rounded-full bg-white/20 border border-white/30 flex items-center justify-center font-mono font-bold text-sm text-white shrink-0" aria-hidden="true">${escapeHtml(meta.initials)}</span>
      <div class="min-w-0 flex-1">
        <p class="font-bold text-sm text-white truncate">${escapeHtml(meta.displayName)}</p>
        <p class="font-mono text-[11px] text-white/85 truncate">${escapeHtml(meta.subLine)}</p>
      </div>
    </div>
    <div class="mt-2.5 pt-2.5 border-t border-white/20 space-y-1.5">
      <p class="text-[11px] font-medium text-white/95 tabular-nums">${escapeHtml(meta.quotaLine)}</p>
      ${
        meta.showQuotaBar
          ? `<div class="w-full h-1.5 rounded-full bg-white/25 overflow-hidden">
               <div class="h-full rounded-full bg-white" style="width: ${meta.quotaPct}%"></div>
             </div>`
          : ''
      }
    </div>
  `;
}

export function toggleUserAccountMenu(forceOpen = null) {
  const panel = byId('userAccountMenuPanel');
  const trigger = byId('btnUserAccountMenu');
  const chevron = byId('userAccountChevron');
  if (!panel || !trigger) return false;
  const isCurrentlyHidden = panel.classList.contains('hidden');
  const nextOpen = typeof forceOpen === 'boolean' ? forceOpen : isCurrentlyHidden;
  if (nextOpen) {
    closeFloatingMenus();
    panel.classList.remove('hidden');
    trigger.setAttribute('aria-expanded', 'true');
    chevron?.classList.add('rotate-180');
  } else {
    panel.classList.add('hidden');
    trigger.setAttribute('aria-expanded', 'false');
    chevron?.classList.remove('rotate-180');
  }
  return nextOpen;
}

function renderSidebarAccountCard(targetEl) {
  if (!targetEl) return;
  if (!state.authType) {
    targetEl.classList.add('hidden');
    targetEl.innerHTML = '';
    return;
  }

  targetEl.classList.remove('hidden');
  const meta = getAccountDisplayMeta();
  targetEl.innerHTML = `
    <div class="flex items-center gap-2.5 min-w-0">
      <span class="w-9 h-9 rounded-full bg-[var(--brand-surface)] text-[var(--brand-surface-text)] border border-[var(--brand-border-soft)] flex items-center justify-center font-mono font-bold text-xs shrink-0" aria-hidden="true">${escapeHtml(meta.initials)}</span>
      <div class="min-w-0 flex-1">
        <p class="font-bold app-text-primary truncate">${escapeHtml(meta.displayName)}</p>
        <p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(meta.subLine)}</p>
      </div>
    </div>
    <div class="space-y-1.5 pt-1">
      <p class="text-[11px] app-text-secondary tabular-nums">${escapeHtml(meta.quotaLine)}</p>
      ${
        meta.showQuotaBar
          ? `<div class="w-full h-1.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] overflow-hidden">
               <div class="h-full rounded-full ${meta.quotaPct >= 100 ? 'bg-[var(--danger-solid)]' : 'bg-[var(--brand-primary)]'}" style="width: ${meta.quotaPct}%"></div>
             </div>`
          : ''
      }
    </div>
    ${
      targetEl.id === 'mobileDrawerAccountBox'
        ? meta.isUser
          ? `<div class="flex gap-2 pt-2">
               <button type="button" data-drawer-action="profile" class="app-btn app-btn-sm app-btn-secondary flex-1">Profil</button>
               <button type="button" data-drawer-action="logout" class="app-btn app-btn-sm app-btn-danger flex-1">Keluar</button>
             </div>`
          : `<div class="flex gap-2 pt-2">
               <button type="button" data-drawer-action="integrasi" class="app-btn app-btn-sm app-btn-secondary flex-1">API</button>
               <button type="button" data-drawer-action="logout" class="app-btn app-btn-sm app-btn-danger flex-1">Keluar</button>
             </div>`
        : ''
    }
  `;
}

export function getTotalInboxUnread() {
  let total = 0;
  if (state.inboxSessionUnreadTotals instanceof Map) {
    for (const val of state.inboxSessionUnreadTotals.values()) {
      total += Number(val || 0);
    }
  }
  return total;
}

export function getTotalSidebarMessages() {
  return Math.max(0, Number(state.totalMessageCount || 0));
}

export function renderNavMenus() {
  const desktopNavList = byId('desktopNavList');
  const mobileNavList = byId('mobileNavList');
  const topbarAccountSummary = byId('userAccountMenuSummary');
  const mobileAccount = byId('mobileDrawerAccountBox');
  const loggedIn = Boolean(state.authType);

  if (!loggedIn) {
    const publicItems = [
      { route: '/', label: 'Beranda', icon: 'home' },
      { route: '/login', label: 'Masuk ke Konsol', icon: 'log-in' },
      { route: '/register', label: 'Daftar Akun Pengguna', icon: 'user-plus' },
    ];
    if (desktopNavList) desktopNavList.innerHTML = '';
    if (mobileNavList) {
      mobileNavList.innerHTML =
        buildHomeSectionNavHtml() +
        publicItems
          .map((item) => {
            const active = state.currentRoute === item.route;
            return `
              <a
                href="${item.route}"
                data-route="${item.route}"
                data-mobile-nav="true"
                class="app-nav-item ${active ? 'is-active' : ''}"
              >
                <i data-lucide="${item.icon}" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                <span class="truncate">${escapeHtml(item.label)}</span>
              </a>
            `;
          })
          .join('');
    }
    renderAccountMenuSummary(topbarAccountSummary);
    renderSidebarAccountCard(mobileAccount);
    lastNavSignature = `home:${state.currentRoute}:${Boolean(state.authType)}`;
    if (desktopNavList) refreshIcons(desktopNavList);
    if (mobileNavList) refreshIcons(mobileNavList);
    return;
  }

  const admin = isAdminRole();
  const totalMessages = getTotalSidebarMessages();
  const nextSignature = `dash:${state.currentRoute}:${state.activeView}:${admin}`;
  if (
    lastNavSignature === nextSignature &&
    desktopNavList?.querySelector('[data-nav-view="riwayat"]')
  ) {
    const countText = String(totalMessages);
    for (const root of [desktopNavList, mobileNavList]) {
      if (!root) continue;
      const riwayatBtn = root.querySelector('[data-nav-view="riwayat"]');
      if (!riwayatBtn) continue;
      let pill = riwayatBtn.querySelector('[data-nav-unread-pill]');
      if (totalMessages > 0) {
        if (!pill) {
          pill = document.createElement('span');
          pill.setAttribute('data-nav-unread-pill', '1');
          pill.className =
            'ml-auto shrink-0 px-1.5 py-0.5 rounded-full bg-[var(--danger-solid)] text-[var(--danger-solid-ink)] font-mono text-[11px] font-bold tabular-nums';
          riwayatBtn.appendChild(pill);
        }
        pill.title = `Total semua pesan: ${totalMessages}`;
        if (pill.textContent !== countText) pill.textContent = countText;
      } else if (pill) {
        pill.remove();
      }
    }
    renderAccountMenuSummary(topbarAccountSummary);
    renderSidebarAccountCard(mobileAccount);
    return;
  }
  lastNavSignature = nextSignature;

  const allowedItems = MENU_ITEMS.filter((item) => !item.adminOnly || admin);
  const groups = [];
  for (const item of allowedItems) {
    let g = groups.find((x) => x.name === item.group);
    if (!g) {
      g = { name: item.group, items: [] };
      groups.push(g);
    }
    g.items.push(item);
  }

  const buildNavHtml = (isMobile) =>
    groups
      .map(
        (grp) => `
          <div class="space-y-1">
            <p class="px-3 pt-1 text-[11px] font-bold uppercase tracking-wide app-text-muted">${escapeHtml(grp.name)}</p>
            ${grp.items
              .map((item) => {
                const active = state.currentRoute === '/dashboard' && state.activeView === item.id;
                const unreadPill =
                  item.id === 'riwayat' && totalMessages > 0
                    ? `<span data-nav-unread-pill="1" title="Total semua pesan: ${totalMessages}" class="ml-auto shrink-0 px-1.5 py-0.5 rounded-full bg-[var(--danger-solid)] text-[var(--danger-solid-ink)] font-mono text-[11px] font-bold tabular-nums">${totalMessages}</span>`
                    : '';
                return `
                  <button
                    type="button"
                    data-nav-view="${item.id}"
                    ${isMobile ? 'data-mobile-nav="true"' : ''}
                    class="app-nav-item ${active ? 'is-active' : ''}"
                  >
                    <i data-lucide="${item.icon}" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                    <span class="truncate flex-1 text-left">${escapeHtml(item.label)}</span>
                    ${unreadPill}
                  </button>
                `;
              })
              .join('')}
          </div>
        `
      )
      .join('') +
    `
      <div class="pt-3 mt-2 border-t border-[var(--border-subtle)]">
        <a
          href="/"
          data-route="/"
          ${isMobile ? 'data-mobile-nav="true"' : ''}
          class="app-nav-item"
        >
          <i data-lucide="home" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
          <span class="truncate">Halaman Utama</span>
        </a>
      </div>
    `;

  if (desktopNavList) {
    desktopNavList.innerHTML = buildNavHtml(false);
    refreshIcons(desktopNavList);
  }
  if (mobileNavList) {
    mobileNavList.innerHTML = buildHomeSectionNavHtml() + buildNavHtml(true);
    refreshIcons(mobileNavList);
  }
  renderAccountMenuSummary(topbarAccountSummary);
  renderSidebarAccountCard(mobileAccount);
}

export function updateAuthChrome() {
  const loggedIn = Boolean(state.authType);
  const mainHeader = byId('mainHeader');
  const headerInner = byId('headerInnerContainer');
  const headerPublicBrandLink = byId('headerPublicBrandLink');
  const headerDashboardHero = byId('headerDashboardHero');
  const headerBreadcrumbPath = byId('headerBreadcrumbPath');
  const headerPillWrap = byId('headerPillWrap');
  const dashboardQuickSearchWrap = byId('dashboardQuickSearchWrap');
  const mainContent = byId('main-content');
  const homeView = byId('homeView');
  const loginView = byId('loginView');
  const registerView = byId('registerView');
  const dashboardWorkspace = byId('dashboardWorkspace');
  const publicNavLinks = byId('publicNavLinks');
  const btnOpenDashboard = byId('btnOpenDashboard');
  const userAccountDropdownWrap = byId('userAccountDropdownWrap');
  const btnProfileModal = byId('btnProfileModal');
  const btnAccountApiAccess = byId('btnAccountApiAccess');
  const headerPillDivider = byId('headerPillDivider');
  const btnNewSession = byId('btnNewSession');
  const btnNewSessionLabel = byId('btnNewSessionLabel');
  const defaultPasswordBanner = byId('defaultPasswordBanner');
  const socketStatusBadge = byId('socketStatusBadge');
  const btnMobileMenu = byId('btnMobileMenu');
  const headerViewCrumb = byId('headerViewCrumb');
  const homeGuestCtaGroup = byId('homeGuestCtaGroup');
  const homeAuthCtaGroup = byId('homeAuthCtaGroup');
  const homeSignedInBanner = byId('homeSignedInBanner');
  const authRoleLabel = byId('authRoleLabel');
  const operatorNoticeBanner = byId('operatorNoticeBanner');
  const btnEmptyAddSession = byId('btnEmptyAddSession');

  const applyPublicHeaderMode = () => {
    if (mainHeader) {
      mainHeader.className =
        'sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--header-glass)] backdrop-blur-xl';
    }
    if (headerInner) {
      headerInner.className =
        'max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-2 sm:gap-3';
    }
    if (headerPublicBrandLink) headerPublicBrandLink.classList.remove('hidden');
    if (headerDashboardHero) headerDashboardHero.classList.add('hidden');
    if (headerPillWrap) headerPillWrap.className = 'flex items-center gap-1.5 sm:gap-2 shrink-0';
    if (dashboardQuickSearchWrap) {
      dashboardQuickSearchWrap.classList.add('hidden');
      dashboardQuickSearchWrap.classList.remove('md:block');
    }
  };

  if (!loggedIn) {
    applyPublicHeaderMode();
    if (state.currentRoute === '/dashboard') {
      state.currentRoute = '/login';
      if (normalizeRoutePath(window.location.pathname) !== '/login') {
        window.history.replaceState({ path: '/login' }, '', '/login');
      }
    }
    const route = VALID_ROUTES.has(state.currentRoute) ? state.currentRoute : '/';
    if (mainContent) {
      mainContent.className = ['/', '/login', '/register'].includes(route)
        ? 'w-full min-h-[calc(100vh-4rem)]'
        : 'max-w-[1520px] mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-7';
    }
    if (homeView) {
      const wasHidden = homeView.classList.contains('hidden');
      homeView.classList.toggle('hidden', route !== '/');
      if (route === '/' && wasHidden) animatePanelEntrance(homeView);
    }
    if (loginView) {
      const wasHidden = loginView.classList.contains('hidden');
      loginView.classList.toggle('hidden', route !== '/login');
      if (route === '/login' && wasHidden) animatePanelEntrance(loginView);
    }
    if (registerView) {
      const wasHidden = registerView.classList.contains('hidden');
      registerView.classList.toggle('hidden', route !== '/register');
      if (route === '/register' && wasHidden) animatePanelEntrance(registerView);
    }
    if (dashboardWorkspace) dashboardWorkspace.classList.add('hidden');
    if (homeGuestCtaGroup) homeGuestCtaGroup.classList.remove('hidden');
    if (homeAuthCtaGroup) homeAuthCtaGroup.classList.add('hidden');

    if (publicNavLinks) {
      publicNavLinks.classList.add('hidden', 'md:flex');
      publicNavLinks.querySelectorAll('[data-public-guest="true"]').forEach((el) => el.classList.remove('hidden'));
    }
    if (btnOpenDashboard) btnOpenDashboard.classList.add('hidden');
    if (userAccountDropdownWrap) userAccountDropdownWrap.classList.add('hidden');
    if (headerPillDivider) {
      headerPillDivider.classList.add('hidden');
      headerPillDivider.classList.remove('sm:block');
    }
    toggleUserAccountMenu(false);
    if (btnNewSession) btnNewSession.classList.add('hidden');
    if (defaultPasswordBanner) defaultPasswordBanner.classList.add('hidden');
    if (socketStatusBadge) {
      socketStatusBadge.classList.add('hidden');
      socketStatusBadge.classList.remove('sm:inline-flex');
    }
    if (headerViewCrumb) {
      headerViewCrumb.textContent = '';
      headerViewCrumb.classList.add('hidden');
    }

    if (btnMobileMenu) {
      btnMobileMenu.classList.remove('hidden', 'lg:hidden');
      btnMobileMenu.classList.add('md:hidden');
    }

    if (route === '/login') document.title = 'Masuk | wa-multi-gateway';
    else if (route === '/register') document.title = 'Daftar Akun | wa-multi-gateway';
    else document.title = 'wa-multi-gateway | Gateway Multi-Akun WhatsApp & Antrean Terjadwal';

    renderPublicNavHighlights();
    policyUiRenderer();
    renderNavMenus();
    updateSocketBadge(false, 'Belum Masuk');
    return;
  }

  if (state.currentRoute === '/login' || state.currentRoute === '/register') {
    state.currentRoute = '/dashboard';
    if (normalizeRoutePath(window.location.pathname) !== '/dashboard') {
      window.history.replaceState({ path: '/dashboard' }, '', '/dashboard');
    }
  }

  const onHomePage = state.currentRoute === '/';
  const onDashboard = !onHomePage;
  if (onDashboard) {
    if (mainHeader) {
      mainHeader.className = 'sticky top-0 z-30 lg:pl-[276px] bg-[var(--header-glass)] backdrop-blur-xl';
    }
    if (headerInner) {
      headerInner.className =
        'max-w-[1440px] mx-auto w-full px-4 sm:px-6 lg:px-8 py-3 lg:pt-5 lg:pb-3 flex items-center justify-between gap-3';
    }
    if (headerPublicBrandLink) headerPublicBrandLink.classList.add('hidden');
    if (headerDashboardHero) headerDashboardHero.classList.remove('hidden');
    if (headerPillWrap) {
      headerPillWrap.className = 'app-topbar-pill flex items-center gap-1.5 sm:gap-2 shrink-0 px-2 py-1.5';
    }
    if (dashboardQuickSearchWrap) {
      dashboardQuickSearchWrap.classList.add('hidden', 'md:block');
    }
    if (mainContent) {
      mainContent.className = 'w-full lg:pl-[276px]';
    }
    if (dashboardWorkspace) {
      dashboardWorkspace.classList.add('max-w-[1440px]', 'mx-auto', 'w-full', 'px-4', 'sm:px-6', 'lg:px-8', 'pt-1', 'pb-8');
    }
  } else {
    applyPublicHeaderMode();
    if (mainContent) {
      mainContent.className = 'w-full min-h-[calc(100vh-4rem)]';
    }
  }
  if (homeView) {
    const wasHidden = homeView.classList.contains('hidden');
    homeView.classList.toggle('hidden', !onHomePage);
    if (onHomePage && wasHidden) animatePanelEntrance(homeView);
  }
  if (dashboardWorkspace) {
    const wasHidden = dashboardWorkspace.classList.contains('hidden');
    dashboardWorkspace.classList.toggle('hidden', onHomePage);
    if (!onHomePage && wasHidden) animatePanelEntrance(dashboardWorkspace);
  }
  if (loginView) loginView.classList.add('hidden');
  if (registerView) registerView.classList.add('hidden');
  if (homeGuestCtaGroup) homeGuestCtaGroup.classList.add('hidden');
  if (homeAuthCtaGroup) homeAuthCtaGroup.classList.remove('hidden');

  if (publicNavLinks) {
    if (onHomePage) {
      publicNavLinks.classList.add('hidden', 'md:flex');
      publicNavLinks.querySelectorAll('[data-public-guest="true"]').forEach((el) => el.classList.add('hidden'));
    } else {
      publicNavLinks.classList.add('hidden');
      publicNavLinks.classList.remove('md:flex');
    }
  }
  if (btnOpenDashboard) btnOpenDashboard.classList.toggle('hidden', !onHomePage);
  if (userAccountDropdownWrap) userAccountDropdownWrap.classList.remove('hidden');
  if (headerPillDivider) {
    headerPillDivider.classList.remove('hidden');
    headerPillDivider.classList.add('hidden', 'sm:block');
  }
  const isUserSession = state.authType === 'user' && Boolean(state.currentUser);
  if (btnProfileModal) btnProfileModal.classList.toggle('hidden', !isUserSession);
  if (btnAccountApiAccess) btnAccountApiAccess.classList.toggle('hidden', isUserSession);
  if (socketStatusBadge) {
    socketStatusBadge.classList.remove('hidden', 'sm:inline-flex', 'lg:inline-flex');
    socketStatusBadge.classList.add('hidden', onHomePage ? 'xl:inline-flex' : 'sm:inline-flex');
  }

  if (btnMobileMenu) {
    btnMobileMenu.classList.remove('hidden', 'md:hidden', 'lg:hidden');
    btnMobileMenu.classList.add(onHomePage ? 'md:hidden' : 'lg:hidden');
  }

  const admin = isAdminRole();
  const allowCreate = canCreateSession();
  if (btnNewSession) btnNewSession.classList.toggle('hidden', onHomePage || !allowCreate);
  if (btnEmptyAddSession) btnEmptyAddSession.classList.toggle('hidden', !allowCreate);
  if (defaultPasswordBanner) {
    defaultPasswordBanner.classList.toggle('hidden', !state.usingDefaultPassword || state.dismissedPasswordBanner);
  }

  const authAvatarInitial = byId('authAvatarInitial');
  if (state.authType === 'user' && state.currentUser) {
    if (authAvatarInitial) authAvatarInitial.textContent = getInitials(state.currentUser.full_name || state.currentUser.username);
    if (authRoleLabel) authRoleLabel.textContent = state.currentUser.full_name || state.currentUser.username;
    if (homeSignedInBanner) {
      homeSignedInBanner.textContent = `Anda masuk sebagai ${state.currentUser.full_name} (@${state.currentUser.username}).`;
    }
    if (operatorNoticeBanner) operatorNoticeBanner.classList.toggle('hidden', admin || allowCreate);

    if (btnNewSessionLabel) {
      if (!admin && allowCreate && state.currentUser.max_sessions > 0) {
        const owned = state.quota?.ownedCount ?? 0;
        btnNewSessionLabel.textContent = `Tambah Akun (${owned}/${state.currentUser.max_sessions})`;
      } else {
        btnNewSessionLabel.textContent = 'Tambah Akun';
      }
    }
  } else if (state.authType === 'apikey') {
    const keyLabel = state.role === 'master' ? 'Master API Key' : `API Key: ${state.role}`;
    if (authAvatarInitial) authAvatarInitial.textContent = 'AK';
    if (authRoleLabel) authRoleLabel.textContent = keyLabel;
    if (homeSignedInBanner) homeSignedInBanner.textContent = `Terhubung dengan ${keyLabel}.`;
    if (operatorNoticeBanner) operatorNoticeBanner.classList.add('hidden');
    if (btnNewSessionLabel) btnNewSessionLabel.textContent = 'Tambah Akun';
  }

  const refreshBtn = byId('btnRefreshAll');
  if (refreshBtn) {
    refreshBtn.classList.toggle('hidden', onHomePage || state.activeView !== 'dasbor');
  }

  if (headerViewCrumb) {
    if (onHomePage) {
      headerViewCrumb.textContent = '';
      headerViewCrumb.classList.add('hidden');
      headerViewCrumb.classList.remove('sm:inline');
    } else {
      const activeItem = MENU_ITEMS.find((m) => m.id === state.activeView);
      headerViewCrumb.textContent = activeItem ? `/ ${activeItem.label}` : '';
      headerViewCrumb.classList.add('hidden');
      headerViewCrumb.classList.toggle('sm:inline', Boolean(activeItem));
    }
  }

  if (onDashboard) {
    const activeItem = MENU_ITEMS.find((m) => m.id === state.activeView) || MENU_ITEMS[0];
    if (headerBreadcrumbPath) {
      headerBreadcrumbPath.textContent = `Halaman / ${activeItem.label}`;
    }
    const titleEl = byId('workspacePageTitle');
    const subtitleEl = byId('workspacePageSubtitle');
    if (titleEl) titleEl.textContent = activeItem.label;
    if (subtitleEl) subtitleEl.textContent = activeItem.subtitle;
  }

  const totalUnread = getTotalInboxUnread();
  document.title = onHomePage
    ? 'wa-multi-gateway | Gateway Multi-Akun WhatsApp & Antrean Terjadwal'
    : `${totalUnread > 0 ? `(${totalUnread > 99 ? '99+' : totalUnread}) ` : ''}wa-multi-gateway | Konsol Multi-Sesi WhatsApp`;

  renderPublicNavHighlights();
  policyUiRenderer();
  renderNavMenus();
}

export function getDashboardHashState() {
  try {
    const raw = String(window.location.hash || '').replace(/^#/, '');
    const params = new URLSearchParams(raw);
    return {
      view: params.get('view') || '',
      sub: params.get('sub') || '',
    };
  } catch {
    return { view: '', sub: '' };
  }
}

export function applyDashboardHashState() {
  const hashState = state.currentRoute === '/dashboard' ? getDashboardHashState() : { view: '', sub: '' };
  if (hashState.sub) {
    if (hashState.view === 'kirim' && ['single', 'bulk', 'schedule'].includes(hashState.sub)) {
      state.activeSendTab = hashState.sub;
    } else if (hashState.view === 'riwayat' && ['main', 'inbox', 'api-logs'].includes(hashState.sub)) {
      state.activeRiwayatSubtab = hashState.sub;
    } else if (hashState.view === 'kontak' && ['contacts', 'groups', 'blocked'].includes(hashState.sub)) {
      state.activeKontakSubtab = hashState.sub;
    } else if (hashState.view === 'otomasi' && ['templates', 'autoreply', 'tokens', 'flows'].includes(hashState.sub)) {
      state.activeOtomasiSubtab = hashState.sub;
    } else if (hashState.view === 'sistem' && ['users', 'settings', 'metrics'].includes(hashState.sub)) {
      state.activeSistemSubtab = hashState.sub;
    }
  }
  return hashState;
}

export function syncDashboardHash(viewId = state.activeView, subtab = '') {
  if (!state.authType || state.currentRoute !== '/dashboard') return;
  try {
    const params = new URLSearchParams();
    if (viewId && viewId !== 'dasbor') params.set('view', viewId);
    if (subtab) params.set('sub', subtab);
    const qs = params.toString();
    const nextUrl = `${normalizeRoutePath(window.location.pathname)}${qs ? `#${qs}` : ''}`;
    if (`${window.location.pathname}${window.location.hash}` !== nextUrl) {
      window.history.replaceState({ path: state.currentRoute }, '', nextUrl);
    }
  } catch {}
}

export function navigateRoute(targetPath, { replace = false } = {}) {
  const next = normalizeRoutePath(targetPath);
  closeFloatingMenus();
  const mobileDrawer = byId('mobileNavDrawer');
  if (mobileDrawer && !mobileDrawer.classList.contains('hidden') && !mobileDrawer.classList.contains('is-closing')) {
    closeModal('mobileNavDrawer');
  }
  state.currentRoute = next;
  const currentWinPath = normalizeRoutePath(window.location.pathname);
  if (currentWinPath !== next) {
    const fn = replace ? 'replaceState' : 'pushState';
    window.history[fn]({ path: next }, '', next);
  }
  updateAuthChrome();
}

export function switchView(viewId, subtab = '') {
  closeFloatingMenus();
  if (state.authType && state.currentRoute !== '/dashboard') {
    state.currentRoute = '/dashboard';
    if (normalizeRoutePath(window.location.pathname) !== '/dashboard') {
      window.history.pushState({ path: '/dashboard' }, '', '/dashboard');
    }
  }

  const targetItem = MENU_ITEMS.find((m) => m.id === viewId);
  const resolved = !targetItem || (targetItem.adminOnly && !isAdminRole()) ? MENU_ITEMS[0] : targetItem;
  const changedView = state.activeView !== resolved.id;
  if (changedView && typeof AbortController === 'function') {
    if (viewAbortController) {
      try {
        viewAbortController.abort();
      } catch {}
    }
    viewAbortController = new AbortController();
  }
  if (resolved.id === 'kirim' && ['single', 'bulk', 'schedule'].includes(subtab)) {
    state.activeSendTab = subtab;
  } else if (resolved.id === 'riwayat' && ['main', 'inbox', 'api-logs'].includes(subtab)) {
    state.activeRiwayatSubtab = subtab;
  }
  state.activeView = resolved.id;
  syncDashboardHash(resolved.id, subtab);
  if (changedView && typeof window.scrollTo === 'function') {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  const titleEl = byId('workspacePageTitle');
  const subtitleEl = byId('workspacePageSubtitle');
  if (titleEl) titleEl.textContent = resolved.label;
  if (subtitleEl) subtitleEl.textContent = resolved.subtitle;

  document.querySelectorAll('[data-view-panel]').forEach((panel) => {
    const show = panel.dataset.viewPanel === state.activeView;
    const wasHidden = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    if (show && wasHidden) animatePanelEntrance(panel);
  });

  updateAuthChrome();
  syncQuickSearchFromActiveView();

  const loader = viewLoaders.get(state.activeView);
  if (typeof loader === 'function') {
    loader();
  }
}

export function bindDashboardQuickSearch() {
  const quickEl = byId('dashboardQuickSearchInput');
  if (!quickEl || quickEl.dataset.bound === '1') return;
  quickEl.dataset.bound = '1';
  window.addEventListener('gw:subtab-changed', syncQuickSearchFromActiveView);
  quickEl.addEventListener('input', () => {
    const targetId = resolveActiveSearchInputId();
    const targetInput = targetId ? byId(targetId) : null;
    if (!targetInput) return;
    targetInput.value = quickEl.value;
    targetInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
