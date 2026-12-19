import { STORAGE_KEY_SESSIONS_VIEW, state } from './state.js';
import {
  animatePanelEntrance,
  byId,
  closeModal,
  createRequestTracker,
  getStatusMeta,
  initPaginationBar,
  openConfirmModal,
  openModal,
  refreshIcons,
  setChipActive,
  setTabActive,
  showToast,
  syncPaginationBar,
} from './ui.js';
import { apiFetch, copyToClipboard, downloadAuthorizedFile } from './api.js';
import { canCreateSession, isAdminRole, switchView, updateAuthChrome } from './router.js';

const { debounce, escapeHtml, formatTime, formatUptime } = window.GwUtils;

const groupsModalTracker = createRequestTracker();
const analyticsTracker = createRequestTracker();

let callbacks = {};
let cardMenuPortalEl = null;
let cardMenuPositionRafId = null;

export function registerSessionCallbacks(cbMap) {
  callbacks = { ...cbMap };
}

let lastHealthSessionSyncAt = 0;
let lastAnalyticsRealtimeSyncAt = 0;
let lastAdminMetricsRealtimeSyncAt = 0;

function applySystemMetricsPayload(health) {
  if (!health || typeof health !== 'object') return;
  state.queueMode = health.queueMode || state.queueMode || 'memory';
  const modeEl = byId('metricQueueMode');
  const rssEl = byId('metricMemoryRss');
  const upEl = byId('metricUptime');
  if (modeEl) modeEl.textContent = health.queueMode === 'bullmq' ? 'BullMQ (Redis Aktif)' : 'In-Memory Fallback';
  if (rssEl) rssEl.textContent = `${health.memoryUsageMB?.rss ?? 0} MB`;
  if (upEl) upEl.textContent = formatUptime(health.uptimeSeconds);

  if (health.summary) {
    const sentEl = byId('metricTotalSent');
    const failEl = byId('metricFailedLogs');
    if (sentEl) sentEl.textContent = String(health.summary.totalMessagesSent ?? 0);
    if (failEl) failEl.textContent = String(health.summary.failedLogs ?? 0);
  }

  const serverConnected = Number(health?.summary?.connectedSessions ?? NaN);
  const localConnected = state.sessions.filter((s) => (s.runtime_status || s.status) === 'connected').length;
  const hasTransitional = state.sessions.some((s) =>
    ['connecting', 'authenticated', 'qr_ready'].includes(s.runtime_status || s.status)
  );
  if (
    state.authType &&
    (state.sessions.length === 0 ||
      hasTransitional ||
      (Number.isFinite(serverConnected) && serverConnected !== localConnected)) &&
    Date.now() - lastHealthSessionSyncAt > 4000
  ) {
    lastHealthSessionSyncAt = Date.now();
    loadSessions({ silent: true });
  }
}

export async function loadHealthMetrics() {
  try {
    const health = await apiFetch('/api/health');
    state.lastMetricsEventAt = Date.now();
    state.dirty.health = false;
    state.loadedFlags.health = true;
    applySystemMetricsPayload(health);
  } catch {}
}

export function renderOverviewMetrics() {
  const total = state.sessions.length;
  const connected = state.sessions.filter((s) => (s.runtime_status || s.status) === 'connected').length;

  let waiting = 0;
  let active = 0;
  for (const s of state.sessions) {
    waiting += s.queue?.waiting || 0;
    active += s.queue?.active || 0;
  }

  const healthTile = byId('metricHealthTile');
  const metricsGrid = byId('overviewMetricsGrid');
  const admin = isAdminRole();
  if (healthTile) {
    healthTile.classList.toggle('hidden', !admin);
  }
  if (metricsGrid) {
    metricsGrid.classList.toggle('2xl:grid-cols-6', admin);
    metricsGrid.classList.toggle('2xl:grid-cols-5', !admin);
  }

  const map = {
    metricConnectedCount: String(connected),
    metricTotalCount: String(total),
    metricQueueWaiting: String(waiting),
    metricQueueActive: String(active),
    metricQueueMode: state.queueMode === 'bullmq' ? 'BullMQ (Redis Aktif)' : 'In-Memory Fallback',
  };
  for (const [id, text] of Object.entries(map)) {
    const el = byId(id);
    if (el) el.textContent = text;
  }
}

export function populateSessionDropdown(selectEl, list, emptyLabel = 'Belum ada sesi', { autoOptionLabel = '' } = {}) {
  if (!selectEl) return;
  const prev = selectEl.value;
  if (autoOptionLabel && !selectEl.dataset.poolTrackBound) {
    selectEl.dataset.poolTrackBound = '1';
    selectEl.addEventListener('change', () => {
      selectEl.dataset.poolSelected = selectEl.value === '' ? '1' : '0';
    });
  }
  if (list.length === 0) {
    selectEl.innerHTML = `<option value="">${escapeHtml(emptyLabel)}</option>`;
    window.LiveSelect?.syncSelect(selectEl);
    return;
  }
  const autoHtml = autoOptionLabel ? `<option value="">${escapeHtml(autoOptionLabel)}</option>` : '';
  selectEl.innerHTML =
    autoHtml +
    list
      .map(
        (s) =>
          `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.phone_number || s.session_id)})</option>`
      )
      .join('');
  if (autoOptionLabel && prev === '' && selectEl.dataset.poolSelected === '1') {
    selectEl.value = '';
  } else if (list.some((s) => s.session_id === prev)) {
    selectEl.value = prev;
  } else {
    selectEl.value = list[0].session_id;
  }
  window.LiveSelect?.syncSelect(selectEl);
}

export function updateInboxSessionSelectUnread() {
  const inboxSel = byId('inboxSessionSelect');
  if (!inboxSel) return;
  const totals = state.inboxSessionUnreadTotals;
  let changed = false;
  for (const opt of inboxSel.options) {
    const sid = opt.value;
    if (!sid) continue;
    const sess = state.sessions.find((s) => s.session_id === sid);
    const baseText = sess
      ? `${sess.account_name} (${sess.phone_number || sess.session_id})`
      : opt.dataset.baseText || opt.textContent;
    opt.dataset.baseText = baseText;
    const unread = totals instanceof Map ? Number(totals.get(sid) || 0) : 0;
    const nextText = unread > 0 ? `${baseText} (${unread} baru)` : baseText;
    if (opt.textContent !== nextText) {
      opt.textContent = nextText;
      changed = true;
    }
  }
  if (changed) window.LiveSelect?.syncSelect(inboxSel);
}

export function renderSessionSelects() {
  const connected = state.sessions.filter((s) => (s.runtime_status || s.status) === 'connected');
  const syncingCount = state.sessions.filter((s) =>
    ['connecting', 'authenticated', 'qr_ready'].includes(s.runtime_status || s.status)
  ).length;
  const emptyConnectedLabel =
    syncingCount > 0 ? `${syncingCount} akun sedang sinkronisasi...` : 'Belum ada akun terhubung';

  populateSessionDropdown(byId('quickSessionSelect'), connected, emptyConnectedLabel);
  populateSessionDropdown(byId('singleSessionSelect'), connected, emptyConnectedLabel, {
    autoOptionLabel: 'Otomatis dari Pool Kategori (jika diisi)',
  });
  populateSessionDropdown(byId('bulkSessionSelect'), connected, emptyConnectedLabel, {
    autoOptionLabel: 'Otomatis dari Pool Kategori (jika diisi)',
  });
  populateSessionDropdown(byId('campSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('schedSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('checkWaSessionSelect'), connected, emptyConnectedLabel);
  populateSessionDropdown(byId('contactsSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('arSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('flowSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('integrationSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('inboxSessionSelect'), state.sessions, 'Belum ada sesi');
  updateInboxSessionSelectUnread();

  const logFilterEl = byId('logSessionFilter');
  const histSessionEl = byId('histSessionSelect');
  const apiLogSessionEl = byId('apiLogSessionSelect');
  const arFilterEl = byId('arSessionFilter');
  const synSessEl = byId('synSessionSelect');
  const schedFilterEl = byId('schedSessionFilter');
  const campFilterEl = byId('campSessionFilter');
  const analyticsFilterEl = byId('analyticsSessionFilter');
  const prevLog = logFilterEl?.value || '';
  const prevHist = histSessionEl?.value || '';
  const prevApiLogSess = apiLogSessionEl?.value || '';
  const prevArFilter = arFilterEl?.value || '';
  const prevSchedFilter = schedFilterEl?.value || '';
  const prevCampFilter = campFilterEl?.value || '';
  const prevAnalyticsFilter = analyticsFilterEl?.value || '';
  const allOptions =
    '<option value="">Semua Sesi</option>' +
    state.sessions
      .map(
        (s) =>
          `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.session_id)})</option>`
      )
      .join('');

  if (logFilterEl) {
    logFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevLog)) logFilterEl.value = prevLog;
  }
  if (histSessionEl) {
    histSessionEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevHist)) histSessionEl.value = prevHist;
  }
  if (apiLogSessionEl) {
    apiLogSessionEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevApiLogSess)) apiLogSessionEl.value = prevApiLogSess;
  }
  if (arFilterEl) {
    arFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevArFilter)) arFilterEl.value = prevArFilter;
  }
  if (synSessEl) {
    const prevSyn = synSessEl.value || '';
    synSessEl.innerHTML =
      '<option value="">Global (Semua Akun)</option>' +
      state.sessions
        .map(
          (s) =>
            `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.session_id)})</option>`
        )
        .join('');
    if (state.sessions.some((s) => s.session_id === prevSyn)) synSessEl.value = prevSyn;
  }
  if (schedFilterEl) {
    schedFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevSchedFilter)) schedFilterEl.value = prevSchedFilter;
  }
  if (campFilterEl) {
    campFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevCampFilter)) campFilterEl.value = prevCampFilter;
    window.LiveSelect?.syncSelect(campFilterEl);
  }
  if (analyticsFilterEl) {
    analyticsFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevAnalyticsFilter)) analyticsFilterEl.value = prevAnalyticsFilter;
  }
  const waAlertSessEl = byId('setAdminAlertWaSessionId');
  if (waAlertSessEl) {
    const prevWaAlertSess = waAlertSessEl.value || state.systemSettings?.admin_alert_wa_session_id || '';
    waAlertSessEl.innerHTML =
      '<option value="">Otomatis (sesi terhubung)</option>' +
      state.sessions
        .map(
          (s) =>
            `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.session_id)})</option>`
        )
        .join('');
    if (state.sessions.some((s) => s.session_id === prevWaAlertSess)) waAlertSessEl.value = prevWaAlertSess;
  }

  if (state.activeView === 'kirim') {
    const singleSid = byId('singleSessionSelect')?.value;
    const bulkSid = byId('bulkSessionSelect')?.value;
    const campSid = byId('campSessionSelect')?.value;
    if (singleSid !== state.singleTargetPicker.sessionId) callbacks.loadSingleTargetMeta?.();
    if (bulkSid !== state.targetPickers.bulk.sessionId) callbacks.loadBulkTagsForSession?.();
    if (campSid !== state.targetPickers.camp.sessionId) callbacks.loadCampaignSessionTargets?.();
  } else if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
    if (byId('inboxSessionSelect')?.value && state.inboxConversations.length === 0) {
      callbacks.loadInboxConversations?.(1);
    }
  } else if (state.activeView === 'kontak' && byId('contactsSessionSelect')?.value) {
    if (state.activeKontakSubtab === 'groups' && state.syncedGroups.length === 0) {
      callbacks.loadSyncedGroupsDirectory?.(1);
    } else if (state.contacts.length === 0) {
      callbacks.loadContactsViewData?.(1);
    }
  }
  callbacks.renderTokenChipBars?.();
  window.dispatchEvent(new CustomEvent('wa:sessions-updated'));
}

export function getFilteredSessions() {
  return state.sessions.filter((s) => {
    const effectiveStatus = s.runtime_status || s.status;
    if (state.statusFilter === 'connected' && effectiveStatus !== 'connected') return false;
    if (state.statusFilter === 'qr_ready' && !['qr_ready', 'connecting', 'authenticated'].includes(effectiveStatus)) {
      return false;
    }
    if (
      state.statusFilter === 'disconnected' &&
      ['connected', 'qr_ready', 'connecting', 'authenticated'].includes(effectiveStatus)
    ) {
      return false;
    }
    if (state.searchQuery) {
      const q = state.searchQuery.toLowerCase();
      const hay = `${s.session_id} ${s.account_name} ${s.category || ''} ${s.phone_number || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function getSessionCardBorderClass(status) {
  if (status === 'connected') return 'border-t-[var(--brand-primary)]';
  if (['qr_ready', 'connecting', 'authenticated'].includes(status)) return 'border-t-[var(--amber-border)]';
  return 'border-t-[var(--border-control)]';
}

function findOpenCardToggleBtn(sid = state.openCardMenuId) {
  if (!sid) return null;
  const grid = byId('sessionsGrid');
  if (!grid) return null;
  const escaped = window.CSS && CSS.escape ? CSS.escape(sid) : sid;
  return grid.querySelector(`[data-card-menu-toggle="${escaped}"]`);
}

function isToggleVisibleForMenu(toggleBtn) {
  if (!toggleBtn || !toggleBtn.isConnected) return false;
  const rect = toggleBtn.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  if (
    rect.bottom <= 0 ||
    rect.top >= window.innerHeight ||
    rect.right <= 0 ||
    rect.left >= window.innerWidth
  ) {
    return false;
  }
  const tableWrap = toggleBtn.closest('.app-table-wrap');
  if (tableWrap) {
    const wrapRect = tableWrap.getBoundingClientRect();
    if (rect.right <= wrapRect.left || rect.left >= wrapRect.right) return false;
  }
  return true;
}

function syncCardMenuToggleStates() {
  const grid = byId('sessionsGrid');
  if (!grid) return;
  grid.querySelectorAll('button[data-card-menu-toggle]').forEach((btn) => {
    const expanded = state.openCardMenuId && btn.dataset.cardMenuToggle === state.openCardMenuId;
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  });
}

function ensureCardMenuPortal() {
  if (cardMenuPortalEl && cardMenuPortalEl.isConnected) return cardMenuPortalEl;
  cardMenuPortalEl = byId('sessionCardMenuPortal');
  if (!cardMenuPortalEl) {
    cardMenuPortalEl = document.createElement('div');
    cardMenuPortalEl.id = 'sessionCardMenuPortal';
    cardMenuPortalEl.setAttribute('role', 'menu');
    cardMenuPortalEl.setAttribute('aria-label', 'Menu kelola akun WhatsApp');
    cardMenuPortalEl.setAttribute('data-card-menu-panel', '');
    cardMenuPortalEl.className =
      'hidden fixed z-[35] w-48 app-surface-elevated rounded-2xl border border-[var(--border-subtle)] p-1.5 space-y-1 text-xs';
    document.body.appendChild(cardMenuPortalEl);
  }
  if (!cardMenuPortalEl.dataset.menuBound) {
    cardMenuPortalEl.dataset.menuBound = '1';
    cardMenuPortalEl.addEventListener('click', (e) => {
      const actionBtn = e.target.closest('button[data-action]');
      if (!actionBtn) return;
      handleCardAction(actionBtn.dataset.action, actionBtn.dataset.id, actionBtn.dataset.key);
    });

    cardMenuPortalEl.addEventListener('keydown', (e) => {
      if (!state.openCardMenuId) return;
      const items = Array.from(cardMenuPortalEl.querySelectorAll('button[role="menuitem"]:not(:disabled)'));
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(idx + 1) % items.length].focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(idx - 1 + items.length) % items.length].focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0].focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1].focus();
      } else if (e.key === 'Tab') {
        closeCardMenu({ restoreFocus: true });
      }
    });
  }

  return cardMenuPortalEl;
}

export function closeCardMenu({ restoreFocus = false } = {}) {
  const prevSid = state.openCardMenuId;
  state.openCardMenuId = null;
  if (cardMenuPositionRafId !== null) {
    cancelAnimationFrame(cardMenuPositionRafId);
    cardMenuPositionRafId = null;
  }
  if (cardMenuPortalEl) {
    cardMenuPortalEl.classList.add('hidden');
  }
  syncCardMenuToggleStates();
  if (restoreFocus && prevSid) {
    const prevBtn = findOpenCardToggleBtn(prevSid);
    if (prevBtn && prevBtn.offsetParent !== null) {
      prevBtn.focus();
    }
  }
}

function positionOpenCardMenu() {
  if (!state.openCardMenuId || !cardMenuPortalEl || cardMenuPortalEl.classList.contains('hidden')) return;
  const toggleBtn = findOpenCardToggleBtn(state.openCardMenuId);
  if (!isToggleVisibleForMenu(toggleBtn)) {
    closeCardMenu({ restoreFocus: false });
    return;
  }
  const rect = toggleBtn.getBoundingClientRect();
  const panelW = cardMenuPortalEl.offsetWidth || 192;
  const panelH = cardMenuPortalEl.offsetHeight || 220;
  const left = Math.max(8, Math.min(rect.right - panelW, window.innerWidth - panelW - 8));
  const spaceBelow = window.innerHeight - rect.bottom - 8;
  const spaceAbove = rect.top - 8;
  const openAbove = spaceBelow < panelH + 6 && spaceAbove > spaceBelow;
  const top = openAbove
    ? Math.max(8, rect.top - panelH - 6)
    : Math.max(8, Math.min(window.innerHeight - panelH - 8, rect.bottom + 6));
  cardMenuPortalEl.style.left = `${Math.round(left)}px`;
  cardMenuPortalEl.style.top = `${Math.round(top)}px`;
}

function schedulePositionCardMenu() {
  if (cardMenuPositionRafId !== null) return;
  cardMenuPositionRafId = requestAnimationFrame(() => {
    cardMenuPositionRafId = null;
    positionOpenCardMenu();
  });
}

function buildSessionMenuItemsHtml(s, admin, isOwnerOrAdmin, isConnected, status) {
  return `
    ${
      s.api_key
        ? `<button type="button" role="menuitem" data-action="copy-key" data-key="${escapeHtml(s.api_key)}" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="copy" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Salin API Key</span>
           </button>`
        : ''
    }
    ${
      admin
        ? `<button type="button" role="menuitem" data-action="access" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="users" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Akses User</span>
           </button>`
        : ''
    }
    ${
      isOwnerOrAdmin
        ? `<button type="button" role="menuitem" data-action="edit" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="settings-2" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Ubah Konfigurasi</span>
           </button>`
        : ''
    }
    <button type="button" role="menuitem" data-action="restart" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
      <i data-lucide="refresh-cw" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
      <span>${['stopped', 'hibernated'].includes(status) ? 'Aktifkan Sesi' : 'Restart Sesi'}</span>
    </button>
    ${
      isOwnerOrAdmin && ['connected', 'connecting', 'qr_ready', 'authenticated'].includes(status)
        ? `<button type="button" role="menuitem" data-action="stop" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs text-[var(--amber-text)]">
             <i data-lucide="pause-circle" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Hentikan Sementara</span>
           </button>`
        : ''
    }
    ${
      isConnected && (s.driver_type || 'wwebjs') !== 'cloud_api'
        ? `<button type="button" role="menuitem" data-action="device-info" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="smartphone" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Info Perangkat</span>
           </button>`
        : ''
    }
    ${
      isConnected && isOwnerOrAdmin && (s.driver_type || 'wwebjs') !== 'cloud_api'
        ? `<button type="button" role="menuitem" data-action="wa-status-profile" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="sparkles" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Status WA &amp; Profil</span>
           </button>`
        : ''
    }
    ${
      isOwnerOrAdmin && (isConnected || status === 'authenticated')
        ? `<div class="my-1 border-t border-[var(--border-subtle)]"></div>
           <button type="button" role="menuitem" data-action="logout" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs text-[var(--amber-text)]">
             <i data-lucide="log-out" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Logout WhatsApp</span>
           </button>`
        : ''
    }
    ${
      isOwnerOrAdmin
        ? `${!(isConnected || status === 'authenticated') ? '<div class="my-1 border-t border-[var(--border-subtle)]"></div>' : ''}<button type="button" role="menuitem" data-action="delete" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs text-[var(--danger-text)]">
             <i data-lucide="trash-2" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Hapus Akun</span>
           </button>`
        : ''
    }
  `;
}

function openCardMenu(sid, { animate = true } = {}) {
  const s = state.sessions.find((item) => item.session_id === sid);
  const toggleBtn = findOpenCardToggleBtn(sid);
  if (!s || !toggleBtn) {
    closeCardMenu({ restoreFocus: false });
    return;
  }
  const admin = isAdminRole();
  const status = s.runtime_status || s.status;
  const isConnected = status === 'connected';
  const isOwnerOrAdmin = admin || s.my_permission === 'owner';

  const portal = ensureCardMenuPortal();
  portal.setAttribute('data-card-menu-panel', sid);
  portal.innerHTML = buildSessionMenuItemsHtml(s, admin, isOwnerOrAdmin, isConnected, status);
  refreshIcons(true);

  state.openCardMenuId = sid;
  syncCardMenuToggleStates();
  portal.classList.remove('hidden');
  positionOpenCardMenu();
  if (animate) {
    animatePanelEntrance(portal, 'app-popover-enter');
    portal.querySelector('button[role="menuitem"]:not(:disabled)')?.focus();
  }
}

function buildSessionMenuHtml(s) {
  const menuOpen = state.openCardMenuId === s.session_id;
  return `
    <div class="relative shrink-0">
      <button
        type="button"
        data-card-menu-toggle="${escapeHtml(s.session_id)}"
        aria-haspopup="menu"
        aria-controls="sessionCardMenuPortal"
        aria-expanded="${menuOpen ? 'true' : 'false'}"
        aria-label="Aksi lainnya untuk ${escapeHtml(s.account_name)}"
        class="app-btn app-btn-xs app-btn-secondary"
      >
        <i data-lucide="more-horizontal" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <span>Kelola</span>
      </button>
    </div>
  `;
}

export function renderSessions() {
  const grid = byId('sessionsGrid');
  const emptyBox = byId('sessionsEmptyState');
  const emptyTitle = byId('sessionsEmptyTitle');
  const emptyDesc = byId('sessionsEmptyDesc');
  const pgHost = byId('sessionsPaginationBar');
  if (!grid || !emptyBox) return;

  const filtered = getFilteredSessions();
  const limit = Number(state.sessionsPagination.limit) || 25;
  const totalPages = Math.max(1, Math.ceil(filtered.length / limit));
  const page = Math.min(Math.max(1, Number(state.sessionsPagination.page) || 1), totalPages);
  state.sessionsPagination = {
    total: filtered.length,
    page,
    limit,
    totalPages,
  };
  const startIdx = (page - 1) * limit;
  const pagedList = filtered.slice(startIdx, startIdx + limit);
  syncPaginationBar(pgHost, state.sessionsPagination, pagedList.length, 'akun WA');

  const btnCards = byId('btnSessionsViewCards');
  const btnTable = byId('btnSessionsViewTable');
  if (btnCards && btnTable) {
    setChipActive([btnCards, btnTable], (b) =>
      state.sessionsViewMode === 'table' ? b === btnTable : b === btnCards
    );
  }

  if (state.sessions.length === 0) {
    grid.innerHTML = '';
    if (canCreateSession()) {
      emptyTitle.textContent = 'Belum ada akun WhatsApp tersedia';
      emptyDesc.textContent = 'Tambahkan akun baru untuk membuat folder LocalAuth terpisah dan memindai QR code.';
    } else {
      emptyTitle.textContent = 'Belum ada akun WhatsApp yang ditugaskan';
      emptyDesc.textContent = 'Hubungi Admin untuk menugaskan akun WhatsApp unit Anda agar muncul di halaman ini.';
    }
    emptyBox.classList.remove('hidden');
    closeCardMenu({ restoreFocus: false });
    return;
  }

  if (filtered.length === 0) {
    grid.innerHTML = '';
    emptyTitle.textContent = 'Tidak ada akun yang cocok dengan filter';
    emptyDesc.textContent = 'Ubah kata kunci pencarian atau pilih filter Semua untuk melihat seluruh akun.';
    emptyBox.classList.remove('hidden');
    closeCardMenu({ restoreFocus: false });
    return;
  }

  emptyBox.classList.add('hidden');
  const admin = isAdminRole();

  if (state.sessionsViewMode === 'table') {
    grid.className = 'block';
    const rowsHtml = pagedList
      .map((s) => {
        const status = s.runtime_status || s.status;
        const meta = getStatusMeta(status);
        const pct = Number(s.loadingPercent || 0);
        const statusLabel =
          (status === 'authenticated' || status === 'connecting') && pct > 0 && pct < 100
            ? `${meta.label} (${pct}%)`
            : meta.label;
        const canScanQr = ['qr_ready', 'connecting', 'qr_timeout', 'disconnected', 'logged_out', 'auth_failed', 'error'].includes(status);
        const isConnected = status === 'connected';
        const isOwnerOrAdmin = admin || s.my_permission === 'owner';
        const qWaiting = s.queue?.waiting || 0;
        const qActive = s.queue?.active || 0;
        const qPaused = Boolean(s.queue?.paused);

        return `
          <tr>
            <td class="min-w-[150px]">
              <div class="font-bold app-text-primary">${escapeHtml(s.account_name)}</div>
              <div class="font-mono text-[11px] app-text-muted">${escapeHtml(s.session_id)} (${escapeHtml(s.category || 'general')})</div>
            </td>
            <td class="font-mono whitespace-nowrap tabular-nums">
              <div class="app-text-primary">${s.phone_number ? escapeHtml(s.phone_number) : 'Belum ditautkan'}</div>
              <div data-session-activity="${escapeHtml(s.session_id)}" class="text-[11px] app-text-muted">${escapeHtml(formatTime(s.last_active))}</div>
            </td>
            <td class="whitespace-nowrap">
              <span class="${meta.badgeClass}">
                <i data-lucide="${meta.icon}" class="w-3.5 h-3.5 shrink-0${meta.iconClass ? ` ${meta.iconClass}` : ''}" aria-hidden="true"></i>
                <span>${escapeHtml(statusLabel)}</span>
              </span>
            </td>
            <td class="font-mono whitespace-nowrap tabular-nums">
              <div data-session-sent="${escapeHtml(s.session_id)}" class="app-text-primary">Hari ini: ${Number(s.today_messages_sent ?? 0)}${Number(s.effective_daily_limit ?? s.daily_limit ?? 0) > 0 ? `/${Number(s.effective_daily_limit ?? s.daily_limit ?? 0)}` : ''}${Number(s.hourly_limit || 0) > 0 ? ` (${Number(s.hourly_limit)}/jam)` : ''} | Total: ${Number(s.messages_sent || 0)}</div>
              <div data-session-queue="${escapeHtml(s.session_id)}" class="text-[11px] app-text-muted">${qWaiting} antre / ${qActive} proses${qPaused ? ' (Jeda)' : ''}</div>
            </td>
            <td class="whitespace-nowrap">
              <div class="flex items-center gap-1.5">
                ${
                  ['stopped', 'hibernated'].includes(status)
                    ? `<button type="button" data-action="restart" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary">Aktifkan</button>`
                    : canScanQr
                      ? `<button type="button" data-action="qr" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary">${status === 'qr_ready' ? 'QR' : 'Hubungkan'}</button>`
                      : isConnected
                        ? `<button type="button" data-action="test-send" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary">Uji Kirim</button>
                           <button type="button" data-action="groups" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-secondary">Grup WA</button>`
                        : ''
                }
                ${buildSessionMenuHtml(s)}
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    grid.innerHTML = `
      <div class="app-table-wrap app-scroll-thin">
        <table class="app-table">
          <thead>
            <tr>
              <th>Akun &amp; ID</th>
              <th>Nomor &amp; Aktivitas</th>
              <th>Status</th>
              <th>Lalu Lintas</th>
              <th>Aksi</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    `;
    refreshIcons(grid);
    if (state.openCardMenuId) {
      openCardMenu(state.openCardMenuId, { animate: false });
    }
    return;
  }

  grid.className = 'grid grid-cols-1 md:grid-cols-2 gap-4';
  grid.innerHTML = pagedList
    .map((s) => {
      const status = s.runtime_status || s.status;
      const meta = getStatusMeta(status);
      const pct = Number(s.loadingPercent || 0);
      const statusLabel =
        (status === 'authenticated' || status === 'connecting') && pct > 0 && pct < 100
          ? `${meta.label} (${pct}%)`
          : meta.label;
      const canScanQr = [
        'qr_ready',
        'connecting',
        'qr_timeout',
        'disconnected',
        'logged_out',
        'auth_failed',
        'error',
      ].includes(status);
      const isConnected = status === 'connected';
      const isOwnerOrAdmin = admin || s.my_permission === 'owner';
      const qWaiting = s.queue?.waiting || 0;
      const qActive = s.queue?.active || 0;
      const qPaused = Boolean(s.queue?.paused);

      const permBadge =
        !admin && state.authType === 'user'
          ? `<span class="app-badge app-badge-neutral text-[11px]">${
              s.my_permission === 'owner' ? 'Milik Sendiri' : 'Operator Unit'
            }</span>`
          : '';

      const assignedInfo =
        admin && Array.isArray(s.assignedUsers)
          ? `<p class="text-xs app-text-muted break-words"><span class="font-semibold app-text-secondary">Akses User:</span> ${
              s.assignedUsers.length > 0
                ? s.assignedUsers.map((u) => `${escapeHtml(u.username)} (${escapeHtml(u.permission)})`).join(', ')
                : 'Hanya Admin'
            }</p>`
          : '';

      const primaryBtn =
        ['stopped', 'hibernated'].includes(status)
          ? `<button type="button" data-action="restart" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary">
               <i data-lucide="play" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
               <span>Aktifkan</span>
             </button>`
          : canScanQr
            ? `<button type="button" data-action="qr" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary">
                 <i data-lucide="qr-code" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                 <span>${status === 'qr_ready' ? 'Tampilkan QR' : 'Hubungkan'}</span>
               </button>`
            : isConnected
              ? `<button type="button" data-action="test-send" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary">
                   <i data-lucide="send" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                   <span>Uji Kirim</span>
                 </button>`
              : '';

      const rawDailyLimit = Number(s.daily_limit || 0);
      const dailyLimit = Number(s.effective_daily_limit ?? rawDailyLimit);
      const hourlyLimit = Number(s.hourly_limit || 0);
      const todaySent = Number(s.today_messages_sent ?? 0);
      const warmupBadge = s.warmup_enabled
        ? `<span class="app-badge app-badge-amber text-[11px]" title="Progressive Warm-up aktif">Warmup ${dailyLimit}/hr</span>`
        : '';
      const quotaPct = dailyLimit > 0 ? Math.min(100, Math.round((todaySent / dailyLimit) * 100)) : 0;
      const quotaBarCls =
        quotaPct >= 100
          ? 'bg-[var(--danger-solid)]'
          : quotaPct >= 80
            ? 'bg-[var(--amber-border)]'
            : 'bg-[var(--brand-primary)]';

      return `
        <article class="app-card app-session-card p-5 flex flex-col justify-between gap-4 min-w-0 relative" data-session-card="${escapeHtml(s.session_id)}">
          <div class="space-y-3.5 min-w-0">
            <div class="space-y-2">
              <div class="flex flex-wrap items-start justify-between gap-2">
                <div class="flex items-center gap-3 min-w-0 flex-1">
                  <span class="app-horizon-icon-sq shrink-0" aria-hidden="true">
                    <i data-lucide="smartphone" class="w-4 h-4"></i>
                  </span>
                  <div class="min-w-0 flex-1">
                    <h3 class="text-sm sm:text-base font-bold tracking-tight app-text-primary break-words leading-snug">${escapeHtml(s.account_name)}</h3>
                    <p class="text-xs font-mono app-text-muted truncate" title="${escapeHtml(s.session_id)}">ID: ${escapeHtml(s.session_id)}</p>
                  </div>
                </div>

                <span class="${meta.badgeClass} max-w-full shrink-0">
                  <i data-lucide="${meta.icon}" class="w-3.5 h-3.5 shrink-0${meta.iconClass ? ` ${meta.iconClass}` : ''}" aria-hidden="true"></i>
                  <span>${escapeHtml(statusLabel)}</span>
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(s.category || 'general')}</span>
                ${permBadge}
                ${warmupBadge}
              </div>
            </div>

            <dl class="app-subcard p-3.5 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs tabular-nums">
              <div class="min-w-0">
                <dt class="app-text-muted">Nomor WhatsApp</dt>
                <dd class="mt-0.5 font-mono font-semibold app-text-primary break-words">${s.phone_number ? escapeHtml(s.phone_number) : 'Belum ditautkan'}</dd>
              </div>
              <div class="min-w-0">
                <dt class="app-text-muted">Pesan Terkirim</dt>
                <dd data-session-sent="${escapeHtml(s.session_id)}" class="mt-0.5 font-mono font-semibold app-text-primary">Hari ini: ${todaySent}${dailyLimit > 0 ? `/${dailyLimit}` : ''}${hourlyLimit > 0 ? ` (${hourlyLimit}/jam)` : ''}<span class="block text-[11px] font-normal app-text-muted">Total: ${Number(s.messages_sent || 0)}</span></dd>
                ${
                  dailyLimit > 0
                    ? `<div class="mt-1.5 w-full h-1.5 rounded-full bg-[var(--bg-surface)] border border-[var(--border-subtle)] overflow-hidden" title="Pemakaian kuota harian ${quotaPct}%">
                         <div data-session-sent-bar="${escapeHtml(s.session_id)}" class="h-full rounded-full transition-all duration-300 ${quotaBarCls}" style="width: ${quotaPct}%"></div>
                       </div>`
                    : ''
                }
              </div>
              <div class="min-w-0">
                <dt class="app-text-muted">Antrean Sesi</dt>
                <dd data-session-queue="${escapeHtml(s.session_id)}" class="mt-0.5 font-mono font-semibold app-text-primary">${qWaiting} antre / ${qActive} proses${qPaused ? ' (Jeda)' : ''}</dd>
              </div>
              <div class="min-w-0">
                <dt class="app-text-muted">Aktivitas Terakhir</dt>
                <dd data-session-activity="${escapeHtml(s.session_id)}" class="mt-0.5 font-mono app-text-secondary">${escapeHtml(formatTime(s.last_active))}</dd>
              </div>
            </dl>

            <div class="space-y-1.5 text-xs">
              ${
                s.webhook_url
                  ? `<p class="flex items-start gap-1.5 app-text-muted break-all"><i data-lucide="webhook" class="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true"></i><span><span class="font-semibold app-text-secondary">Webhook:</span> <span class="font-mono">${escapeHtml(s.webhook_url)}</span></span></p>`
                  : '<p class="flex items-center gap-1.5 app-text-muted"><i data-lucide="webhook" class="w-3.5 h-3.5 shrink-0 opacity-60" aria-hidden="true"></i><span>Webhook: belum dikonfigurasi</span></p>'
              }
              ${assignedInfo}
              ${
                s.lastError
                  ? `<p class="flex items-start gap-1.5 font-medium text-[var(--danger-text)] break-words"><i data-lucide="alert-circle" class="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true"></i><span>Catatan: ${escapeHtml(s.lastError)}</span></p>`
                  : ''
              }
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[var(--border-subtle)]">
            <div class="flex flex-wrap items-center gap-2">
              ${primaryBtn}
              ${
                isConnected
                  ? `<button type="button" data-action="groups" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-secondary">
                       <i data-lucide="messages-square" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
                       <span>Grup WA</span>
                     </button>`
                  : ''
              }
            </div>
            ${buildSessionMenuHtml(s)}
          </div>
        </article>
      `;
    })
    .join('');

  refreshIcons(grid);
  if (state.openCardMenuId) {
    openCardMenu(state.openCardMenuId, { animate: false });
  }
}

export async function loadSessions({ silent = false } = {}) {
  if (!state.authType) return;
  const loadingEl = byId('sessionsLoadingState');
  const errorEl = byId('sessionsErrorState');
  const errorMsgEl = byId('sessionsErrorMessage');
  const emptyEl = byId('sessionsEmptyState');

  if (!silent) {
    loadingEl?.classList.remove('hidden');
    errorEl?.classList.add('hidden');
    emptyEl?.classList.add('hidden');
  }

  try {
    const res = await apiFetch('/api/sessions');
    state.sessions = res.data || [];
    state.quota = res.quota || null;
    state.queueMode = res.queueMode || state.queueMode;
    state.dirty.sessions = false;
    state.loadedFlags.sessions = true;

    if (res.summary) {
      const sentEl = byId('metricTotalSent');
      const failEl = byId('metricFailedLogs');
      if (sentEl) sentEl.textContent = String(res.summary.totalMessagesSent ?? 0);
      if (failEl) failEl.textContent = String(res.summary.failedLogs ?? 0);
    }

    loadingEl?.classList.add('hidden');
    errorEl?.classList.add('hidden');
    updateAuthChrome();
    renderSessions();
    renderSessionSelects();
    renderOverviewMetrics();
    if (state.currentRoute === '/dashboard' && state.activeView === 'dasbor' && !state.isBootstrappingRoute) {
      loadDashboardAnalytics();
    }
    if (state.activeView === 'riwayat') callbacks.renderQueueControls?.();
    if (state.activeView === 'integrasi') callbacks.renderIntegrationPanel?.();
  } catch (err) {
    loadingEl?.classList.add('hidden');
    if (err.status === 401) {
      callbacks.onAuthExpired?.('Sesi login Anda telah berakhir. Silakan masuk kembali.');
    } else {
      if (errorMsgEl) errorMsgEl.textContent = err.message || 'Terjadi kesalahan saat menghubungi server.';
      errorEl?.classList.remove('hidden');
    }
  }
}

export function renderLiveLogs() {
  const pane = byId('liveLogsPane');
  if (!pane) return;
  const levelFilter = state.liveLogFilter?.level || 'all';
  const queryFilter = String(state.liveLogFilter?.q || '').trim().toLowerCase();

  const filtered = state.liveLogs.filter((l) => {
    if (state.logSessionFilter && l.session_id !== state.logSessionFilter) return false;
    if (levelFilter !== 'all' && (l.level || 'info') !== levelFilter) return false;
    if (queryFilter) {
      const hay = `${l.session_id || ''} ${l.message || ''}`.toLowerCase();
      if (!hay.includes(queryFilter)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    pane.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Belum ada log real-time pada sesi browser ini.</p>';
    return;
  }

  const levelMeta = {
    success: { border: 'border-l-[var(--brand-primary)]', badge: 'app-badge app-badge-emerald', tag: 'OK' },
    error: { border: 'border-l-[var(--danger-border)]', badge: 'app-badge app-badge-danger', tag: 'ERR' },
    warn: { border: 'border-l-[var(--amber-border)]', badge: 'app-badge app-badge-amber', tag: 'WARN' },
    info: { border: 'border-l-[var(--border-control)]', badge: 'app-badge app-badge-neutral', tag: 'INFO' },
  };

  pane.innerHTML = filtered
    .map((item) => {
      const m = levelMeta[item.level] || levelMeta.info;
      return `
        <div class="app-subcard border-l-[3px] ${m.border} p-2.5 text-xs space-y-1">
          <div class="flex items-center justify-between gap-2 font-mono text-[11px] app-text-muted">
            <span class="inline-flex items-center gap-1.5 min-w-0">
              <span class="${m.badge} px-1.5 py-0 text-[11px]">${m.tag}</span>
              <span class="font-semibold app-text-primary truncate">${escapeHtml(item.session_id || 'system')}</span>
            </span>
            <span class="tabular-nums shrink-0">${escapeHtml(formatTime(item.timestamp))}</span>
          </div>
          <p class="break-words app-text-secondary leading-relaxed">${escapeHtml(item.message)}</p>
        </div>
      `;
    })
    .join('');
}

export function renderDbLogs() {
  const pane = byId('dbLogsPane');
  if (!pane) return;
  const searchQ = String(state.liveLogFilter?.q || '')
    .trim()
    .toLowerCase();
  const filtered = state.dbLogs.filter((l) => {
    if (state.logSessionFilter && l.session_id !== state.logSessionFilter) return false;
    if (searchQ) {
      const hay = `${l.session_id || ''} ${l.target_number || ''} ${l.content || ''} ${l.triggered_by || ''} ${l.error_message || ''} ${l.status || ''}`.toLowerCase();
      if (!hay.includes(searchQ)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    pane.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Belum ada riwayat pesan di database.</p>';
    return;
  }

  pane.innerHTML = filtered
    .map((row) => {
      const src = String(row.source_channel || '').toLowerCase();
      const trig = String(row.triggered_by || '').toLowerCase();
      const originLabel =
        src === 'api' || trig.startsWith('apikey:') || trig === 'master'
          ? 'API'
          : src === 'automation' ||
              trig.startsWith('schedule:') ||
              trig.startsWith('campaign:') ||
              trig.startsWith('autoreply:') ||
              trig.startsWith('flow:')
            ? 'Otomasi'
            : 'Dashboard';
      const badgeCls =
        row.status === 'failed'
          ? 'app-badge app-badge-danger'
          : ['sent', 'delivered', 'read'].includes(row.status)
            ? 'app-badge app-badge-emerald'
            : 'app-badge app-badge-amber';

      return `
        <div class="app-subcard p-2.5 text-xs space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="font-mono font-semibold app-text-primary truncate">Keluar (${originLabel}) | ${escapeHtml(row.session_id)}</span>
            <span class="${badgeCls} text-[11px]">${escapeHtml(row.status)}</span>
          </div>
          <p class="font-mono text-[11px] app-text-muted break-all tabular-nums">
            Ke: ${escapeHtml(row.target_number)} (${escapeHtml(formatTime(row.created_at))})
          </p>
          <p class="break-words app-text-secondary">${escapeHtml(row.content || '-')}</p>
          ${row.triggered_by ? `<p class="text-[11px] font-mono app-text-muted">Oleh: ${escapeHtml(row.triggered_by)}</p>` : ''}
          ${row.error_message ? `<p class="text-[11px] font-medium text-[var(--danger-text)] break-words">Error: ${escapeHtml(row.error_message)}</p>` : ''}
        </div>
      `;
    })
    .join('');
}

export async function loadDbLogs() {
  if (!state.authType) return;
  const pane = byId('dbLogsPane');
  if (!pane) return;
  pane.innerHTML = '<p class="text-xs app-text-muted py-6 text-center">Memuat riwayat pesan...</p>';
  try {
    const query = state.logSessionFilter
      ? `?session_id=${encodeURIComponent(state.logSessionFilter)}&limit=25`
      : '?limit=25';
    const res = await apiFetch(`/api/messages/logs${query}`);
    state.dbLogs = res.data || [];
    renderDbLogs();
  } catch (err) {
    pane.innerHTML = `<p class="text-xs text-[var(--danger-text)] p-3">Gagal memuat: ${escapeHtml(err.message)}</p>`;
  }
}

export function addLiveLog(entry) {
  state.liveLogs.unshift(entry);
  if (state.liveLogs.length > 150) state.liveLogs.length = 150;
  renderLiveLogs();
}

export function prependDbLog(logRow) {
  state.dbLogs.unshift(logRow);
  if (state.dbLogs.length > 60) state.dbLogs.length = 60;
  renderDbLogs();
}

export function upsertDbLog(logRow) {
  const idx = state.dbLogs.findIndex((item) => item.id === logRow.id);
  if (idx !== -1) state.dbLogs[idx] = logRow;
  else {
    state.dbLogs.unshift(logRow);
    if (state.dbLogs.length > 60) state.dbLogs.length = 60;
  }
  renderDbLogs();
}

export function patchSessionQueueUi(sessionId) {
  const s = state.sessions.find((item) => item.session_id === sessionId);
  if (!s) return false;
  const qWaiting = s.queue?.waiting || 0;
  const qActive = s.queue?.active || 0;
  const qPaused = Boolean(s.queue?.paused);
  const text = `${qWaiting} antre / ${qActive} proses${qPaused ? ' (Jeda)' : ''}`;
  const esc = window.CSS && CSS.escape ? CSS.escape(sessionId) : sessionId.replace(/"/g, '\\"');
  const els = document.querySelectorAll(`[data-session-queue="${esc}"]`);
  if (els.length === 0) return false;
  els.forEach((el) => {
    el.textContent = text;
  });
  return true;
}

const countedSentLogIds = new Set();

export function patchSessionActivityUi(logRow) {
  if (!logRow?.session_id) return;
  const s = state.sessions.find((item) => item.session_id === logRow.session_id);
  if (!s) return;
  const nextActive = logRow.created_at || new Date().toISOString();
  s.last_active = nextActive;

  if (logRow.status === 'sent' && logRow.direction === 'outbound' && logRow.id && !countedSentLogIds.has(logRow.id)) {
    countedSentLogIds.add(logRow.id);
    if (countedSentLogIds.size > 500) countedSentLogIds.clear();
    s.messages_sent = Number(s.messages_sent || 0) + 1;
    s.today_messages_sent = Number(s.today_messages_sent ?? 0) + 1;
  }

  const esc = window.CSS && CSS.escape ? CSS.escape(s.session_id) : s.session_id.replace(/"/g, '\\"');
  const rawDailyLimit = Number(s.daily_limit || 0);
  const dailyLimit = Number(s.effective_daily_limit ?? rawDailyLimit);
  const hourlyLimit = Number(s.hourly_limit || 0);
  const todaySent = Number(s.today_messages_sent ?? 0);
  const sentLabel = `Hari ini: ${todaySent}${dailyLimit > 0 ? `/${dailyLimit}` : ''}${hourlyLimit > 0 ? ` (${hourlyLimit}/jam)` : ''} | Total: ${Number(s.messages_sent || 0)}`;
  document.querySelectorAll(`[data-session-sent="${esc}"]`).forEach((el) => {
    el.textContent = sentLabel;
  });
  if (dailyLimit > 0) {
    const pct = Math.min(100, Math.round((todaySent / dailyLimit) * 100));
    document.querySelectorAll(`[data-session-sent-bar="${esc}"]`).forEach((bar) => {
      bar.style.width = `${pct}%`;
      bar.classList.remove('bg-[var(--brand-primary)]', 'bg-[var(--amber-border)]', 'bg-[var(--danger-solid)]');
      bar.classList.add(
        pct >= 100 ? 'bg-[var(--danger-solid)]' : pct >= 80 ? 'bg-[var(--amber-border)]' : 'bg-[var(--brand-primary)]'
      );
    });
  }
  document.querySelectorAll(`[data-session-activity="${esc}"]`).forEach((el) => {
    el.textContent = formatTime(nextActive);
  });
}

let qrPollInFlight = false;
let lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };

function parseQrExpiresAtMs(rawExpiresAt, fallbackIntervalSec = 20) {
  if (typeof rawExpiresAt === 'number' && Number.isFinite(rawExpiresAt) && rawExpiresAt > 0) {
    return rawExpiresAt;
  }
  if (typeof rawExpiresAt === 'string' && rawExpiresAt.trim()) {
    const asNum = Number(rawExpiresAt);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(rawExpiresAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Date.now() + fallbackIntervalSec * 1000;
}

function stopQrCountdownTimer() {
  if (state.qrTimer?.timerId) {
    clearInterval(state.qrTimer.timerId);
    state.qrTimer.timerId = null;
  }
  byId('qrCountdownWrap')?.classList.add('hidden');
}

function stopQrModalPolling() {
  if (state.qrPollTimerId) {
    clearInterval(state.qrPollTimerId);
    state.qrPollTimerId = null;
  }
  qrPollInFlight = false;
}

function startQrModalPolling(sessionId) {
  stopQrModalPolling();
  state.qrModalOpenedAt = Date.now();
  const pollOnce = async () => {
    if (state.activeQrSessionId !== sessionId || byId('qrModal')?.classList.contains('hidden')) {
      stopQrModalPolling();
      return;
    }
    const lastQrEv = Math.max(
      Number(state.lastQrUiEventAt || 0),
      Number(state.lastQrSessionEventAt instanceof Map ? state.lastQrSessionEventAt.get(sessionId) || 0 : 0)
    );
    if (
      state.socket?.connected &&
      lastQrEv >= (state.qrModalOpenedAt || 0) &&
      lastQrEv > 0 &&
      Date.now() - lastQrEv < 25000
    ) {
      return;
    }
    if (qrPollInFlight) return;
    qrPollInFlight = true;
    const pollStartedAt = Date.now();
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/qr`, {
        timeoutMs: 8000,
        keepAliveOnViewSwitch: true,
      });
      if (state.activeQrSessionId !== sessionId || byId('qrModal')?.classList.contains('hidden')) {
        stopQrModalPolling();
        return;
      }
      if ((state.lastQrUiEventAt || 0) > pollStartedAt) {
        return;
      }
      const data = res?.data;
      if (!data) return;
      const target = state.sessions.find((s) => s.session_id === sessionId);
      if (target) {
        target.status = data.status;
        target.runtime_status = data.status;
        target.qrDataUrl = data.qrDataUrl || null;
        target.hasQr = Boolean(data.qrDataUrl);
        target.qrAttempt = data.qrAttempt || 0;
        target.qrMaxAttempts = data.qrMaxAttempts || 0;
        target.qrExpiresAt = data.qrExpiresAt || null;
        target.loadingPercent = data.loadingPercent || 0;
        target.lastError = data.lastError || null;
      }
      if (data.status === 'connected') {
        stopQrModalPolling();
        showToast(`Akun ${sessionId} terhubung`, 'success');
        closeModal('qrModal');
        loadSessions({ silent: true });
        return;
      }
      updateQrModalView(sessionId, data.status, data.qrDataUrl, data.loadingPercent, data.lastError, data);
      if (['qr_timeout', 'logged_out', 'auth_failed'].includes(data.status)) {
        stopQrModalPolling();
      }
    } catch {
      // Transient LAN/timeout errors during polling are retried on next interval tick.
    } finally {
      qrPollInFlight = false;
    }
  };
  state.qrPollTimerId = setInterval(pollOnce, 2000);
}

function startQrCountdownTimer(sessionId, payload = {}) {
  const intervalSec = Math.max(5, Number(payload.qrIntervalSeconds || 20));
  const expiresAt = parseQrExpiresAtMs(payload.expiresAt ?? payload.qrExpiresAt, intervalSec);
  const attempt = Number(payload.attempt ?? payload.qrAttempt ?? 0);
  const maxAttempts = Number(payload.maxAttempts ?? payload.qrMaxAttempts ?? 0);

  if (
    state.qrTimer?.timerId &&
    state.qrTimer.sessionId === sessionId &&
    state.qrTimer.expiresAt === expiresAt &&
    state.qrTimer.attempt === attempt
  ) {
    return;
  }

  stopQrCountdownTimer();
  const wrap = byId('qrCountdownWrap');
  const attemptEl = byId('qrAttemptText');
  const textEl = byId('qrCountdownText');
  const barEl = byId('qrCountdownBar');
  if (!wrap || !textEl || !barEl) return;

  wrap.classList.remove('hidden');
  if (attemptEl) {
    attemptEl.textContent = attempt > 0 && maxAttempts > 0 ? `QR #${attempt}/${maxAttempts}` : 'QR Aktif';
  }

  const tick = () => {
    if (state.activeQrSessionId !== sessionId || byId('qrModal')?.classList.contains('hidden')) {
      stopQrCountdownTimer();
      return;
    }
    const remMs = Math.max(0, expiresAt - Date.now());
    const remSec = Math.ceil(remMs / 1000);
    const pct = Math.max(0, Math.min(100, Math.round((remMs / (intervalSec * 1000)) * 100)));
    textEl.textContent = `${remSec} dtk`;
    barEl.style.width = `${pct}%`;
    if (remMs <= 0) {
      textEl.textContent = 'Menyegarkan...';
    }
  };

  tick();
  state.qrTimer = {
    sessionId,
    expiresAt,
    attempt,
    timerId: setInterval(tick, 1000),
  };
}

export function onPairingCodeReceived(payload) {
  if (!payload?.pairingCode && !payload?.code) return;
  const code = payload.pairingCode || payload.code;
  const box = byId('qrPairingCodeBox');
  const codeEl = byId('qrPairingCodeText');
  if (box && codeEl) {
    codeEl.textContent = code;
    box.classList.remove('hidden');
  }
}

export function switchQrTabMode(mode = 'scan') {
  const tabScan = byId('tabQrModeScan');
  const tabPairing = byId('tabQrModePairing');
  const scanPanel = byId('qrScanPanel');
  const pairingPanel = byId('qrPairingPanel');
  const isPairing = mode === 'pairing';
  if (tabScan && tabPairing) {
    setTabActive([tabScan, tabPairing], (b) => (isPairing ? b === tabPairing : b === tabScan));
  }
  scanPanel?.classList.toggle('hidden', isPairing);
  pairingPanel?.classList.toggle('hidden', !isPairing);
}

export function updateQrLoadingText(percent, message) {
  const statusEl = byId('qrStatusText');
  const subEl = byId('qrSubStatusText');
  if (statusEl) statusEl.textContent = `Menyinkronkan WhatsApp (${percent}%)...`;
  if (subEl) subEl.textContent = message || 'Memuat percakapan sesi.';
}

export function updateQrModalView(sessionId, status, qrDataUrl, loadingPercent = 0, lastError = null, qrMeta = null) {
  const sub = byId('qrSessionSubtitle');
  const img = byId('qrImageEl');
  const spinner = byId('qrSpinnerWrap');
  const statusEl = byId('qrStatusText');
  const subEl = byId('qrSubStatusText');
  if (sub) sub.textContent = `Sesi: ${sessionId} (${status})`;

  const resolvedQrUrl =
    status === 'qr_ready'
      ? qrDataUrl || (lastQrModalCache.sessionId === sessionId ? lastQrModalCache.qrDataUrl : null)
      : null;
  const resolvedMeta =
    qrMeta || (status === 'qr_ready' && lastQrModalCache.sessionId === sessionId ? lastQrModalCache.qrMeta : null);

  if (status === 'qr_ready' && resolvedQrUrl) {
    lastQrModalCache = { sessionId, qrDataUrl: resolvedQrUrl, qrMeta: resolvedMeta };
    spinner?.classList.add('hidden');
    if (img.getAttribute('src') !== resolvedQrUrl) {
      img.src = resolvedQrUrl;
    }
    img.classList.remove('hidden');
    statusEl.textContent = 'Pindai QR Code ini dari aplikasi WhatsApp';
    subEl.textContent = 'WhatsApp > Perangkat Tertaut > Tautkan Perangkat';
    startQrCountdownTimer(sessionId, resolvedMeta || {});
  } else if (status === 'connected') {
    lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };
    spinner?.classList.add('hidden');
    stopQrCountdownTimer();
    stopQrModalPolling();
    img.classList.add('hidden');
    img.removeAttribute('src');
    statusEl.textContent = 'Akun sudah terhubung.';
    subEl.textContent = 'Sesi siap digunakan untuk mengirim dan menerima pesan.';
  } else if (status === 'authenticated') {
    lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };
    spinner?.classList.remove('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    img.removeAttribute('src');
    statusEl.textContent = `Autentikasi berhasil (${loadingPercent}%).`;
    subEl.textContent = 'Sedang menyinkronkan data sesi WhatsApp.';
  } else if (['qr_timeout', 'error', 'auth_failed'].includes(status)) {
    lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };
    spinner?.classList.add('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    img.removeAttribute('src');
    statusEl.textContent = lastError || 'Sesi tidak aktif atau QR kedaluwarsa.';
    subEl.textContent = 'Klik tombol Generate Ulang QR di bawah untuk memulai ulang.';
  } else {
    lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };
    spinner?.classList.remove('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    img.removeAttribute('src');
    statusEl.textContent = 'Menyiapkan instance browser WhatsApp...';
    subEl.textContent = lastError
      ? `Menyambung ulang (${lastError}).`
      : 'QR Code akan muncul otomatis dalam beberapa detik.';
  }
}

export async function openQrModal(sessionId) {
  state.activeQrSessionId = sessionId;
  stopQrModalPolling();
  lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };
  switchQrTabMode('scan');
  byId('qrPairingCodeBox')?.classList.add('hidden');
  byId('qrPairingError')?.classList.add('hidden');
  updateQrModalView(sessionId, 'connecting', null);
  openModal('qrModal');
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/qr?autoStart=true`, {
      timeoutMs: 35000,
    });
    if (state.activeQrSessionId !== sessionId || byId('qrModal')?.classList.contains('hidden')) return;
    const data = res.data;
    if (data.status === 'connected') {
      showToast(`Akun ${sessionId} terhubung`, 'success');
      closeModal('qrModal');
      loadSessions({ silent: true });
      return;
    }
    updateQrModalView(sessionId, data.status, data.qrDataUrl, data.loadingPercent, data.lastError, data);
    if (!['qr_timeout', 'logged_out', 'auth_failed'].includes(data.status)) {
      startQrModalPolling(sessionId);
    }
  } catch (err) {
    updateQrModalView(sessionId, 'error', null, 0, err.message);
  }
}

function renderGroupsModalList() {
  const gs = state.groupsModalState;
  const container = byId('groupsListContainer');
  syncPaginationBar(byId('groupsModalPaginationBar'), gs.pagination, gs.rows.length, 'grup WA');
  if (!container) return;

  if (gs.rows.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Belum ada grup WhatsApp tersinkron pada akun ini. Klik Sinkron Ulang jika akun terhubung.</p>';
    return;
  }

  container.innerHTML = gs.rows
    .map(
      (g) => `
        <div class="app-subcard p-3 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="font-bold app-text-primary truncate">${escapeHtml(g.name)} (${g.participantCount} anggota)</p>
            <p class="font-mono app-text-muted break-all">${escapeHtml(g.id)}</p>
          </div>
          <div class="flex flex-wrap gap-2 shrink-0">
            <button type="button" data-group-copy="${escapeHtml(g.id)}" class="app-btn app-btn-xs app-btn-secondary">Salin ID</button>
            <button type="button" data-group-manage="${escapeHtml(g.id)}" data-group-session="${escapeHtml(gs.sessionId)}" class="app-btn app-btn-xs app-btn-secondary">Kelola</button>
            <button type="button" data-group-use="${escapeHtml(g.id)}" data-group-name="${escapeHtml(g.name || '')}" data-group-session="${escapeHtml(gs.sessionId)}" class="app-btn app-btn-xs app-btn-primary">Pilih</button>
            <button type="button" data-group-del-modal="${escapeHtml(g.id)}" data-group-session="${escapeHtml(gs.sessionId)}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
          </div>
        </div>
      `
    )
    .join('');
}

async function fetchGroupsModalPage(page = 1) {
  const gs = state.groupsModalState;
  const sessionId = gs.sessionId;
  if (!sessionId) return;

  const container = byId('groupsListContainer');
  if (container && gs.rows.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Mengambil daftar grup WhatsApp...</p>';
  }

  const token = groupsModalTracker.next();
  const limit = Number(gs.pagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('groupsModalSearchInput')?.value.trim() || '';
  if (qVal) params.set('q', qVal);

  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/groups?${params.toString()}`, {
      signal: groupsModalTracker.signal(),
    });
    if (!groupsModalTracker.isLatest(token)) return;
    gs.rows = res.data || [];
    gs.pagination = res.pagination || {
      page,
      limit,
      total: gs.rows.length,
      totalPages: 1,
    };
    renderGroupsModalList();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !groupsModalTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] p-3">Gagal memuat grup: ${escapeHtml(err.message)}</p>`;
    }
  }
}

export async function openGroupsModal(sessionId) {
  state.activeGroupsModalSessionId = sessionId;
  state.groupsModalState = {
    sessionId,
    q: '',
    rows: [],
    pagination: { page: 1, limit: state.groupsModalState.pagination?.limit || 25, total: 0, totalPages: 1 },
  };
  byId('createGroupPanel')?.classList.add('hidden');
  byId('groupDetailDrawer')?.classList.add('hidden');
  byId('groupsListSection')?.classList.remove('hidden');
  const searchEl = byId('groupsModalSearchInput');
  if (searchEl) searchEl.value = '';
  const subEl = byId('groupsModalSubtitle');
  if (subEl) subEl.textContent = `Sesi: ${sessionId}`;
  openModal('groupsModal');
  await fetchGroupsModalPage(1);
}

let activeGroupDetailTarget = { sessionId: '', groupId: '' };

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const resStr = String(reader.result || '');
      const b64 = resStr.includes(',') ? resStr.split(',')[1] : resStr;
      resolve({ base64: b64, mimetype: file.type || 'application/octet-stream', filename: file.name });
    };
    reader.onerror = () => reject(new Error('Gagal membaca file'));
    reader.readAsDataURL(file);
  });
}

async function loadGroupJoinRequests(sessionId, groupId) {
  const box = byId('groupJoinRequestsBox');
  if (!box || !sessionId || !groupId) return;
  box.innerHTML = '<p class="text-xs app-text-muted">Memuat permintaan gabung...</p>';
  try {
    const res = await apiFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/requests`
    );
    const items = Array.isArray(res.data) ? res.data : [];
    if (items.length === 0) {
      box.innerHTML = '<p class="text-xs app-text-muted">Tidak ada permintaan gabung tertunda.</p>';
      return;
    }
    box.innerHTML = `
      <div class="flex flex-wrap gap-1.5 pb-1.5 border-b border-[var(--border-subtle)]">
        <button type="button" data-grp-req-action="approve" data-grp-req-all="true" class="app-btn app-btn-xs app-btn-primary">Setujui Semua (${items.length})</button>
        <button type="button" data-grp-req-action="reject" data-grp-req-all="true" class="app-btn app-btn-xs app-btn-danger">Tolak Semua</button>
      </div>
      ${items
        .map(
          (r) => `
            <div class="flex items-center justify-between gap-2 py-1 border-b border-[var(--border-subtle)] last:border-b-0">
              <span class="font-mono text-xs app-text-primary truncate">${escapeHtml(r.user || r.id)}</span>
              <div class="flex gap-1 shrink-0">
                <button type="button" data-grp-req-action="approve" data-grp-req-id="${escapeHtml(r.id)}" class="app-btn app-btn-xs app-btn-primary">Setujui</button>
                <button type="button" data-grp-req-action="reject" data-grp-req-id="${escapeHtml(r.id)}" class="app-btn app-btn-xs app-btn-danger">Tolak</button>
              </div>
            </div>
          `
        )
        .join('')}
    `;
  } catch (err) {
    box.innerHTML = `<p class="text-xs app-text-muted">${escapeHtml(err.message || 'Permintaan gabung tidak tersedia.')}</p>`;
  }
}

function renderGroupDetailDrawer(detail) {
  const bodyEl = byId('groupDetailBody');
  const titleEl = byId('groupDetailTitle');
  const jidEl = byId('groupDetailJid');
  if (!bodyEl) return;
  if (titleEl) titleEl.textContent = `${detail.name || 'Grup WhatsApp'} (${detail.participantCount || 0} anggota)`;
  if (jidEl) jidEl.textContent = detail.id || '';

  const participantsHtml =
    Array.isArray(detail.participants) && detail.participants.length > 0
      ? detail.participants
          .map(
            (p) => `
              <div class="flex flex-wrap items-center justify-between gap-2 py-1.5 border-b border-[var(--border-subtle)] last:border-b-0">
                <div class="min-w-0">
                  <span class="font-mono font-semibold app-text-primary">${escapeHtml(p.user || p.id)}</span>
                  ${p.isSuperAdmin ? '<span class="ml-1 app-badge app-badge-emerald text-[11px]">Owner</span>' : p.isAdmin ? '<span class="ml-1 app-badge app-badge-amber text-[11px]">Admin</span>' : ''}
                </div>
                <div class="flex flex-wrap gap-1 shrink-0">
                  ${!p.isAdmin ? `<button type="button" data-grp-part-action="promote" data-grp-pid="${escapeHtml(p.id)}" class="app-btn app-btn-xs app-btn-secondary">Jadikan Admin</button>` : !p.isSuperAdmin ? `<button type="button" data-grp-part-action="demote" data-grp-pid="${escapeHtml(p.id)}" class="app-btn app-btn-xs app-btn-secondary">Cabut Admin</button>` : ''}
                  ${!p.isSuperAdmin ? `<button type="button" data-grp-part-action="remove" data-grp-pid="${escapeHtml(p.id)}" class="app-btn app-btn-xs app-btn-danger">Keluarkan</button>` : ''}
                </div>
              </div>
            `
          )
          .join('')
      : '<p class="text-xs app-text-muted py-2">Daftar anggota kosong.</p>';

  bodyEl.innerHTML = `
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
      <div>
        <label for="grpEditSubjectInput" class="app-label">Ubah Nama Grup</label>
        <input id="grpEditSubjectInput" data-grp-field="subject" type="text" value="${escapeHtml(detail.name || '')}" class="app-input text-xs" />
      </div>
      <div>
        <label for="grpEditDescInput" class="app-label">Ubah Deskripsi</label>
        <input id="grpEditDescInput" data-grp-field="description" type="text" value="${escapeHtml(detail.description || '')}" class="app-input text-xs" />
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-3 text-xs">
      <label class="inline-flex items-center gap-1.5 cursor-pointer">
        <input data-grp-field="adminsOnlySend" type="checkbox" ${detail.settings?.adminsOnlySend ? 'checked' : ''} class="app-checkbox" />
        <span>Hanya Admin Kirim Pesan</span>
      </label>
      <label class="inline-flex items-center gap-1.5 cursor-pointer">
        <input data-grp-field="adminsOnlyEdit" type="checkbox" ${detail.settings?.adminsOnlyEdit ? 'checked' : ''} class="app-checkbox" />
        <span>Hanya Admin Edit Info</span>
      </label>
      <label class="inline-flex items-center gap-1.5 cursor-pointer">
        <input data-grp-field="adminsOnlyAdd" type="checkbox" ${detail.settings?.adminsOnlyAdd ? 'checked' : ''} class="app-checkbox" />
        <span>Hanya Admin Tambah Anggota</span>
      </label>
      <button type="button" data-grp-save-info="true" class="app-btn app-btn-xs app-btn-primary ml-auto">Simpan Info Grup</button>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
      <div class="flex flex-wrap items-center gap-2 min-w-0 flex-1">
        <input data-grp-field="pictureFile" type="file" accept="image/jpeg,image/png,image/webp" aria-label="Pilih foto grup" class="app-input text-xs max-w-[220px]" />
        <button type="button" data-grp-upload-pic="true" class="app-btn app-btn-xs app-btn-secondary">Ubah Foto Grup</button>
      </div>
      <button type="button" data-grp-delete-pic="true" class="app-btn app-btn-xs app-btn-danger shrink-0">Hapus Foto Grup</button>
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[var(--border-subtle)]">
      <div class="min-w-0 flex-1">
        <span class="app-text-muted">Link Undangan:</span>
        <span class="font-mono app-text-primary break-all ml-1">${escapeHtml(detail.inviteUrl || 'Tidak tersedia / Bukan admin')}</span>
      </div>
      <div class="flex flex-wrap gap-1.5 shrink-0">
        ${detail.inviteUrl ? `<button type="button" data-grp-copy-invite="${escapeHtml(detail.inviteUrl)}" class="app-btn app-btn-xs app-btn-secondary">Salin Link</button>` : ''}
        <button type="button" data-grp-revoke-invite="true" class="app-btn app-btn-xs app-btn-secondary">Reset Link</button>
        <button type="button" data-grp-leave="true" class="app-btn app-btn-xs app-btn-danger">Keluar Grup</button>
      </div>
    </div>
    <div class="pt-2 border-t border-[var(--border-subtle)] space-y-2">
      <div class="flex flex-wrap gap-2">
        <input data-grp-field="addParticipants" type="text" placeholder="Tambah nomor anggota (pisah koma, mis: 628123...)" class="app-input font-mono text-xs flex-1 min-w-[180px]" />
        <button type="button" data-grp-add-members="true" class="app-btn app-btn-xs app-btn-primary">Tambah Anggota</button>
      </div>
      <div class="max-h-44 overflow-y-auto app-scroll-thin rounded-lg border border-[var(--border-subtle)] px-2.5 py-1">
        ${participantsHtml}
      </div>
    </div>
    <div class="pt-2 border-t border-[var(--border-subtle)] space-y-2">
      <div class="flex items-center justify-between gap-2">
        <span class="font-semibold app-text-primary">Permintaan Gabung Grup</span>
        <button type="button" data-grp-load-requests="true" class="app-btn app-btn-xs app-btn-secondary">Muat Ulang</button>
      </div>
      <div id="groupJoinRequestsBox" class="max-h-36 overflow-y-auto app-scroll-thin rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 space-y-1 text-xs"></div>
    </div>
  `;
}

async function openGroupDetailDrawer(sessionId, groupId) {
  activeGroupDetailTarget = { sessionId, groupId };
  byId('groupsListSection')?.classList.add('hidden');
  byId('createGroupPanel')?.classList.add('hidden');
  const drawer = byId('groupDetailDrawer');
  const bodyEl = byId('groupDetailBody');
  drawer?.classList.remove('hidden');
  if (bodyEl) bodyEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Memuat detail &amp; anggota grup dari WhatsApp...</p>';
  try {
    const res = await apiFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/groups/${encodeURIComponent(groupId)}/detail`
    );
    renderGroupDetailDrawer(res.data || {});
    loadGroupJoinRequests(sessionId, groupId);
  } catch (err) {
    if (bodyEl) {
      bodyEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">Gagal memuat detail grup: ${escapeHtml(err.message)}</p>`;
    }
  }
}

let activeWaStatusSessionId = '';

async function loadWaStatusList(sessionId) {
  const box = byId('waStatusListContainer');
  if (!box || !sessionId) return;
  box.innerHTML = '<p class="text-xs app-text-muted py-2">Memuat daftar status aktif...</p>';
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/status`);
    const rows = res.data || [];
    if (rows.length === 0) {
      box.innerHTML = '<p class="text-xs app-text-muted py-2 text-center">Belum ada Status/Story aktif saat ini.</p>';
      return;
    }
    box.innerHTML = rows
      .map(
        (st) => `
          <div class="app-subcard p-2 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="font-medium app-text-primary truncate">${escapeHtml(st.body || `[${st.type || 'Media'}]`)}</p>
              <p class="font-mono text-[11px] app-text-muted">${escapeHtml(st.id || '-')}</p>
            </div>
            ${
              st.id
                ? `<button type="button" data-revoke-wa-status="${escapeHtml(st.id)}" class="app-btn app-btn-xs app-btn-danger shrink-0">Hapus</button>`
                : ''
            }
          </div>
        `
      )
      .join('');
  } catch (err) {
    box.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-2">${escapeHtml(err.message)}</p>`;
  }
}

function switchWaStatusProfileTab(tab = 'status') {
  const statusPane = byId('waStatusPane');
  const profForm = byId('waProfileForm');
  const tabS = byId('tabWaStatusStory');
  const tabP = byId('tabWaProfileEdit');
  const showStatus = tab === 'status';
  statusPane?.classList.toggle('hidden', !showStatus);
  profForm?.classList.toggle('hidden', showStatus);
  if (tabS) {
    tabS.className = `app-btn app-btn-xs ${showStatus ? 'app-btn-primary' : 'app-btn-secondary'}`;
    tabS.setAttribute('aria-selected', showStatus ? 'true' : 'false');
    tabS.setAttribute('tabindex', showStatus ? '0' : '-1');
  }
  if (tabP) {
    tabP.className = `app-btn app-btn-xs ${!showStatus ? 'app-btn-primary' : 'app-btn-secondary'}`;
    tabP.setAttribute('aria-selected', !showStatus ? 'true' : 'false');
    tabP.setAttribute('tabindex', !showStatus ? '0' : '-1');
  }
}

export async function openWaStatusProfileModal(sessionId) {
  activeWaStatusSessionId = sessionId;
  const target = state.sessions.find((s) => s.session_id === sessionId);
  if (byId('waStatusProfileSubtitle')) {
    byId('waStatusProfileSubtitle').textContent = `Sesi: ${sessionId}`;
  }
  if (byId('waProfileDisplayName')) byId('waProfileDisplayName').value = target?.device_pushname || target?.account_name || '';
  if (byId('waProfileAboutStatus')) byId('waProfileAboutStatus').value = '';
  if (byId('waProfilePictureFile')) byId('waProfilePictureFile').value = '';
  if (byId('waStatusTextInput')) byId('waStatusTextInput').value = '';
  if (byId('waStatusMediaUrl')) byId('waStatusMediaUrl').value = '';
  if (byId('waStatusMediaFile')) byId('waStatusMediaFile').value = '';
  switchWaStatusProfileTab('status');
  openModal('waStatusProfileModal');
  if (target && (target.runtime_status || target.status) === 'connected' && (target.driver_type || 'wwebjs') !== 'cloud_api') {
    apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/device-info`)
      .then((res) => {
        if (activeWaStatusSessionId !== sessionId) return;
        const d = res?.data;
        if (d?.pushname && byId('waProfileDisplayName') && !byId('waProfileDisplayName').value) {
          byId('waProfileDisplayName').value = d.pushname;
        }
        if (typeof d?.about_status === 'string' && byId('waProfileAboutStatus') && !byId('waProfileAboutStatus').value) {
          byId('waProfileAboutStatus').value = d.about_status;
        }
      })
      .catch(() => {});
  }
  await loadWaStatusList(sessionId);
}

function updateCloudCallbackUrlPreview() {
  const urlEl = byId('inputCloudCallbackUrl');
  if (!urlEl) return;
  const sid = byId('inputSessionId')?.value.trim() || '<session_id>';
  const origin = window.location?.origin || '';
  urlEl.value = `${origin}/api/webhooks/meta-cloud/${sid}`;
}

function syncSessionDriverFields(driverType = 'wwebjs') {
  const isCloud = driverType === 'cloud_api';
  const mode = byId('sessionFormMode')?.value || 'create';
  byId('sessionDriverWwebjsWrap')?.classList.toggle('hidden', isCloud);
  byId('sessionDriverCloudWrap')?.classList.toggle('hidden', !isCloud);
  byId('sessionIdleHibernateWrap')?.classList.toggle('hidden', isCloud);
  byId('cloudActionsRow')?.classList.toggle('hidden', !(isCloud && mode === 'edit'));
  if (isCloud) updateCloudCallbackUrlPreview();
  if (mode === 'create' && byId('btnSessionFormSubmit')) {
    byId('btnSessionFormSubmit').textContent = isCloud ? 'Simpan & Aktifkan Cloud API' : 'Simpan & Mulai QR';
  }
}

export function openCreateSessionModal() {
  if (!canCreateSession()) {
    showToast('Akun Anda hanya diizinkan memakai sesi yang ditugaskan Admin', 'warn');
    return;
  }
  byId('sessionFormMode').value = 'create';
  byId('sessionModalTitle').textContent = 'Tambah Akun WhatsApp';
  const sidEl = byId('inputSessionId');
  sidEl.value = '';
  sidEl.disabled = false;
  byId('inputAccountName').value = '';
  byId('inputCategory').value = '';
  byId('inputDailyLimit').value = '0';
  if (byId('inputHourlyLimit')) byId('inputHourlyLimit').value = '0';
  if (byId('inputDriverType')) byId('inputDriverType').value = 'wwebjs';
  if (byId('inputIdleHibernateMinutes')) byId('inputIdleHibernateMinutes').value = '0';
  if (byId('inputProxyUrl')) byId('inputProxyUrl').value = '';
  if (byId('inputCloudPhoneId')) byId('inputCloudPhoneId').value = '';
  if (byId('inputCloudWabaId')) byId('inputCloudWabaId').value = '';
  if (byId('inputCloudVerifyToken')) byId('inputCloudVerifyToken').value = '';
  if (byId('inputCloudGraphVersion')) byId('inputCloudGraphVersion').value = 'v21.0';
  if (byId('inputCloudAccessToken')) byId('inputCloudAccessToken').value = '';
  if (byId('inputCloudAppSecret')) byId('inputCloudAppSecret').value = '';
  byId('cloudVerifyResultBox')?.classList.add('hidden');
  syncSessionDriverFields('wwebjs');
  byId('inputWebhookUrl').value = '';
  if (byId('inputWebhookSecret')) byId('inputWebhookSecret').value = '';
  byId('clearWebhookSecretRow')?.classList.add('hidden');
  if (byId('checkClearWebhookSecret')) byId('checkClearWebhookSecret').checked = false;
  if (byId('webhookSecretHint')) {
    byId('webhookSecretHint').textContent = 'Digunakan menandatangani header X-Webhook-Signature khusus sesi ini.';
  }
  document.querySelectorAll('input[name="sessionWebhookEvent"]').forEach((cb) => {
    cb.checked = true;
  });
  if (byId('inputQueueMinDelayMs')) byId('inputQueueMinDelayMs').value = '0';
  if (byId('inputQueueMaxDelayMs')) byId('inputQueueMaxDelayMs').value = '0';
  if (byId('inputQuietHoursOverride')) byId('inputQuietHoursOverride').value = '';
  if (byId('inputAutoRejectCalls')) byId('inputAutoRejectCalls').checked = false;
  if (byId('inputCallRejectMessage')) byId('inputCallRejectMessage').value = '';
  if (byId('inputWarmupEnabled')) byId('inputWarmupEnabled').checked = false;
  if (byId('inputWarmupInitial')) byId('inputWarmupInitial').value = '20';
  if (byId('inputWarmupIncrement')) byId('inputWarmupIncrement').value = '20';
  if (byId('inputWarmupMax')) byId('inputWarmupMax').value = '500';
  if (byId('inputWarmupStartDate')) byId('inputWarmupStartDate').value = '';
  if (byId('inputSessionAutoStart')) byId('inputSessionAutoStart').checked = true;
  if (byId('inputCustomSessionApiKey')) byId('inputCustomSessionApiKey').value = '';
  byId('createSessionOptsRow')?.classList.remove('hidden');
  byId('editRotateKeyRow').classList.add('hidden');
  byId('sessionFormError').classList.add('hidden');
  byId('btnSessionFormSubmit').textContent = 'Simpan & Mulai QR';
  openModal('sessionModal');
}

export function openEditSessionModal(sessionId) {
  const target = state.sessions.find((s) => s.session_id === sessionId);
  if (!target) return;
  byId('sessionFormMode').value = 'edit';
  byId('sessionModalTitle').textContent = `Ubah Konfigurasi (${sessionId})`;
  const sidEl = byId('inputSessionId');
  sidEl.value = target.session_id;
  sidEl.disabled = true;
  byId('inputAccountName').value = target.account_name || '';
  byId('inputCategory').value = target.category || '';
  byId('inputDailyLimit').value = String(Number(target.daily_limit || 0));
  if (byId('inputHourlyLimit')) byId('inputHourlyLimit').value = String(Number(target.hourly_limit || 0));
  const drvType = target.driver_type || 'wwebjs';
  const drvCfg = target.driver_config || {};
  if (byId('inputDriverType')) byId('inputDriverType').value = drvType;
  if (byId('inputIdleHibernateMinutes')) {
    byId('inputIdleHibernateMinutes').value = String(Number(target.idle_hibernate_minutes || 0));
  }
  if (byId('inputProxyUrl')) byId('inputProxyUrl').value = drvCfg.proxyUrl || '';
  if (byId('inputCloudPhoneId')) byId('inputCloudPhoneId').value = drvCfg.cloudPhoneNumberId || '';
  if (byId('inputCloudWabaId')) byId('inputCloudWabaId').value = drvCfg.cloudWabaId || '';
  if (byId('inputCloudVerifyToken')) byId('inputCloudVerifyToken').value = '';
  if (byId('inputCloudGraphVersion')) byId('inputCloudGraphVersion').value = drvCfg.cloudGraphVersion || 'v21.0';
  if (byId('inputCloudAccessToken')) byId('inputCloudAccessToken').value = '';
  if (byId('inputCloudAppSecret')) byId('inputCloudAppSecret').value = '';
  byId('cloudVerifyResultBox')?.classList.add('hidden');
  syncSessionDriverFields(drvType);
  byId('inputWebhookUrl').value = target.webhook_url || '';
  if (byId('inputWebhookSecret')) byId('inputWebhookSecret').value = '';
  byId('clearWebhookSecretRow')?.classList.toggle('hidden', !target.webhook_secret_configured);
  if (byId('checkClearWebhookSecret')) byId('checkClearWebhookSecret').checked = false;
  if (byId('webhookSecretHint')) {
    byId('webhookSecretHint').textContent = target.webhook_secret_configured
      ? 'Secret webhook sudah tersimpan. Isi field ini hanya jika ingin menggantinya.'
      : 'Belum ada secret khusus; default menggunakan env / API Key sesi.';
  }
  const subscribed = Array.isArray(target.webhook_events) && target.webhook_events.length > 0
    ? new Set(target.webhook_events)
    : null;
  document.querySelectorAll('input[name="sessionWebhookEvent"]').forEach((cb) => {
    cb.checked = subscribed ? subscribed.has(cb.value) : true;
  });
  if (byId('inputQueueMinDelayMs')) {
    byId('inputQueueMinDelayMs').value = String(Number(target.queue_min_delay_ms || 0));
  }
  if (byId('inputQueueMaxDelayMs')) {
    byId('inputQueueMaxDelayMs').value = String(Number(target.queue_max_delay_ms || 0));
  }
  if (byId('inputQuietHoursOverride')) {
    byId('inputQuietHoursOverride').value =
      target.quiet_hours_respect_override === null || target.quiet_hours_respect_override === undefined
        ? ''
        : target.quiet_hours_respect_override
          ? 'true'
          : 'false';
  }
  if (byId('inputAutoRejectCalls')) byId('inputAutoRejectCalls').checked = Boolean(target.auto_reject_calls);
  if (byId('inputCallRejectMessage')) byId('inputCallRejectMessage').value = target.call_reject_message || '';
  if (byId('inputWarmupEnabled')) byId('inputWarmupEnabled').checked = Boolean(target.warmup_enabled);
  if (byId('inputWarmupInitial')) byId('inputWarmupInitial').value = String(Number(target.warmup_initial_limit || 20));
  if (byId('inputWarmupIncrement')) byId('inputWarmupIncrement').value = String(Number(target.warmup_daily_increment || 20));
  if (byId('inputWarmupMax')) byId('inputWarmupMax').value = String(Number(target.warmup_max_limit || 500));
  if (byId('inputWarmupStartDate')) byId('inputWarmupStartDate').value = target.warmup_start_date ? String(target.warmup_start_date).slice(0, 10) : '';
  byId('createSessionOptsRow')?.classList.add('hidden');
  byId('editRotateKeyRow').classList.remove('hidden');
  byId('sessionFormError').classList.add('hidden');
  byId('btnSessionFormSubmit').textContent = 'Simpan Perubahan';
  openModal('sessionModal');
}

function renderSessionAccessList(list) {
  const container = byId('sessionAccessList');
  if (!container) return;
  if (list.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-2">Saat ini hanya Admin yang memiliki akses ke sesi ini.</p>';
    return;
  }
  container.innerHTML = list
    .map(
      (item) => `
        <div class="app-subcard flex items-center justify-between gap-2 p-2.5 text-xs">
          <div class="min-w-0">
            <p class="font-semibold app-text-primary truncate">${escapeHtml(item.full_name)} (@${escapeHtml(item.username)})</p>
            <p class="app-text-muted">Peran sesi: ${escapeHtml(item.permission)}</p>
          </div>
          <button type="button" data-revoke-user="${item.user_id}" class="app-btn app-btn-xs app-btn-danger shrink-0">Cabut</button>
        </div>
      `
    )
    .join('');
}

export async function openSessionAccessModal(sessionId) {
  state.activeAccessSessionId = sessionId;
  byId('sessionAccessSubtitle').textContent = `Sesi: ${sessionId}`;
  byId('sessionAccessList').innerHTML = '<p class="text-xs app-text-muted">Memuat daftar akses...</p>';
  openModal('sessionAccessModal');

  try {
    const [accessRes, usersRes] = await Promise.all([
      apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/access`),
      apiFetch('/api/users?role=user&limit=100'),
    ]);
    renderSessionAccessList(accessRes.data || []);
    const normalUsers = (usersRes.data || []).filter((u) => u.role === 'user');
    byId('sessionAccessUserSelect').innerHTML =
      normalUsers.length > 0
        ? normalUsers
            .map((u) => `<option value="${u.id}">${escapeHtml(u.full_name)} (@${escapeHtml(u.username)})</option>`)
            .join('')
        : '<option value="">Belum ada pengguna biasa</option>';
  } catch (err) {
    byId('sessionAccessList').innerHTML = `<p class="text-xs text-[var(--danger-text)]">Gagal memuat akses: ${escapeHtml(err.message)}</p>`;
  }
}

async function loadProfileAuthSessions() {
  const listEl = byId('profileSessionsList');
  if (!listEl) return;
  listEl.innerHTML = '<p class="text-xs app-text-muted py-3 text-center">Memuat sesi login aktif...</p>';
  try {
    const res = await apiFetch('/api/auth/sessions');
    const rows = res.data || [];
    if (rows.length === 0) {
      listEl.innerHTML = '<p class="text-xs app-text-muted py-3 text-center">Tidak ada sesi login tercatat.</p>';
      return;
    }
    listEl.innerHTML = rows
      .map(
        (item) => `
          <div class="app-subcard p-2.5 flex items-center justify-between gap-2 text-xs">
            <div class="min-w-0 space-y-0.5">
              <p class="font-semibold app-text-primary truncate">
                ${escapeHtml(item.user_agent || 'Browser / Klien')}
                ${item.isCurrent ? '<span class="ml-1 app-badge app-badge-emerald text-[11px]">Perangkat Ini</span>' : ''}
              </p>
              <p class="font-mono text-[11px] app-text-muted">IP: ${escapeHtml(item.ip_address || '-')} | Aktif: ${escapeHtml(formatTime(item.last_seen_at || item.last_used_at || item.created_at))}</p>
            </div>
            <button type="button" data-revoke-auth-jti="${escapeHtml(item.jti)}" data-revoke-current="${item.isCurrent ? '1' : '0'}" class="app-btn app-btn-xs app-btn-danger shrink-0">Cabut</button>
          </div>
        `
      )
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-2">${escapeHtml(err.message)}</p>`;
  }
}

async function loadProfileApiKeys() {
  const sessSel = byId('scopedKeySessionSelect');
  if (sessSel) {
    const admin = isAdminRole();
    const eligible = (state.sessions || []).filter((s) => admin || s.my_permission === 'owner');
    sessSel.innerHTML =
      (admin ? '<option value="">Semua Sesi (Admin)</option>' : '<option value="">Pilih sesi milik Anda...</option>') +
      eligible
        .map((s) => `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.session_id)})</option>`)
        .join('');
    if (!admin && eligible.length > 0) sessSel.value = eligible[0].session_id;
    window.LiveSelect?.syncSelect(sessSel);
  }
  const listEl = byId('profileApiKeysList');
  if (!listEl) return;
  listEl.innerHTML = '<p class="text-xs app-text-muted py-3 text-center">Memuat API Key terbatas...</p>';
  try {
    const res = await apiFetch('/api/auth/api-keys');
    const rows = res.data || [];
    if (rows.length === 0) {
      listEl.innerHTML = '<p class="text-xs app-text-muted py-3 text-center">Belum ada API Key terbatas yang dibuat.</p>';
      return;
    }
    listEl.innerHTML = rows
      .map((item) => {
        const scopes = Array.isArray(item.scopes) ? item.scopes.join(', ') : item.scopes || '-';
        const isActiveKey = item.is_active !== false;
        const scopeSessionLabel = item.session_id ? `Sesi: ${item.session_id}` : 'Global (Semua Sesi)';
        const statusBadge = isActiveKey
          ? '<span class="app-badge app-badge-emerald text-[11px]">Aktif</span>'
          : '<span class="app-badge app-badge-danger text-[11px]">Dicabut</span>';
        return `
          <div class="app-subcard p-2.5 flex items-center justify-between gap-2 text-xs ${isActiveKey ? '' : 'opacity-70'}">
            <div class="min-w-0 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <p class="font-semibold app-text-primary truncate">${escapeHtml(item.name || 'API Key')} <span class="font-mono text-[11px] app-text-muted">(${escapeHtml(item.key_prefix || 'wa_uk_')}...)</span></p>
                ${statusBadge}
              </div>
              <p class="font-mono text-[11px] app-text-muted break-all">${escapeHtml(scopeSessionLabel)} | Scope: ${escapeHtml(scopes)}</p>
              <p class="font-mono text-[11px] app-text-muted">${item.allowed_ips ? `IP: ${escapeHtml(item.allowed_ips)} | ` : ''}${item.last_used_at ? `Dipakai: ${escapeHtml(formatTime(item.last_used_at))} | ` : ''}${item.expires_at ? `Exp: ${escapeHtml(formatTime(item.expires_at))}` : 'Tanpa kedaluwarsa'}</p>
            </div>
            <button type="button" data-revoke-api-key="${item.id}" ${isActiveKey ? '' : 'disabled'} class="app-btn app-btn-xs app-btn-danger shrink-0 ${isActiveKey ? '' : 'opacity-45 cursor-not-allowed'}">${isActiveKey ? 'Cabut' : 'Dicabut'}</button>
          </div>
        `;
      })
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-2">${escapeHtml(err.message)}</p>`;
  }
}

function switchProfileTab(tab = 'general') {
  const tabGen = byId('tabProfileGeneral');
  const tabSess = byId('tabProfileSessions');
  const tabKeys = byId('tabProfileApiKeys');
  const paneGen = byId('profileGeneralPane');
  const paneSess = byId('profileSessionsPane');
  const paneKeys = byId('profileApiKeysPane');
  const tabs = [tabGen, tabSess, tabKeys].filter(Boolean);
  setTabActive(tabs, (b) =>
    (tab === 'sessions' && b === tabSess) ||
    (tab === 'apikeys' && b === tabKeys) ||
    (tab === 'general' && b === tabGen)
  );
  paneGen?.classList.toggle('hidden', tab !== 'general');
  paneSess?.classList.toggle('hidden', tab !== 'sessions');
  paneKeys?.classList.toggle('hidden', tab !== 'apikeys');
  if (tab === 'sessions') loadProfileAuthSessions();
  if (tab === 'apikeys') loadProfileApiKeys();
}

function renderProfileInfoSummary(u) {
  const infoBox = byId('profileInfoBox');
  if (!infoBox) return;
  if (state.authType === 'user' && u) {
    const quotaDesc =
      u.role === 'admin'
        ? 'Tidak terbatas (Admin)'
        : u.can_create_sessions
          ? `${state.quota?.ownedCount ?? 0} / ${u.max_sessions === 0 ? 'Tak terbatas' : u.max_sessions} sesi milik sendiri`
          : 'Hanya sesi yang ditugaskan Admin (Pola A)';
    infoBox.innerHTML = `
      <p><span class="font-semibold">Username:</span> <span class="font-mono">${escapeHtml(u.username)}</span></p>
      <p><span class="font-semibold">Nama:</span> ${escapeHtml(u.full_name)}</p>
      <p><span class="font-semibold">Peran:</span> ${u.role === 'admin' ? 'Admin' : 'Pengguna Biasa'}</p>
      <p><span class="font-semibold">Kuota Sesi:</span> ${escapeHtml(quotaDesc)}</p>
    `;
  } else {
    infoBox.innerHTML = `
      <p><span class="font-semibold">Mode Autentikasi:</span> X-API-Key</p>
      <p><span class="font-semibold">Peran:</span> ${escapeHtml(state.role || 'guest')}</p>
    `;
  }
}

let pending2faSetupToken = '';

function syncProfile2faUi(user) {
  const box = byId('profile2faBox');
  if (!box) return;
  if (state.authType !== 'user' || !user) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const enabled = Boolean(user.totp_enabled);
  const badge = byId('profile2faStatusBadge');
  if (badge) {
    badge.textContent = enabled ? 'Aktif' : 'Nonaktif';
    badge.className = `app-badge ${enabled ? 'app-badge-emerald' : 'app-badge-neutral'}`;
  }
  byId('profile2faEnablePane')?.classList.toggle('hidden', enabled);
  byId('profile2faDisablePane')?.classList.toggle('hidden', !enabled);
  if (!enabled) {
    byId('profile2faSetupPane')?.classList.add('hidden');
  }
}

export function openProfileModal() {
  const changeForm = byId('changePasswordForm');
  const editNameForm = byId('profileEditNameForm');
  const editNameFeedback = byId('profileEditNameFeedback');
  const tabsTray = byId('profileTabsTray');
  pending2faSetupToken = '';
  byId('profile2faRecoveryBox')?.classList.add('hidden');
  byId('newScopedApiKeyBanner')?.classList.add('hidden');
  if (state.authType === 'user' && state.currentUser) {
    const u = state.currentUser;
    renderProfileInfoSummary(u);
    syncProfile2faUi(u);
    if (byId('inputProfileFullName')) byId('inputProfileFullName').value = u.full_name || '';
    editNameFeedback?.classList.add('hidden');
    editNameForm?.classList.remove('hidden');
    changeForm.classList.remove('hidden');
    tabsTray?.classList.remove('hidden');
  } else {
    renderProfileInfoSummary(null);
    syncProfile2faUi(null);
    editNameForm?.classList.add('hidden');
    editNameFeedback?.classList.add('hidden');
    changeForm.classList.add('hidden');
    tabsTray?.classList.add('hidden');
  }
  switchProfileTab('general');
  byId('inputCurrentPassword').value = '';
  byId('inputNewPassword').value = '';
  byId('changePasswordError').classList.add('hidden');
  openModal('profileModal');
}

async function handleCardAction(action, sessionId, extraKey) {
  closeCardMenu({ restoreFocus: action === 'copy-key' });
  if (action === 'qr') return openQrModal(sessionId);
  if (action === 'groups') return openGroupsModal(sessionId);
  if (action === 'access') return openSessionAccessModal(sessionId);
  if (action === 'device-info') {
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/device-info`);
      const info = res.data || {};
      const batteryText = info.battery
        ? `${info.battery.level ?? '-'}% (${info.battery.plugged ? 'Mengisi daya' : 'Baterai'})`
        : '-';
      const lines = [
        `<p><strong>Nama Profil WA:</strong> ${escapeHtml(info.pushname || '-')}</p>`,
        `<p><strong>Platform:</strong> ${escapeHtml(info.platform || '-')}${info.wa_version ? ` (WA Web ${escapeHtml(info.wa_version)})` : ''}</p>`,
        `<p><strong>Baterai Ponsel:</strong> ${escapeHtml(batteryText)}</p>`,
        `<p><strong>Nomor WA:</strong> <span class="font-mono">${escapeHtml(info.phone_number || info.wid || '-')}</span></p>`,
        `<p><strong>Status Runtime:</strong> ${escapeHtml(info.runtime_status || info.status || 'connected')}</p>`,
      ].join('');
      if (window.Swal) {
        await window.Swal.fire({
          titleText: `Info Perangkat (${sessionId})`,
          html: `<div class="app-subcard p-3.5 text-left text-xs space-y-2">${lines}</div>`,
          icon: 'info',
          confirmButtonText: 'Tutup',
          closeButtonAriaLabel: 'Tutup info perangkat',
          buttonsStyling: false,
          customClass: {
            popup: 'app-swal-popup',
            title: 'app-swal-title',
            htmlContainer: 'app-swal-text',
            actions: 'app-swal-actions',
            confirmButton: 'app-btn app-btn-primary text-sm',
            closeButton: 'app-swal-close',
          },
        });
      } else {
        showToast(`${info.pushname || sessionId} (${info.platform || 'wa'}) - ${info.phone_number || '-'}`, 'info');
      }
    } catch (err) {
      showToast(`Gagal mengambil info perangkat: ${err.message}`, 'error');
    }
    return;
  }
  if (action === 'wa-status-profile') {
    return openWaStatusProfileModal(sessionId);
  }
  if (action === 'test-send') {
    const qSelect = byId('quickSessionSelect');
    const qTarget = byId('quickTargetInput');
    const qFeedback = byId('quickSendFeedback');
    if (qSelect) qSelect.value = sessionId;
    if (qTarget) qTarget.focus();
    if (qFeedback) qFeedback.textContent = `Akun ${sessionId} dipilih untuk uji kirim.`;
    return;
  }
  if (action === 'copy-key') {
    return copyToClipboard(extraKey || '', `API Key ${sessionId}`);
  }
  if (action === 'edit') {
    return openEditSessionModal(sessionId);
  }
  if (action === 'restart') {
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/start`, { method: 'POST' });
      showToast(`Memulai ulang sesi ${sessionId}`, 'info');
      await loadSessions({ silent: true });
    } catch (err) {
      showToast(`Gagal restart: ${err.message}`, 'error');
    }
    return;
  }
  if (action === 'stop') {
    openConfirmModal(
      'Hentikan Sesi Sementara',
      `Browser sesi "${sessionId}" akan dimatikan untuk menghemat RAM, namun kredensial LocalAuth tetap disimpan agar dapat langsung diaktifkan kembali tanpa scan QR.`,
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' });
          showToast(`Sesi ${sessionId} dihentikan sementara`, 'info');
          await loadSessions({ silent: true });
        } catch (err) {
          showToast(`Gagal menghentikan sesi: ${err.message}`, 'error');
        }
      }
    );
    return;
  }
  if (action === 'logout') {
    openConfirmModal(
      'Logout Sesi WhatsApp',
      `Sesi "${sessionId}" akan diputuskan dari WhatsApp dan kredensial LocalAuth dihapus.`,
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/logout`, { method: 'POST' });
          showToast(`Sesi ${sessionId} telah logout`, 'info');
          await loadSessions({ silent: true });
        } catch (err) {
          showToast(`Gagal logout: ${err.message}`, 'error');
        }
      }
    );
    return;
  }
  if (action === 'delete') {
    openConfirmModal(
      'Hapus Akun WhatsApp',
      `Menghapus "${sessionId}" akan menghentikan browser sesi, membersihkan antrean, menghapus folder LocalAuth, dan menghapus seluruh log pesan sesi ini.`,
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
          showToast(`Akun ${sessionId} berhasil dihapus`, 'success');
          await loadSessions({ silent: true });
        } catch (err) {
          showToast(`Gagal menghapus: ${err.message}`, 'error');
        }
      }
    );
  }
}

function buildSmoothSvgPath(points) {
  if (!Array.isArray(points) || points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function formatShortDayLabel(ymd) {
  const parts = String(ymd || '').split('-');
  if (parts.length !== 3) return String(ymd || '');
  return `${parts[2]}/${parts[1]}`;
}

export async function loadDashboardAnalytics() {
  const funnelBox = byId('analyticsFunnelBox');
  const heatBox = byId('analyticsHeatmapBox');
  const arBox = byId('analyticsTopAutoRepliesBox');
  const quotaBox = byId('analyticsQuotaSummaryBox');
  const trendBox = byId('analyticsTrendLineBox');
  const capsuleBox = byId('analyticsDailyCapsuleBox');
  if (!funnelBox || !heatBox || !state.authType || state.currentRoute !== '/dashboard' || state.activeView !== 'dasbor') {
    return;
  }

  const token = analyticsTracker.next();
  try {
    const sid = byId('analyticsSessionFilter')?.value || '';
    const days = byId('analyticsDaysSelect')?.value || '7';
    const rangeBadge = byId('analyticsTrendRangeBadge');
    if (rangeBadge) {
      rangeBadge.textContent = days === '1' ? 'Hari Ini' : `${days} Hari Terakhir`;
    }

    const params = new URLSearchParams({ days });
    if (sid) params.set('session_id', sid);
    const res = await apiFetch(`/api/messages/analytics?${params.toString()}`, {
      signal: analyticsTracker.signal(),
    });
    if (!analyticsTracker.isLatest(token)) return;
    const d = res.data || {};
    const f = d.funnel || {};

    const inboundMetricEl = byId('metricInboundTotal');
    const arMetricEl = byId('metricAutoReplyHits');
    if (inboundMetricEl) inboundMetricEl.textContent = String(Number(f.totalInbound || 0));
    if (arMetricEl) arMetricEl.textContent = String(Number(f.autoRepliesTriggered || 0));

    // 1. Horizon Dual-Spline Trend Line Chart (Sent vs Inbound)
    const dailyRaw = Array.isArray(d.dailyChart) ? d.dailyChart : [];
    const trendSlice = dailyRaw.length > 14 ? dailyRaw.slice(-14) : dailyRaw;
    if (trendBox) {
      const totalTraffic = trendSlice.reduce((acc, row) => acc + Number(row.sent || 0) + Number(row.inbound || 0), 0);
      const outTotalForRate = Math.max(1, Number(f.totalOutbound || 0));
      const successRatePct = f.totalOutbound ? Math.round((Number(f.sent || 0) / outTotalForRate) * 100) : 0;

      if (trendSlice.length === 0) {
        trendBox.innerHTML = '<p class="text-xs app-text-muted">Belum ada data lalu lintas harian.</p>';
      } else {
        const series = trendSlice.length === 1 ? [trendSlice[0], trendSlice[0]] : trendSlice;
        const svgW = 380;
        const svgH = 128;
        const padX = 16;
        const padTop = 14;
        const padBottom = 16;
        const usableH = svgH - padTop - padBottom;
        const maxVal = Math.max(1, ...series.map((r) => Math.max(Number(r.sent || 0), Number(r.inbound || 0))));
        const stepX = (svgW - padX * 2) / Math.max(1, series.length - 1);

        const sentPts = series.map((r, i) => ({
          x: padX + i * stepX,
          y: padTop + usableH - (Number(r.sent || 0) / maxVal) * usableH,
          val: Number(r.sent || 0),
          day: r.day,
        }));
        const inboundPts = series.map((r, i) => ({
          x: padX + i * stepX,
          y: padTop + usableH - (Number(r.inbound || 0) / maxVal) * usableH,
          val: Number(r.inbound || 0),
          day: r.day,
        }));

        const sentPath = buildSmoothSvgPath(sentPts);
        const inboundPath = buildSmoothSvgPath(inboundPts);
        const sentArea = `${sentPath} L ${sentPts[sentPts.length - 1].x.toFixed(1)} ${(svgH - padBottom).toFixed(1)} L ${sentPts[0].x.toFixed(1)} ${(svgH - padBottom).toFixed(1)} Z`;

        const labelStep = Math.max(1, Math.ceil(trendSlice.length / 7));
        const xLabelsHtml = trendSlice
          .map((r, idx) =>
            idx % labelStep === 0 || idx === trendSlice.length - 1
              ? `<span class="text-[11px] font-mono app-text-muted tabular-nums">${escapeHtml(formatShortDayLabel(r.day))}</span>`
              : ''
          )
          .filter(Boolean)
          .join('');

        trendBox.innerHTML = `
          <div class="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center">
            <div class="sm:col-span-4 space-y-2">
              <p class="text-3xl font-bold tracking-tight app-text-primary tabular-nums">${totalTraffic}</p>
              <div class="space-y-1">
                <p class="text-xs app-text-muted">Total Interaksi</p>
                <p class="text-xs app-horizon-delta-up inline-flex items-center gap-1 tabular-nums">
                  <span>+${successRatePct}% terkirim</span>
                </p>
              </div>
              <div class="pt-1 space-y-1 text-[11px] app-text-secondary">
                <div class="flex items-center gap-1.5">
                  <span class="w-2.5 h-2.5 rounded-full bg-[var(--brand-primary)] shrink-0" aria-hidden="true"></span>
                  <span>Keluar (${Number(f.sent || 0)})</span>
                </div>
                <div class="flex items-center gap-1.5">
                  <span class="w-2.5 h-2.5 rounded-full bg-[var(--brand-cyan)] shrink-0" aria-hidden="true"></span>
                  <span>Masuk (${Number(f.totalInbound || 0)})</span>
                </div>
              </div>
            </div>
            <div class="sm:col-span-8 min-w-0 space-y-1">
              <svg viewBox="0 0 ${svgW} ${svgH}" class="w-full h-32 overflow-visible" role="img" aria-label="Grafik tren pesan keluar dan masuk">
                <defs>
                  <linearGradient id="horizonSentFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stop-color="var(--brand-primary)" stop-opacity="0.18" />
                    <stop offset="100%" stop-color="var(--brand-primary)" stop-opacity="0" />
                  </linearGradient>
                </defs>
                <path d="${sentArea}" fill="url(#horizonSentFill)" />
                <path d="${inboundPath}" fill="none" stroke="var(--brand-cyan)" stroke-width="3" stroke-linecap="round" />
                <path d="${sentPath}" fill="none" stroke="var(--brand-primary)" stroke-width="3.5" stroke-linecap="round" />
                ${sentPts
                  .map(
                    (pt) =>
                      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.5" fill="var(--bg-surface)" stroke="var(--brand-primary)" stroke-width="2"><title>${escapeHtml(pt.day)}: ${pt.val} keluar terkirim</title></circle>`
                  )
                  .join('')}
                ${inboundPts
                  .map(
                    (pt) =>
                      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3" fill="var(--bg-surface)" stroke="var(--brand-cyan)" stroke-width="2"><title>${escapeHtml(pt.day)}: ${pt.val} masuk</title></circle>`
                  )
                  .join('')}
              </svg>
              <div class="flex items-center justify-between px-1">${xLabelsHtml}</div>
            </div>
          </div>
        `;
      }
    }

    // 2. Horizon Stacked Vertical Capsule Chart
    if (capsuleBox) {
      const capDays = dailyRaw.length > 9 ? dailyRaw.slice(-9) : dailyRaw;
      const maxDayTotal = Math.max(1, ...capDays.map((r) => Number(r.sent || 0) + Number(r.inbound || 0) + Number(r.failed || 0)));
      if (capDays.length === 0) {
        capsuleBox.innerHTML = '<p class="text-xs app-text-muted">Belum ada trafik harian.</p>';
      } else {
        capsuleBox.innerHTML = `
          <div class="flex items-end justify-between gap-2 sm:gap-3 h-36 pt-2 px-1">
            ${capDays
              .map((r) => {
                const sVal = Number(r.sent || 0);
                const iVal = Number(r.inbound || 0);
                const fVal = Number(r.failed || 0);
                const tot = sVal + iVal + fVal;
                const sPct = tot > 0 ? Math.max(sVal > 0 ? 8 : 0, Math.round((sVal / maxDayTotal) * 100)) : 0;
                const iPct = tot > 0 ? Math.max(iVal > 0 ? 8 : 0, Math.round((iVal / maxDayTotal) * 100)) : 0;
                const fPct = tot > 0 ? Math.max(fVal > 0 ? 6 : 0, Math.round((fVal / maxDayTotal) * 100)) : 0;
                return `
                  <div class="flex-1 min-w-0 flex flex-col items-center gap-2 h-full justify-end" title="${escapeHtml(r.day)}: Terkirim ${sVal}, Masuk ${iVal}, Gagal ${fVal}">
                    <div class="app-horizon-capsule-track w-3.5 sm:w-4 flex-1 flex flex-col justify-end">
                      ${fPct > 0 ? `<div class="w-full bg-[var(--danger-solid)]" style="height:${Math.min(100, fPct)}%"></div>` : ''}
                      ${sPct > 0 ? `<div class="w-full bg-[var(--brand-primary)]" style="height:${Math.min(100, sPct)}%"></div>` : ''}
                      ${iPct > 0 ? `<div class="w-full bg-[var(--brand-cyan)]" style="height:${Math.min(100, iPct)}%"></div>` : ''}
                    </div>
                    <span class="text-[11px] font-mono app-text-muted tabular-nums leading-none">${escapeHtml(formatShortDayLabel(r.day))}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
          <div class="flex flex-wrap items-center justify-end gap-4 pt-1 text-[11px] app-text-muted">
            <span class="inline-flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-full bg-[var(--brand-cyan)]" aria-hidden="true"></span>Masuk</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-full bg-[var(--brand-primary)]" aria-hidden="true"></span>Terkirim</span>
            <span class="inline-flex items-center gap-1.5"><span class="w-2.5 h-2.5 rounded-full bg-[var(--danger-solid)]" aria-hidden="true"></span>Gagal</span>
          </div>
        `;
      }
    }

    // 3. Horizon Donut / Pie Chart for Delivery Funnel
    const outTotal = Math.max(1, Number(f.totalOutbound || 0));
    const readVal = Number(f.readOrPlayed || 0);
    const delivOnlyVal = Math.max(0, Number(f.delivered || 0) - readVal);
    const sentOnlyVal = Math.max(0, Number(f.sent || 0) - Number(f.delivered || 0));
    const failedVal = Number(f.failed || 0);
    const pieTotal = readVal + delivOnlyVal + sentOnlyVal + failedVal;

    const r = 42;
    const circ = 2 * Math.PI * r;
    const pieSegments = [
      { label: 'Dibaca / Diputar', val: readVal, color: 'var(--brand-primary)', dotCls: 'bg-[var(--brand-primary)]' },
      { label: 'Tersampaikan', val: delivOnlyVal, color: 'var(--brand-cyan)', dotCls: 'bg-[var(--brand-cyan)]' },
      { label: 'Terkirim', val: sentOnlyVal, color: '#05cd99', dotCls: 'bg-emerald-500' },
      { label: 'Gagal', val: failedVal, color: 'var(--danger-solid)', dotCls: 'bg-[var(--danger-solid)]' },
    ];
    let offsetAcc = 0;
    const svgArcs =
      pieTotal === 0
        ? `<circle cx="60" cy="60" r="${r}" fill="none" stroke="var(--bg-subtle)" stroke-width="18" />`
        : pieSegments
            .filter((seg) => seg.val > 0)
            .map((seg) => {
              const frac = seg.val / pieTotal;
              const dash = frac * circ;
              const gap = circ - dash;
              const offset = -offsetAcc;
              offsetAcc += dash;
              return `<circle cx="60" cy="60" r="${r}" fill="none" stroke="${seg.color}" stroke-width="18" stroke-dasharray="${dash.toFixed(2)} ${gap.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 60 60)"><title>${escapeHtml(seg.label)}: ${seg.val} (${Math.round(frac * 100)}%)</title></circle>`;
            })
            .join('');

    const deliveredPct = f.totalOutbound ? Math.round((Number(f.delivered || 0) / outTotal) * 100) : 0;
    funnelBox.innerHTML = `
      <div class="flex flex-col items-center justify-center py-1">
        <div class="relative w-32 h-32 flex items-center justify-center">
          <svg viewBox="0 0 120 120" class="w-full h-full" role="img" aria-label="Diagram rasio pengiriman pesan">
            ${svgArcs}
          </svg>
          <div class="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
            <span class="text-lg font-bold app-text-primary tabular-nums">${deliveredPct}%</span>
            <span class="text-[11px] app-text-muted">Sampai</span>
          </div>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-2 pt-2 border-t border-[var(--border-subtle)]">
        ${pieSegments
          .map((seg) => {
            const pct = pieTotal > 0 ? Math.round((seg.val / pieTotal) * 100) : 0;
            return `
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 text-[11px] app-text-muted truncate">
                  <span class="w-2 h-2 rounded-full ${seg.dotCls} shrink-0" aria-hidden="true"></span>
                  <span class="truncate">${escapeHtml(seg.label)}</span>
                </div>
                <p class="text-sm font-bold app-text-primary tabular-nums pl-3.5">${pct}% <span class="text-[11px] font-mono font-normal app-text-muted">(${seg.val})</span></p>
              </div>
            `;
          })
          .join('')}
      </div>
    `;

    // 4. Check Table: Daily Quotas & Top Auto-Replies
    const quotas = Array.isArray(d.sessionQuotas) ? d.sessionQuotas : [];
    if (quotaBox) {
      quotaBox.innerHTML =
        quotas.length === 0
          ? '<p class="text-xs app-text-muted">Belum ada sesi terdaftar.</p>'
          : `
            <div class="overflow-x-auto">
              <table class="app-table text-xs">
                <thead>
                  <tr>
                    <th class="py-2 px-2">Akun WA</th>
                    <th class="py-2 px-2">Kuota</th>
                    <th class="py-2 px-2 text-right">Pakai</th>
                  </tr>
                </thead>
                <tbody>
                  ${quotas
                    .slice(0, 4)
                    .map((q) => {
                      const limitLabel = q.effectiveDailyLimit > 0 ? `${q.sentToday}/${q.effectiveDailyLimit}` : `${q.sentToday}/Bebas`;
                      const pct = q.effectiveDailyLimit > 0 ? Math.min(100, Math.round((q.sentToday / q.effectiveDailyLimit) * 100)) : 0;
                      return `
                        <tr class="tabular-nums">
                          <td class="py-2 px-2 font-semibold app-text-primary max-w-[140px] truncate">${escapeHtml(q.account_name || q.session_id)}${q.warmupEnabled ? ' <span class="app-badge app-badge-amber text-[11px]">Warm</span>' : ''}</td>
                          <td class="py-2 px-2 font-mono text-[11px] app-text-secondary">${escapeHtml(limitLabel)}</td>
                          <td class="py-2 px-2 text-right">
                            <div class="inline-flex items-center gap-2 justify-end">
                              <div class="w-14 h-1.5 rounded-full bg-[var(--bg-subtle)] overflow-hidden">
                                <div class="h-full rounded-full bg-[var(--brand-primary)]" style="width:${pct}%"></div>
                              </div>
                              <span class="font-mono text-[11px] font-semibold app-text-primary w-8 text-right">${q.effectiveDailyLimit > 0 ? `${pct}%` : '-'}</span>
                            </div>
                          </td>
                        </tr>
                      `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          `;
    }

    const topAr = Array.isArray(d.topAutoReplies) ? d.topAutoReplies : [];
    if (arBox) {
      arBox.innerHTML =
        '<p class="font-bold text-xs app-text-primary">Top Auto-Reply Paling Sering Cocok</p>' +
        (topAr.length === 0
          ? '<p class="text-[11px] app-text-muted">Belum ada pemicuan auto-reply tercatat.</p>'
          : topAr
              .slice(0, 4)
              .map(
                (rItem) =>
                  `<div class="flex items-center justify-between gap-2 text-[11px]"><span class="truncate font-mono app-text-secondary">${escapeHtml(rItem.keyword)} <span class="app-text-muted">(${escapeHtml(rItem.session_id)})</span></span><span class="app-badge app-badge-emerald font-mono shrink-0">${Number(rItem.hit_count || 0)}x</span></div>`
              )
              .join(''));
    }

    // 5. Horizon Gradient Column Chart for Hourly WIB Traffic
    const hours = Array.isArray(d.hourlyWib) ? d.hourlyWib : [];
    const maxHr = Math.max(1, ...hours.map((h) => Number(h.total || 0)));
    const totalHourly = hours.reduce((acc, h) => acc + Number(h.total || 0), 0);
    const peak = hours.reduce((best, cur) => (cur.total > best.total ? cur : best), { hour: '00', total: 0 });
    heatBox.innerHTML = `
      <div class="flex items-start justify-between gap-2">
        <div>
          <p class="text-xs font-medium app-text-muted">Trafik Jam WIB (00-23)</p>
          <p class="text-2xl font-bold tracking-tight app-text-primary tabular-nums mt-0.5">${totalHourly} <span class="text-xs font-normal app-text-muted">pesan</span></p>
        </div>
        <span class="text-[11px] app-horizon-delta-up font-mono bg-[var(--emerald-surface)] px-2.5 py-1 rounded-full shrink-0">Puncak ${escapeHtml(peak.hour)}:00</span>
      </div>
      <div class="flex items-end gap-1 h-36 pt-3">
        ${hours
          .map((h) => {
            const pct = h.total > 0 ? Math.max(14, Math.round((h.total / maxHr) * 100)) : 4;
            const cls = h.total === 0 ? 'bg-[var(--bg-subtle)]' : 'app-horizon-bar-grad';
            return `<div class="flex-1 min-w-0 flex flex-col items-center justify-end h-full gap-1.5" title="${escapeHtml(h.hour)}:00 WIB - Total ${h.total} (Keluar ${h.outbound}, Masuk ${h.inbound})"><div class="w-full rounded-t-full ${cls}" style="height:${pct}%"></div><span class="text-[11px] font-mono app-text-muted leading-none">${Number(h.hour) % 4 === 0 ? escapeHtml(h.hour) : ''}</span></div>`;
          })
          .join('')}
      </div>
    `;

    const slaBox = byId('analyticsOperatorSlaBox');
    if (slaBox) {
      const sla = d.operatorSla || {};
      const avgSec = sla.avgFirstResponseSec;
      const avgLabel = avgSec === null || avgSec === undefined ? '-' : avgSec >= 60 ? `${Math.round(avgSec / 60)} mnt` : `${avgSec} dtk`;
      const ops = Array.isArray(sla.operators) ? sla.operators : [];
      slaBox.innerHTML = `
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
          <div class="app-subcard p-3">
            <p class="text-[11px] app-text-muted">Rata-Rata Respon Pertama</p>
            <p class="text-lg font-bold app-text-primary tabular-nums mt-0.5">${escapeHtml(avgLabel)}</p>
          </div>
          <div class="app-subcard p-3">
            <p class="text-[11px] app-text-muted">Percakapan Terjawab</p>
            <p class="text-lg font-bold text-[var(--emerald-text)] tabular-nums mt-0.5">${Number(sla.answeredCount || 0)}</p>
          </div>
          <div class="app-subcard p-3">
            <p class="text-[11px] app-text-muted">Menunggu Balasan</p>
            <p class="text-lg font-bold app-text-primary tabular-nums mt-0.5">${Number(sla.unansweredCount || 0)}</p>
          </div>
          <div class="app-subcard p-3">
            <p class="text-[11px] app-text-muted">Overdue &gt;15 Menit</p>
            <p class="text-lg font-bold ${Number(sla.overdueOpenCount || 0) > 0 ? 'text-[var(--danger-text)]' : 'app-text-primary'} tabular-nums mt-0.5">${Number(sla.overdueOpenCount || 0)}</p>
          </div>
        </div>
        ${
          ops.length > 0
            ? `<div class="app-table-wrap app-scroll-thin"><table class="app-table"><thead><tr><th>Operator</th><th>Ditugaskan</th><th>Open</th><th>Selesai</th><th>Overdue &gt;15m</th><th>Pesan Manual</th></tr></thead><tbody>${ops
                .map(
                  (op) => `
                  <tr class="tabular-nums">
                    <td class="font-semibold app-text-primary">${escapeHtml(op.full_name || op.username)} <span class="font-mono text-[11px] app-text-muted">@${escapeHtml(op.username)}</span></td>
                    <td>${Number(op.assignedTotal || 0)}</td>
                    <td>${Number(op.openCount || 0)}</td>
                    <td>${Number(op.resolvedCount || 0)}</td>
                    <td>${Number(op.overdueCount || 0) > 0 ? `<span class="app-badge app-badge-danger">${op.overdueCount}</span>` : '0'}</td>
                    <td>${Number(op.manualSentCount || 0)}</td>
                  </tr>`
                )
                .join('')}</tbody></table></div>`
            : '<p class="text-[11px] app-text-muted">Belum ada penugasan percakapan operator pada periode ini.</p>'
        }
      `;
    }
  } catch (err) {
    if (err?.isAborted) return;
    if (err?.name === 'AbortError' || !analyticsTracker.isLatest(token)) return;
    funnelBox.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

export function bindSessionEvents() {
  initPaginationBar(byId('sessionsPaginationBar'), {
    idPrefix: 'sessions',
    defaultLimit: state.sessionsPagination.limit,
    ariaLabel: 'Navigasi halaman daftar akun',
    onPageChange: (page) => {
      state.sessionsPagination.page = page;
      renderSessions();
    },
    onLimitChange: (limit) => {
      state.sessionsPagination.limit = limit;
      state.sessionsPagination.page = 1;
      renderSessions();
    },
  });

  initPaginationBar(byId('groupsModalPaginationBar'), {
    idPrefix: 'groupsModal',
    defaultLimit: state.groupsModalState.pagination.limit,
    ariaLabel: 'Navigasi halaman modal grup',
    onPageChange: (page) => fetchGroupsModalPage(page),
    onLimitChange: (limit) => {
      state.groupsModalState.pagination.limit = limit;
      fetchGroupsModalPage(1);
    },
  });

  const debouncedModalGroupSearch = debounce(() => fetchGroupsModalPage(1), 280);
  byId('groupsModalSearchInput')?.addEventListener('input', debouncedModalGroupSearch);

  byId('btnNewSession')?.addEventListener('click', openCreateSessionModal);
  byId('btnEmptyAddSession')?.addEventListener('click', openCreateSessionModal);
  byId('analyticsSessionFilter')?.addEventListener('change', loadDashboardAnalytics);
  byId('analyticsDaysSelect')?.addEventListener('change', loadDashboardAnalytics);
  byId('btnRefreshAnalytics')?.addEventListener('click', loadDashboardAnalytics);
  const triggerAnalyticsExport = (format = 'csv') => {
    const params = new URLSearchParams({
      days: byId('analyticsDaysSelect')?.value || '7',
      format,
    });
    const sid = byId('analyticsSessionFilter')?.value || '';
    if (sid) params.set('session_id', sid);
    downloadAuthorizedFile(`/api/messages/analytics/export?${params.toString()}`, `analytics-${sid || 'all'}.${format}`);
  };
  byId('btnExportAnalyticsCsv')?.addEventListener('click', () => triggerAnalyticsExport('csv'));
  byId('btnExportAnalyticsJson')?.addEventListener('click', () => triggerAnalyticsExport('json'));
  byId('btnProfileModal')?.addEventListener('click', openProfileModal);
  byId('btnBannerChangePassword')?.addEventListener('click', openProfileModal);
  byId('btnDismissPasswordBanner')?.addEventListener('click', () => {
    state.dismissedPasswordBanner = true;
    byId('defaultPasswordBanner')?.classList.add('hidden');
  });

  const setViewMode = (mode) => {
    state.sessionsViewMode = mode === 'table' ? 'table' : 'cards';
    try {
      localStorage.setItem(STORAGE_KEY_SESSIONS_VIEW, state.sessionsViewMode);
    } catch {}
    renderSessions();
  };
  byId('btnSessionsViewCards')?.addEventListener('click', () => setViewMode('cards'));
  byId('btnSessionsViewTable')?.addEventListener('click', () => setViewMode('table'));

  byId('btnRefreshAll')?.addEventListener('click', () => {
    loadHealthMetrics();
    loadSessions();
    loadDbLogs();
  });
  byId('btnRetrySessions')?.addEventListener('click', () => loadSessions());
  byId('btnRefreshLogs')?.addEventListener('click', loadDbLogs);
  byId('btnClearLiveLogs')?.addEventListener('click', () => {
    state.liveLogs = [];
    renderLiveLogs();
  });

  const debouncedSessionSearch = debounce(() => {
    state.sessionsPagination.page = 1;
    renderSessions();
  }, 200);
  byId('sessionSearchInput')?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value.trim();
    debouncedSessionSearch();
  });

  const filterBtns = document.querySelectorAll('[data-status-filter]');
  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.statusFilter;
      state.sessionsPagination.page = 1;
      setChipActive(filterBtns, (b) => b.dataset.statusFilter === state.statusFilter);
      renderSessions();
    });
  });

  const tabLive = byId('tabLiveLogs');
  const tabDb = byId('tabDbLogs');
  const livePane = byId('liveLogsPane');
  const dbPane = byId('dbLogsPane');
  if (tabLive && tabDb) {
    tabLive.addEventListener('click', () => {
      setTabActive([tabLive, tabDb], (b) => b === tabLive);
      livePane?.classList.remove('hidden');
      dbPane?.classList.add('hidden');
      byId('liveLogLevelFilter')?.classList.remove('hidden');
    });
    tabDb.addEventListener('click', () => {
      setTabActive([tabLive, tabDb], (b) => b === tabDb);
      dbPane?.classList.remove('hidden');
      livePane?.classList.add('hidden');
      byId('liveLogLevelFilter')?.classList.add('hidden');
      loadDbLogs();
    });
  }

  byId('logSessionFilter')?.addEventListener('change', (e) => {
    state.logSessionFilter = e.target.value;
    renderLiveLogs();
    loadDbLogs();
  });

  byId('liveLogLevelFilter')?.addEventListener('change', (e) => {
    state.liveLogFilter.level = e.target.value || 'all';
    renderLiveLogs();
  });

  const debouncedLiveLogSearch = debounce(() => {
    state.liveLogFilter.q = byId('liveLogSearchInput')?.value || '';
    renderLiveLogs();
    renderDbLogs();
  }, 150);
  byId('liveLogSearchInput')?.addEventListener('input', debouncedLiveLogSearch);

  byId('sessionsGrid')?.addEventListener('click', (e) => {
    const toggleBtn = e.target.closest('button[data-card-menu-toggle]');
    if (toggleBtn) {
      e.stopPropagation();
      const sid = toggleBtn.dataset.cardMenuToggle;
      if (state.openCardMenuId === sid) {
        closeCardMenu({ restoreFocus: true });
      } else {
        openCardMenu(sid, { animate: true });
      }
      return;
    }
    const actionBtn = e.target.closest('button[data-action]');
    if (actionBtn) {
      handleCardAction(actionBtn.dataset.action, actionBtn.dataset.id, actionBtn.dataset.key);
    }
  });

  document.addEventListener('click', (e) => {
    if (!state.openCardMenuId) return;
    if (e.target.closest('#sessionCardMenuPortal') || e.target.closest('[data-card-menu-toggle]')) return;
    closeCardMenu({ restoreFocus: false });
  });

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && state.openCardMenuId) {
        e.preventDefault();
        e.stopPropagation();
        closeCardMenu({ restoreFocus: true });
      }
    },
    true
  );

  window.addEventListener('resize', () => {
    if (state.openCardMenuId) schedulePositionCardMenu();
  });

  window.addEventListener(
    'scroll',
    (e) => {
      if (!state.openCardMenuId) return;
      if (e.target === cardMenuPortalEl || (cardMenuPortalEl && cardMenuPortalEl.contains(e.target))) return;
      const toggleBtn = findOpenCardToggleBtn(state.openCardMenuId);
      if (
        e.target === document ||
        e.target === document.documentElement ||
        e.target === window ||
        (toggleBtn && e.target?.contains?.(toggleBtn))
      ) {
        schedulePositionCardMenu();
      }
    },
    true
  );

  byId('quickSendForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sessionId = byId('quickSessionSelect').value;
    const to = byId('quickTargetInput').value.trim();
    const messageInput = byId('quickMessageInput');
    const message = messageInput.value.trim();
    const feedback = byId('quickSendFeedback');
    const btn = byId('btnQuickSendSubmit');

    if (!sessionId || !to || !message) {
      const msg = 'Pilih akun pengirim, nomor tujuan, dan isi pesan.';
      feedback.textContent = msg;
      showToast(msg, 'warn');
      return;
    }
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/messages/send', {
        method: 'POST',
        body: JSON.stringify({ session_id: sessionId, to, message }),
      });
      feedback.textContent = `Masuk antrean (${res.data.queueMode}) ID ${res.data.jobId}.`;
      messageInput.value = '';
      showToast(`Pesan ke ${to} ditambahkan ke antrean ${sessionId}`, 'success');
    } catch (err) {
      feedback.textContent = `Gagal: ${err.message}`;
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('groupsListContainer')?.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('button[data-group-copy]');
    if (copyBtn) return copyToClipboard(copyBtn.dataset.groupCopy, 'ID Grup');
    const manageBtn = e.target.closest('button[data-group-manage]');
    if (manageBtn) {
      return openGroupDetailDrawer(manageBtn.dataset.groupSession, manageBtn.dataset.groupManage);
    }
    const useBtn = e.target.closest('button[data-group-use]');
    if (useBtn) {
      const targetSid = useBtn.dataset.groupSession || '';
      const singleSelect = byId('singleSessionSelect');
      if (targetSid && singleSelect) {
        const hasConnectedOpt = Array.from(singleSelect.options).some((o) => o.value === targetSid);
        if (!hasConnectedOpt) {
          showToast('Sesi grup ini sedang tidak terhubung untuk mengirim pesan.', 'warn');
          return;
        }
        singleSelect.value = targetSid;
        window.LiveSelect?.syncSelect(singleSelect);
      }
      closeModal('groupsModal');
      switchView('kirim', 'single');
      const singleInput = byId('singleTargetInput');
      if (singleInput) singleInput.value = useBtn.dataset.groupUse;
      callbacks.applySinglePickedTarget?.({
        kind: 'group',
        target: useBtn.dataset.groupUse,
        name: useBtn.dataset.groupName || useBtn.dataset.groupUse,
      });
      showToast('ID grup dipilih sebagai tujuan', 'success');
      return;
    }
    const delBtn = e.target.closest('button[data-group-del-modal]');
    if (delBtn) {
      const jid = delBtn.dataset.groupDelModal;
      const sid = delBtn.dataset.groupSession;
      openConfirmModal(
        'Hapus Grup Tersinkron',
        `Hapus grup "${jid}" dari daftar tersinkron akun "${sid}"? Anda dapat menyinkronkan ulang nanti kapan saja.`,
        async () => {
          try {
            await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(jid)}`, {
              method: 'DELETE',
            });
            showToast('Grup dihapus dari daftar tersinkron', 'success');
            await fetchGroupsModalPage(state.groupsModalState.pagination.page);
            if (byId('contactsSessionSelect')?.value === sid) {
              await callbacks.loadSyncedGroupsDirectory?.(state.groupsPagination.page);
            }
            await callbacks.refreshTargetPickersIfSessionMatches?.(sid);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  byId('btnShowCreateGroup')?.addEventListener('click', () => {
    byId('createGroupPanel')?.classList.toggle('hidden');
  });
  byId('btnCancelCreateGroup')?.addEventListener('click', () => {
    byId('createGroupPanel')?.classList.add('hidden');
  });
  byId('btnCloseGroupDetail')?.addEventListener('click', () => {
    byId('groupDetailDrawer')?.classList.add('hidden');
    byId('groupsListSection')?.classList.remove('hidden');
  });

  byId('createGroupPanel')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = state.activeGroupsModalSessionId;
    const title = byId('createGroupTitle')?.value.trim() || '';
    const participants = byId('createGroupParticipants')?.value.trim() || '';
    const description = byId('createGroupDesc')?.value.trim() || '';
    const adminsOnlySend = Boolean(byId('createGroupAdminsSendCheck')?.checked);
    const adminsOnlyEdit = Boolean(byId('createGroupAdminsEditCheck')?.checked);
    const adminsOnlyAdd = Boolean(byId('createGroupAdminsAddCheck')?.checked);
    const membershipApproval = Boolean(byId('createGroupApprovalCheck')?.checked);
    if (!sid || !title) {
      return showToast('Nama grup wajib diisi.', 'warn');
    }
    const btn = byId('btnCreateGroupSubmit');
    if (btn) btn.disabled = true;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups`, {
        method: 'POST',
        body: JSON.stringify({
          title,
          participants,
          description,
          adminsOnlySend,
          adminsOnlyEdit,
          adminsOnlyAdd,
          membershipApproval,
        }),
      });
      showToast(`Grup "${title}" berhasil dibuat`, 'success');
      if (byId('createGroupTitle')) byId('createGroupTitle').value = '';
      if (byId('createGroupParticipants')) byId('createGroupParticipants').value = '';
      if (byId('createGroupDesc')) byId('createGroupDesc').value = '';
      if (byId('createGroupAdminsSendCheck')) byId('createGroupAdminsSendCheck').checked = false;
      if (byId('createGroupAdminsEditCheck')) byId('createGroupAdminsEditCheck').checked = false;
      if (byId('createGroupAdminsAddCheck')) byId('createGroupAdminsAddCheck').checked = false;
      if (byId('createGroupApprovalCheck')) byId('createGroupApprovalCheck').checked = false;
      byId('createGroupPanel')?.classList.add('hidden');
      await fetchGroupsModalPage(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('groupDetailBody')?.addEventListener('click', async (e) => {
    const { sessionId: sid, groupId: gid } = activeGroupDetailTarget;
    if (!sid || !gid) return;
    const bodyEl = byId('groupDetailBody');

    const copyInv = e.target.closest('button[data-grp-copy-invite]');
    if (copyInv) {
      return copyToClipboard(copyInv.dataset.grpCopyInvite, 'Link Undangan Grup');
    }

    const saveBtn = e.target.closest('button[data-grp-save-info]');
    if (saveBtn) {
      const subject = bodyEl?.querySelector('input[data-grp-field="subject"]')?.value.trim();
      const description = bodyEl?.querySelector('input[data-grp-field="description"]')?.value || '';
      const adminsOnlySend = Boolean(bodyEl?.querySelector('input[data-grp-field="adminsOnlySend"]')?.checked);
      const adminsOnlyEdit = Boolean(bodyEl?.querySelector('input[data-grp-field="adminsOnlyEdit"]')?.checked);
      const adminsOnlyAdd = Boolean(bodyEl?.querySelector('input[data-grp-field="adminsOnlyAdd"]')?.checked);
      saveBtn.disabled = true;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ subject, description, adminsOnlySend, adminsOnlyEdit, adminsOnlyAdd }),
        });
        showToast('Pengaturan grup diperbarui', 'success');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        saveBtn.disabled = false;
      }
      return;
    }

    const uploadPicBtn = e.target.closest('button[data-grp-upload-pic]');
    if (uploadPicBtn) {
      const picInput = bodyEl?.querySelector('input[data-grp-field="pictureFile"]');
      const picFile = picInput?.files?.[0];
      if (!picFile) {
        return showToast('Pilih file foto grup terlebih dahulu.', 'warn');
      }
      uploadPicBtn.disabled = true;
      try {
        const f = await readFileAsBase64(picFile);
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ pictureBase64: f.base64, pictureMime: f.mimetype }),
        });
        showToast('Foto grup berhasil diperbarui', 'success');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        uploadPicBtn.disabled = false;
      }
      return;
    }

    const delPicBtn = e.target.closest('button[data-grp-delete-pic]');
    if (delPicBtn) {
      delPicBtn.disabled = true;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}`, {
          method: 'PATCH',
          body: JSON.stringify({ deletePicture: true }),
        });
        showToast('Foto grup dihapus', 'info');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        delPicBtn.disabled = false;
      }
      return;
    }

    const loadReqBtn = e.target.closest('button[data-grp-load-requests]');
    if (loadReqBtn) {
      return loadGroupJoinRequests(sid, gid);
    }

    const reqActionBtn = e.target.closest('button[data-grp-req-action]');
    if (reqActionBtn) {
      const action = reqActionBtn.dataset.grpReqAction;
      const isAll = reqActionBtn.dataset.grpReqAll === 'true';
      const requesterIds = !isAll && reqActionBtn.dataset.grpReqId ? [reqActionBtn.dataset.grpReqId] : [];
      reqActionBtn.disabled = true;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}/requests/resolve`, {
          method: 'POST',
          body: JSON.stringify({ action, requesterIds }),
        });
        showToast(`Permintaan gabung ${action === 'reject' ? 'ditolak' : 'disetujui'}`, 'success');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        reqActionBtn.disabled = false;
      }
      return;
    }

    const revokeBtn = e.target.closest('button[data-grp-revoke-invite]');
    if (revokeBtn) {
      revokeBtn.disabled = true;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}/invite/revoke`, {
          method: 'POST',
        });
        showToast('Link undangan grup di-reset', 'info');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        revokeBtn.disabled = false;
      }
      return;
    }

    const addBtn = e.target.closest('button[data-grp-add-members]');
    if (addBtn) {
      const rawAdd = bodyEl?.querySelector('input[data-grp-field="addParticipants"]')?.value.trim() || '';
      if (!rawAdd) return showToast('Masukkan minimal 1 nomor anggota.', 'warn');
      addBtn.disabled = true;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}/participants`, {
          method: 'POST',
          body: JSON.stringify({ action: 'add', participants: rawAdd }),
        });
        showToast('Permintaan tambah anggota diproses', 'success');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        addBtn.disabled = false;
      }
      return;
    }

    const partBtn = e.target.closest('button[data-grp-part-action]');
    if (partBtn) {
      const action = partBtn.dataset.grpPartAction;
      const pid = partBtn.dataset.grpPid;
      partBtn.disabled = true;
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}/participants`, {
          method: 'POST',
          body: JSON.stringify({ action, participants: [pid] }),
        });
        showToast(`Aksi "${action}" anggota berhasil`, 'success');
        await openGroupDetailDrawer(sid, gid);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        partBtn.disabled = false;
      }
      return;
    }

    const leaveBtn = e.target.closest('button[data-grp-leave]');
    if (leaveBtn) {
      openConfirmModal(
        'Keluar dari Grup WhatsApp',
        `Anda yakin ingin keluar dari grup "${gid}" pada sesi "${sid}"?`,
        async () => {
          try {
            await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(gid)}/leave`, {
              method: 'POST',
            });
            showToast('Berhasil keluar dari grup', 'info');
            byId('groupDetailDrawer')?.classList.add('hidden');
            byId('groupsListSection')?.classList.remove('hidden');
            await fetchGroupsModalPage(1);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  byId('tabWaStatusStory')?.addEventListener('click', () => switchWaStatusProfileTab('status'));
  byId('tabWaProfileEdit')?.addEventListener('click', () => switchWaStatusProfileTab('profile'));
  byId('btnRefreshWaStatusList')?.addEventListener('click', () => {
    if (activeWaStatusSessionId) loadWaStatusList(activeWaStatusSessionId);
  });

  byId('waStatusPostForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeWaStatusSessionId) return;
    const text = byId('waStatusTextInput')?.value.trim() || '';
    const mediaUrl = byId('waStatusMediaUrl')?.value.trim() || '';
    const fileInput = byId('waStatusMediaFile');
    const bg = byId('waStatusBgColor')?.value || '';
    const btn = byId('btnPostWaStatus');
    if (btn) btn.disabled = true;
    try {
      const payload = { text, caption: text, backgroundColor: bg };
      if (fileInput?.files?.[0]) {
        const f = await readFileAsBase64(fileInput.files[0]);
        payload.mediaBase64 = f.base64;
        payload.mimetype = f.mimetype;
        payload.filename = f.filename;
      } else if (mediaUrl) {
        payload.mediaUrl = mediaUrl;
      }
      await apiFetch(`/api/sessions/${encodeURIComponent(activeWaStatusSessionId)}/status`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showToast('Status WhatsApp berhasil diterbitkan', 'success');
      if (byId('waStatusTextInput')) byId('waStatusTextInput').value = '';
      if (byId('waStatusMediaUrl')) byId('waStatusMediaUrl').value = '';
      if (fileInput) fileInput.value = '';
      await loadWaStatusList(activeWaStatusSessionId);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('waStatusListContainer')?.addEventListener('click', async (e) => {
    const revBtn = e.target.closest('button[data-revoke-wa-status]');
    if (!revBtn || !activeWaStatusSessionId) return;
    const msgId = revBtn.dataset.revokeWaStatus;
    revBtn.disabled = true;
    try {
      await apiFetch(
        `/api/sessions/${encodeURIComponent(activeWaStatusSessionId)}/status/${encodeURIComponent(msgId)}`,
        { method: 'DELETE' }
      );
      showToast('Status WhatsApp dihapus', 'info');
      await loadWaStatusList(activeWaStatusSessionId);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      revBtn.disabled = false;
    }
  });

  byId('waProfileForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeWaStatusSessionId) return;
    const btn = byId('btnSaveWaProfile');
    if (btn) btn.disabled = true;
    try {
      const displayName = byId('waProfileDisplayName')?.value.trim() || '';
      const aboutStatus = byId('waProfileAboutStatus')?.value.trim();
      const picFile = byId('waProfilePictureFile')?.files?.[0];
      const payload = {};
      if (displayName) payload.displayName = displayName;
      if (aboutStatus !== undefined && aboutStatus !== '') payload.aboutStatus = aboutStatus;
      if (picFile) {
        const f = await readFileAsBase64(picFile);
        payload.pictureBase64 = f.base64;
        payload.pictureMime = f.mimetype;
      }
      await apiFetch(`/api/sessions/${encodeURIComponent(activeWaStatusSessionId)}/wa-profile`, {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      showToast('Profil akun WhatsApp diperbarui', 'success');
      if (byId('waProfilePictureFile')) byId('waProfilePictureFile').value = '';
      await loadSessions({ silent: true });
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnDeleteWaProfilePic')?.addEventListener('click', async () => {
    if (!activeWaStatusSessionId) return;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(activeWaStatusSessionId)}/wa-profile`, {
        method: 'PATCH',
        body: JSON.stringify({ deletePicture: true }),
      });
      showToast('Foto profil WhatsApp dihapus', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnModalSyncGroups')?.addEventListener('click', async () => {
    const sid = state.activeGroupsModalSessionId;
    if (!sid) return;
    const btn = byId('btnModalSyncGroups');
    btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/sync`, { method: 'POST' });
      showToast(`${res.data.syncedCount} grup WA disinkronkan`, 'success');
      await fetchGroupsModalPage(1);
      if (byId('contactsSessionSelect')?.value === sid) {
        await callbacks.loadSyncedGroupsDirectory?.(1);
      }
      await callbacks.refreshTargetPickersIfSessionMatches?.(sid);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('btnRotateSessionApiKey')?.addEventListener('click', () => {
    const sid = byId('inputSessionId').value.trim();
    if (!sid) return;
    openConfirmModal(
      'Putar API Key Sesi',
      `API Key lama untuk "${sid}" tidak dapat dipakai lagi setelah diputar.`,
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sid)}`, {
            method: 'PATCH',
            body: JSON.stringify({ regenerateApiKey: true }),
          });
          showToast(`API Key ${sid} diperbarui`, 'success');
          await loadSessions({ silent: true });
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('inputWebhookSecret')?.addEventListener('input', (e) => {
    if (String(e.target.value || '').trim() && byId('checkClearWebhookSecret')) {
      byId('checkClearWebhookSecret').checked = false;
    }
  });

  byId('inputDriverType')?.addEventListener('change', (e) => {
    syncSessionDriverFields(e.target.value || 'wwebjs');
  });
  byId('inputSessionId')?.addEventListener('input', updateCloudCallbackUrlPreview);
  byId('btnCopyCloudCallback')?.addEventListener('click', () => {
    copyToClipboard(byId('inputCloudCallbackUrl')?.value || '', 'URL Callback Webhook Meta');
  });

  byId('btnVerifyCloudSession')?.addEventListener('click', async () => {
    const sid = byId('inputSessionId')?.value.trim() || '';
    const box = byId('cloudVerifyResultBox');
    const btn = byId('btnVerifyCloudSession');
    if (!sid || !box) return;
    btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/cloud/verify`, { method: 'POST' });
      const d = res.data || {};
      box.classList.remove('hidden');
      box.innerHTML = `
        <p class="font-bold text-[var(--emerald-text)]">Kredensial Cloud API Valid</p>
        <p>Nomor: <span class="font-mono">${escapeHtml(d.display_phone_number || d.id || '-')}</span> | Nama Terverifikasi: ${escapeHtml(d.verified_name || '-')}</p>
        ${d.quality_rating ? `<p>Kualitas Meta: <span class="font-mono">${escapeHtml(d.quality_rating)}</span></p>` : ''}
      `;
      showToast('Kredensial Cloud API terverifikasi aktif', 'success');
    } catch (err) {
      box.classList.remove('hidden');
      box.innerHTML = `<p class="font-semibold text-[var(--danger-text)]">Verifikasi gagal: ${escapeHtml(err.message)}</p>`;
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('btnListCloudTemplates')?.addEventListener('click', async () => {
    const sid = byId('inputSessionId')?.value.trim() || '';
    const listEl = byId('cloudTemplatesList');
    const subEl = byId('cloudTemplatesSubtitle');
    if (!sid || !listEl) return;
    if (subEl) subEl.textContent = `Template WABA HSM untuk sesi ${sid}`;
    listEl.innerHTML = '<p class="app-text-muted py-4 text-center">Mengambil daftar template dari Meta Graph API...</p>';
    openModal('cloudTemplatesModal');
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/cloud/templates?limit=50`);
      const items = Array.isArray(res.data) ? res.data : [];
      if (items.length === 0) {
        listEl.innerHTML = '<p class="app-text-muted py-4 text-center rounded-xl border border-dashed border-[var(--border-subtle)]">Tidak ada template HSM ditemukan pada WABA ID ini.</p>';
        return;
      }
      listEl.innerHTML = items
        .map((t) => {
          const stCls = t.status === 'APPROVED' ? 'app-badge-emerald' : t.status === 'REJECTED' ? 'app-badge-danger' : 'app-badge-amber';
          const bodyComp = (t.components || []).find((c) => c.type === 'BODY');
          return `
            <div class="app-subcard p-3 space-y-1">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <span class="font-mono font-bold app-text-primary">${escapeHtml(t.name)}</span>
                <div class="flex gap-1.5">
                  <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(t.language || 'id')}</span>
                  <span class="app-badge ${stCls} text-[11px]">${escapeHtml(t.status || '-')}</span>
                </div>
              </div>
              <p class="text-[11px] app-text-muted">Kategori: ${escapeHtml(t.category || '-')}</p>
              ${bodyComp?.text ? `<p class="app-text-secondary whitespace-pre-wrap break-words">${escapeHtml(bodyComp.text)}</p>` : ''}
            </div>`;
        })
        .join('');
    } catch (err) {
      listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">${escapeHtml(err.message)}</p>`;
    }
  });

  byId('sessionForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = byId('sessionFormError');
    const submitBtn = byId('btnSessionFormSubmit');
    errEl.classList.add('hidden');
    const mode = byId('sessionFormMode').value;
    const session_id = byId('inputSessionId').value.trim();
    const account_name = byId('inputAccountName').value.trim();
    const category = byId('inputCategory').value.trim() || 'general';
    const daily_limit = Math.max(0, Number(byId('inputDailyLimit').value || 0));
    const hourly_limit = Math.max(0, Number(byId('inputHourlyLimit')?.value || 0));
    const driver_type = byId('inputDriverType')?.value || 'wwebjs';
    const idle_hibernate_minutes = Math.max(0, Number(byId('inputIdleHibernateMinutes')?.value || 0));
    const proxyUrl = byId('inputProxyUrl')?.value.trim() || '';
    const cloudPhoneNumberId = byId('inputCloudPhoneId')?.value.trim() || '';
    const cloudWabaId = byId('inputCloudWabaId')?.value.trim() || '';
    const cloudVerifyToken = byId('inputCloudVerifyToken')?.value.trim() || '';
    const cloudGraphVersion = byId('inputCloudGraphVersion')?.value.trim() || 'v21.0';
    const cloudAccessToken = byId('inputCloudAccessToken')?.value.trim() || '';
    const cloudAppSecret = byId('inputCloudAppSecret')?.value.trim() || '';
    const driver_config = {};
    if (driver_type === 'cloud_api') {
      if (cloudPhoneNumberId) driver_config.cloudPhoneNumberId = cloudPhoneNumberId;
      if (cloudWabaId) driver_config.cloudWabaId = cloudWabaId;
      if (cloudVerifyToken) driver_config.cloudVerifyToken = cloudVerifyToken;
      if (cloudGraphVersion) driver_config.cloudGraphVersion = cloudGraphVersion;
      if (cloudAccessToken) driver_config.cloudAccessToken = cloudAccessToken;
      if (cloudAppSecret) driver_config.cloudAppSecret = cloudAppSecret;
    } else if (proxyUrl) {
      driver_config.proxyUrl = proxyUrl;
    } else if (mode === 'edit' && proxyUrl === '') {
      driver_config.proxyUrl = '';
    }
    const webhook_url = byId('inputWebhookUrl').value.trim();
    const webhook_secret_raw = byId('inputWebhookSecret')?.value.trim() || '';
    const clear_webhook_secret = Boolean(byId('checkClearWebhookSecret')?.checked);
    const checkedEvents = Array.from(document.querySelectorAll('input[name="sessionWebhookEvent"]:checked')).map(
      (cb) => cb.value
    );
    const totalEventCheckboxes = document.querySelectorAll('input[name="sessionWebhookEvent"]').length;
    const webhook_events = checkedEvents.length === totalEventCheckboxes ? [] : checkedEvents;
    const rawMinDelay = String(byId('inputQueueMinDelayMs')?.value ?? '').trim();
    const rawMaxDelay = String(byId('inputQueueMaxDelayMs')?.value ?? '').trim();
    const minDelayNum = rawMinDelay === '' ? 0 : Number(rawMinDelay);
    const maxDelayNum = rawMaxDelay === '' ? 0 : Number(rawMaxDelay);
    const queue_min_delay_ms = Number.isFinite(minDelayNum) && minDelayNum > 0 ? Math.floor(minDelayNum) : null;
    const queue_max_delay_ms = Number.isFinite(maxDelayNum) && maxDelayNum > 0 ? Math.floor(maxDelayNum) : null;
    const quietRaw = byId('inputQuietHoursOverride')?.value || '';
    const quiet_hours_respect_override = quietRaw === '' ? null : quietRaw === 'true';
    const auto_reject_calls = Boolean(byId('inputAutoRejectCalls')?.checked);
    const call_reject_message = byId('inputCallRejectMessage')?.value?.trim() || null;
    const warmup_enabled = Boolean(byId('inputWarmupEnabled')?.checked);
    const rawWarmupInit = String(byId('inputWarmupInitial')?.value ?? '').trim();
    const rawWarmupInc = String(byId('inputWarmupIncrement')?.value ?? '').trim();
    const rawWarmupMax = String(byId('inputWarmupMax')?.value ?? '').trim();
    const warmup_initial_limit = rawWarmupInit === '' ? 20 : Math.max(1, Number(rawWarmupInit));
    const warmup_daily_increment = rawWarmupInc === '' ? 20 : Math.max(0, Number(rawWarmupInc));
    const warmup_max_limit = rawWarmupMax === '' ? 500 : Math.max(0, Number(rawWarmupMax));
    const warmup_start_date = byId('inputWarmupStartDate')?.value || null;

    if (!account_name || (mode === 'create' && !/^[a-zA-Z0-9_-]{2,64}$/.test(session_id))) {
      const msg = 'Pastikan Session ID (2-64 huruf/angka/-/_) dan Nama Akun terisi valid.';
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
      showToast(msg, 'warn');
      return;
    }

    submitBtn.disabled = true;
    try {
      const configPayload = {
        account_name,
        category,
        daily_limit,
        hourly_limit,
        driver_type,
        idle_hibernate_minutes,
        driver_config,
        webhook_url,
        webhook_events,
        queue_min_delay_ms,
        queue_max_delay_ms,
        quiet_hours_respect_override,
        auto_reject_calls,
        call_reject_message,
        warmup_enabled,
        warmup_initial_limit,
        warmup_daily_increment,
        warmup_max_limit,
        warmup_start_date,
      };
      if (webhook_secret_raw) {
        configPayload.webhook_secret = webhook_secret_raw;
      } else if (mode === 'edit' && clear_webhook_secret) {
        configPayload.clear_webhook_secret = true;
      }

      if (mode === 'create') {
        const autoStart = byId('inputSessionAutoStart') ? Boolean(byId('inputSessionAutoStart').checked) : true;
        const customApiKey = byId('inputCustomSessionApiKey')?.value.trim() || '';
        await apiFetch('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({
            session_id,
            ...configPayload,
            autoStart,
            ...(customApiKey ? { api_key: customApiKey } : {}),
          }),
        });
        closeModal('sessionModal');
        await loadSessions({ silent: true });
        if (driver_type === 'cloud_api') {
          showToast(`Akun Cloud API ${session_id} dibuat${autoStart ? ' & aktif' : ''} (tanpa QR)`, 'success');
        } else if (!autoStart) {
          showToast(`Akun ${session_id} dibuat (belum dijalankan). Klik Aktifkan kapan saja.`, 'success');
        } else {
          showToast(`Akun ${session_id} dibuat, menyiapkan QR Code`, 'success');
          await openQrModal(session_id);
        }
      } else {
        await apiFetch(`/api/sessions/${encodeURIComponent(session_id)}`, {
          method: 'PATCH',
          body: JSON.stringify(configPayload),
        });
        closeModal('sessionModal');
        showToast(`Konfigurasi ${session_id} diperbarui`, 'success');
        await loadSessions({ silent: true });
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      showToast(err.message, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  byId('btnRegenerateQr')?.addEventListener('click', async () => {
    const sid = state.activeQrSessionId;
    if (!sid) return;
    stopQrModalPolling();
    lastQrModalCache = { sessionId: null, qrDataUrl: null, qrMeta: null };
    switchQrTabMode('scan');
    updateQrModalView(sid, 'connecting', null);
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/start`, {
        method: 'POST',
        timeoutMs: 35000,
      });
      if (state.activeQrSessionId === sid && !byId('qrModal')?.classList.contains('hidden')) {
        startQrModalPolling(sid);
      }
    } catch (err) {
      updateQrModalView(sid, 'error', null, 0, err.message);
    }
  });

  byId('tabQrModeScan')?.addEventListener('click', () => switchQrTabMode('scan'));
  byId('tabQrModePairing')?.addEventListener('click', () => switchQrTabMode('pairing'));

  byId('qrPairingPanel')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activeQrSessionId) return;
    const phoneInput = byId('qrPairingPhoneInput');
    const errEl = byId('qrPairingError');
    const btn = byId('btnRequestPairingCode');
    errEl?.classList.add('hidden');
    const phoneNumber = String(phoneInput?.value || '').replace(/[^\d]/g, '');
    if (phoneNumber.length < 8) {
      if (errEl) {
        errEl.textContent = 'Masukkan nomor telepon format internasional (minimal 8 digit, contoh 62812...).';
        errEl.classList.remove('hidden');
      }
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(state.activeQrSessionId)}/pairing-code`, {
        method: 'POST',
        body: JSON.stringify({ phone_number: phoneNumber }),
      });
      onPairingCodeReceived(res.data || {});
      showToast('Kode pairing WhatsApp siap dimasukkan di ponsel Anda', 'success');
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnCopyPairingCode')?.addEventListener('click', () => {
    const code = byId('qrPairingCodeText')?.textContent?.trim();
    if (code) copyToClipboard(code, 'Kode Pairing');
  });

  byId('tabProfileGeneral')?.addEventListener('click', () => switchProfileTab('general'));
  byId('tabProfileSessions')?.addEventListener('click', () => switchProfileTab('sessions'));
  byId('tabProfileApiKeys')?.addEventListener('click', () => switchProfileTab('apikeys'));

  byId('btnLogoutAllSessions')?.addEventListener('click', () => {
    openConfirmModal(
      'Cabut Semua Sesi Login',
      'Seluruh perangkat termasuk sesi ini akan keluar dan harus login ulang.',
      async () => {
        try {
          await apiFetch('/api/auth/logout-all', { method: 'POST' });
          closeModal('profileModal');
          callbacks.onAuthExpired?.('Seluruh sesi login Anda telah dicabut.');
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('profileSessionsList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-revoke-auth-jti]');
    if (!btn) return;
    const jti = btn.dataset.revokeAuthJti;
    const isCurrent = btn.dataset.revokeCurrent === '1';
    openConfirmModal('Cabut Token Login', 'Putuskan perangkat login ini dari konsol?', async () => {
      try {
        await apiFetch(`/api/auth/sessions/${encodeURIComponent(jti)}`, { method: 'DELETE' });
        if (isCurrent) {
          closeModal('profileModal');
          callbacks.onAuthExpired?.('Sesi login perangkat ini telah dicabut.');
          return;
        }
        showToast('Sesi login dicabut', 'success');
        await loadProfileAuthSessions();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  byId('createScopedApiKeyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const label = byId('scopedKeyLabelInput')?.value.trim();
    const session_id = byId('scopedKeySessionSelect')?.value || '';
    const expRaw = byId('scopedKeyExpiresInput')?.value.trim();
    const ipsRaw = byId('scopedKeyAllowedIpsInput')?.value.trim();
    const scopes = Array.from(document.querySelectorAll('input[name="scopedKeyScope"]:checked')).map((el) => el.value);
    if (!label) {
      showToast('Isi label API Key terlebih dahulu.', 'warn');
      return;
    }
    if (!isAdminRole() && !session_id) {
      showToast('Operator non-admin harus memilih sesi milik sendiri.', 'warn');
      return;
    }
    const payload = {
      name: label,
      scopes,
      ...(session_id ? { session_id } : {}),
      ...(expRaw && Number(expRaw) > 0 ? { expires_in_days: Number(expRaw) } : {}),
      ...(ipsRaw ? { allowed_ips: ipsRaw } : {}),
    };
    const btn = byId('btnCreateScopedApiKey');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch('/api/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const secret = res.data?.key || res.data?.apiKey || res.data?.secret;
      if (secret) {
        byId('newScopedApiKeyValue').textContent = secret;
        byId('newScopedApiKeyBanner')?.classList.remove('hidden');
      }
      e.target.reset();
      window.LiveSelect?.syncSelect(byId('scopedKeySessionSelect'));
      document.querySelectorAll('input[name="scopedKeyScope"]').forEach((el) => {
        el.checked = ['messages:send', 'messages:read', 'sessions:read'].includes(el.value);
      });
      showToast('API Key terbatas berhasil dibuat', 'success');
      await loadProfileApiKeys();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnCopyNewScopedKey')?.addEventListener('click', () => {
    const val = byId('newScopedApiKeyValue')?.textContent?.trim();
    if (val) copyToClipboard(val, 'API Key Terbatas');
  });

  byId('profileApiKeysList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-revoke-api-key]');
    if (!btn) return;
    const keyId = btn.dataset.revokeApiKey;
    openConfirmModal('Cabut API Key', 'Kunci ini langsung tidak dapat digunakan setelah dicabut.', async () => {
      try {
        await apiFetch(`/api/auth/api-keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' });
        showToast('API Key dicabut', 'success');
        await loadProfileApiKeys();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  byId('sessionAccessAddForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activeAccessSessionId) return;
    const user_id = Number(byId('sessionAccessUserSelect').value);
    const permission = byId('sessionAccessPermSelect').value;
    if (!user_id) return;
    try {
      const res = await apiFetch(
        `/api/sessions/${encodeURIComponent(state.activeAccessSessionId)}/access`,
        { method: 'PUT', body: JSON.stringify({ user_id, permission }) }
      );
      renderSessionAccessList(res.data || []);
      await loadSessions({ silent: true });
      showToast('Akses pengguna ditambahkan', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('sessionAccessList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-revoke-user]');
    if (!btn || !state.activeAccessSessionId) return;
    const sessionId = state.activeAccessSessionId;
    const userId = btn.dataset.revokeUser;
    openConfirmModal(
      'Cabut Akses Pengguna',
      `Cabut izin akses pengguna ini dari sesi "${sessionId}"?`,
      async () => {
        try {
          const res = await apiFetch(
            `/api/sessions/${encodeURIComponent(sessionId)}/access/${userId}`,
            { method: 'DELETE' }
          );
          renderSessionAccessList(res.data || []);
          await loadSessions({ silent: true });
          showToast('Akses pengguna dicabut', 'info');
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('profileEditNameForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inputEl = byId('inputProfileFullName');
    const feedbackEl = byId('profileEditNameFeedback');
    const saveBtn = byId('btnSaveProfileName');
    const full_name = String(inputEl?.value || '').trim();
    if (full_name.length < 2 || full_name.length > 100) {
      if (feedbackEl) {
        feedbackEl.textContent = 'Nama lengkap harus 2-100 karakter.';
        feedbackEl.className = 'text-xs font-medium text-[var(--danger-text)]';
      }
      showToast('Nama lengkap harus 2-100 karakter.', 'warn');
      return;
    }
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await apiFetch('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({ full_name }),
      });
      if (state.currentUser) {
        state.currentUser = { ...state.currentUser, ...(res.data || {}), full_name };
      }
      renderProfileInfoSummary(state.currentUser);
      updateAuthChrome();
      if (feedbackEl) {
        feedbackEl.textContent = 'Nama tampilan berhasil diperbarui.';
        feedbackEl.className = 'text-xs font-medium text-[var(--brand-surface-text)]';
      }
      showToast('Nama tampilan diperbarui', 'success');
    } catch (err) {
      if (feedbackEl) {
        feedbackEl.textContent = err.message;
        feedbackEl.className = 'text-xs font-medium text-[var(--danger-text)]';
      }
      showToast(err.message, 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  byId('changePasswordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = byId('changePasswordError');
    errEl.classList.add('hidden');
    try {
      await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: byId('inputCurrentPassword').value,
          newPassword: byId('inputNewPassword').value,
        }),
      });
      state.usingDefaultPassword = false;
      state.dismissedPasswordBanner = false;
      updateAuthChrome();
      closeModal('profileModal');
      showToast('Password Anda berhasil diubah', 'success');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      showToast(err.message, 'error');
    }
  });

  byId('btnStartSetup2fa')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/auth/2fa/setup', { method: 'POST' });
      const d = res.data || {};
      pending2faSetupToken = d.setupToken || '';
      if (byId('profile2faQrImg') && d.qrDataUrl) byId('profile2faQrImg').src = d.qrDataUrl;
      if (byId('profile2faSecretText')) byId('profile2faSecretText').textContent = d.secret || '';
      if (byId('profile2faVerifyCode')) byId('profile2faVerifyCode').value = '';
      byId('profile2faRecoveryBox')?.classList.add('hidden');
      byId('profile2faSetupPane')?.classList.remove('hidden');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnConfirmEnable2fa')?.addEventListener('click', async () => {
    const code = byId('profile2faVerifyCode')?.value.trim() || '';
    if (!pending2faSetupToken || !code) return showToast('Masukkan kode 6 digit dari aplikasi Authenticator', 'warn');
    try {
      const res = await apiFetch('/api/auth/2fa/enable', {
        method: 'POST',
        body: JSON.stringify({ setupToken: pending2faSetupToken, code }),
      });
      pending2faSetupToken = '';
      if (res.data?.user && state.currentUser) {
        state.currentUser = { ...state.currentUser, ...res.data.user };
      } else if (state.currentUser) {
        state.currentUser.totp_enabled = true;
      }
      syncProfile2faUi(state.currentUser);
      const recCodes = Array.isArray(res.data?.recoveryCodes) ? res.data.recoveryCodes : [];
      if (recCodes.length > 0 && byId('profile2faRecoveryCodes')) {
        byId('profile2faRecoveryCodes').textContent = recCodes.join('  |  ');
        byId('profile2faRecoveryBox')?.classList.remove('hidden');
      }
      showToast('2FA berhasil diaktifkan', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnDisable2fa')?.addEventListener('click', async () => {
    const password = byId('profile2faDisablePassword')?.value || '';
    const code = byId('profile2faDisableCode')?.value.trim() || '';
    if (!password || !code) return showToast('Isi password dan kode Authenticator untuk mematikan 2FA', 'warn');
    try {
      const res = await apiFetch('/api/auth/2fa/disable', {
        method: 'POST',
        body: JSON.stringify({ password, code }),
      });
      if (byId('profile2faDisablePassword')) byId('profile2faDisablePassword').value = '';
      if (byId('profile2faDisableCode')) byId('profile2faDisableCode').value = '';
      if (res.data?.user && state.currentUser) {
        state.currentUser = { ...state.currentUser, ...res.data.user };
      } else if (state.currentUser) {
        state.currentUser.totp_enabled = false;
      }
      syncProfile2faUi(state.currentUser);
      showToast('2FA telah dinonaktifkan', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

export function handleSessionCreated(sessionData) {
  if (!sessionData || !sessionData.session_id) {
    loadSessions({ silent: true });
    return;
  }
  const idx = state.sessions.findIndex((s) => s.session_id === sessionData.session_id);
  if (idx >= 0) {
    state.sessions[idx] = { ...state.sessions[idx], ...sessionData };
  } else {
    state.sessions = [sessionData, ...state.sessions];
  }
  state.dirty.sessions = false;
  state.loadedFlags.sessions = true;
  updateAuthChrome();
  renderSessions();
  renderSessionSelects();
  renderOverviewMetrics();
  if (state.activeView === 'riwayat') callbacks.renderQueueControls?.();
  if (state.activeView === 'integrasi') callbacks.renderIntegrationPanel?.();
}

export function handleSessionStateChanged(payload) {
  const sid = payload?.session_id;
  if (!sid) return;
  const idx = state.sessions.findIndex((s) => s.session_id === sid);
  if (idx >= 0 && payload.waState !== undefined) {
    state.sessions[idx] = { ...state.sessions[idx], wa_state: payload.waState };
  }
}

export function handleSystemMetricsUpdated(payload) {
  if (!payload || typeof payload !== 'object') return;
  state.lastMetricsEventAt = Date.now();
  state.dirty.health = false;
  state.loadedFlags.health = true;
  applySystemMetricsPayload(payload);

  const now = Date.now();
  if (state.activeView === 'dasbor' && state.currentRoute === '/dashboard') {
    if (now - lastAnalyticsRealtimeSyncAt > 10000) {
      lastAnalyticsRealtimeSyncAt = now;
      loadDashboardAnalytics();
    }
  } else {
    state.dirty.analytics = true;
  }

  if (state.activeView === 'sistem' && state.activeSistemSubtab === 'metrics') {
    if (now - lastAdminMetricsRealtimeSyncAt > 5000) {
      lastAdminMetricsRealtimeSyncAt = now;
      callbacks.onSystemMetricsRealtime?.(payload);
    }
  }
}

export function handleApiKeysChanged(payload) {
  state.dirty.apiKeys = true;
  const profileOpen = !byId('profileModal')?.classList.contains('hidden');
  if (profileOpen && byId('profileApiKeysList')) {
    loadProfileApiKeys();
  }
  if (payload?.scope === 'session' || payload?.action === 'session_rotated') {
    loadSessions({ silent: true });
  }
}
