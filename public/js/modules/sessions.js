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
import { apiFetch, copyToClipboard } from './api.js';
import { canCreateSession, isAdminRole, switchView, updateAuthChrome } from './router.js';

const { debounce, escapeHtml, formatTime, formatUptime } = window.GwUtils;

const groupsModalTracker = createRequestTracker();

let callbacks = {};
let cardMenuPortalEl = null;
let cardMenuPositionRafId = null;

export function registerSessionCallbacks(cbMap) {
  callbacks = { ...cbMap };
}

export async function loadHealthMetrics() {
  try {
    const health = await apiFetch('/api/health');
    state.queueMode = health.queueMode || 'memory';
    const modeEl = byId('metricQueueMode');
    const rssEl = byId('metricMemoryRss');
    const upEl = byId('metricUptime');
    if (modeEl) modeEl.textContent = health.queueMode === 'bullmq' ? 'BullMQ (Redis Aktif)' : 'In-Memory Fallback';
    if (rssEl) rssEl.textContent = `${health.memoryUsageMB?.rss ?? 0} MB`;
    if (upEl) upEl.textContent = formatUptime(health.uptimeSeconds);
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
    metricsGrid.classList.toggle('lg:grid-cols-4', admin);
    metricsGrid.classList.toggle('lg:grid-cols-3', !admin);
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

export function populateSessionDropdown(selectEl, list, emptyLabel) {
  if (!selectEl) return;
  const prev = selectEl.value;
  if (list.length === 0) {
    selectEl.innerHTML = `<option value="">${escapeHtml(emptyLabel)}</option>`;
    return;
  }
  selectEl.innerHTML = list
    .map(
      (s) =>
        `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.phone_number || s.session_id)})</option>`
    )
    .join('');
  if (list.some((s) => s.session_id === prev)) selectEl.value = prev;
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
  populateSessionDropdown(byId('quickSessionSelect'), connected, 'Belum ada akun terhubung');
  populateSessionDropdown(byId('singleSessionSelect'), connected, 'Belum ada akun terhubung');
  populateSessionDropdown(byId('bulkSessionSelect'), connected, 'Belum ada akun terhubung');
  populateSessionDropdown(byId('campSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('schedSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('checkWaSessionSelect'), connected, 'Belum ada akun terhubung');
  populateSessionDropdown(byId('contactsSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('arSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('integrationSessionSelect'), state.sessions, 'Belum ada sesi');
  populateSessionDropdown(byId('inboxSessionSelect'), state.sessions, 'Belum ada sesi');
  updateInboxSessionSelectUnread();

  const logFilterEl = byId('logSessionFilter');
  const histSessionEl = byId('histSessionSelect');
  const arFilterEl = byId('arSessionFilter');
  const schedFilterEl = byId('schedSessionFilter');
  const prevLog = logFilterEl?.value || '';
  const prevHist = histSessionEl?.value || '';
  const prevArFilter = arFilterEl?.value || '';
  const prevSchedFilter = schedFilterEl?.value || '';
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
  if (arFilterEl) {
    arFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevArFilter)) arFilterEl.value = prevArFilter;
  }
  if (schedFilterEl) {
    schedFilterEl.innerHTML = allOptions;
    if (state.sessions.some((s) => s.session_id === prevSchedFilter)) schedFilterEl.value = prevSchedFilter;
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
      'hidden fixed z-[35] w-48 app-surface-elevated rounded-xl border border-[var(--border-control)] p-1.5 space-y-1 text-xs';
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
      <span>Restart Sesi</span>
    </button>
    ${
      isConnected
        ? `<button type="button" role="menuitem" data-action="device-info" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="smartphone" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Info Perangkat</span>
           </button>`
        : ''
    }
    ${
      isConnected && isOwnerOrAdmin
        ? `<button type="button" role="menuitem" data-action="sync-history" data-id="${escapeHtml(s.session_id)}" class="app-nav-item py-2 text-xs">
             <i data-lucide="history" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
             <span>Sinkron Riwayat Chat</span>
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
                <span>${escapeHtml(meta.label)}</span>
              </span>
            </td>
            <td class="font-mono whitespace-nowrap tabular-nums">
              <div data-session-sent="${escapeHtml(s.session_id)}" class="app-text-primary">Hari ini: ${Number(s.today_messages_sent ?? 0)}${Number(s.daily_limit || 0) > 0 ? `/${Number(s.daily_limit)}` : ''}${Number(s.hourly_limit || 0) > 0 ? ` (${Number(s.hourly_limit)}/jam)` : ''} | Total: ${Number(s.messages_sent || 0)}</div>
              <div data-session-queue="${escapeHtml(s.session_id)}" class="text-[11px] app-text-muted">${qWaiting} antre / ${qActive} proses${qPaused ? ' (Jeda)' : ''}</div>
            </td>
            <td class="whitespace-nowrap">
              <div class="flex items-center gap-1.5">
                ${
                  canScanQr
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

      const primaryBtn = canScanQr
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

      const dailyLimit = Number(s.daily_limit || 0);
      const hourlyLimit = Number(s.hourly_limit || 0);
      const todaySent = Number(s.today_messages_sent ?? 0);
      const quotaPct = dailyLimit > 0 ? Math.min(100, Math.round((todaySent / dailyLimit) * 100)) : 0;
      const quotaBarCls =
        quotaPct >= 100
          ? 'bg-[var(--danger-solid)]'
          : quotaPct >= 80
            ? 'bg-[var(--amber-border)]'
            : 'bg-[var(--brand-primary)]';

      return `
        <article class="app-card app-session-card ${getSessionCardBorderClass(status)} p-4 sm:p-5 flex flex-col justify-between gap-4 min-w-0 relative" data-session-card="${escapeHtml(s.session_id)}">
          <div class="space-y-3.5 min-w-0">
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div class="min-w-0 flex-1 space-y-1">
                <div class="flex flex-wrap items-center gap-1.5">
                  <h3 class="text-sm sm:text-base font-bold tracking-tight app-text-primary break-words">${escapeHtml(s.account_name)}</h3>
                  <span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(s.category || 'general')}</span>
                  ${permBadge}
                </div>
                <p class="text-xs font-mono app-text-muted break-all">ID: ${escapeHtml(s.session_id)}</p>
              </div>

              <span class="${meta.badgeClass} max-w-full shrink-0">
                <i data-lucide="${meta.icon}" class="w-3.5 h-3.5 shrink-0${meta.iconClass ? ` ${meta.iconClass}` : ''}" aria-hidden="true"></i>
                <span>${escapeHtml(meta.label)}</span>
              </span>
            </div>

            <dl class="app-subcard p-3.5 grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs tabular-nums">
              <div class="min-w-0">
                <dt class="app-text-muted">Nomor WhatsApp</dt>
                <dd class="mt-0.5 font-mono font-semibold app-text-primary break-all">${s.phone_number ? escapeHtml(s.phone_number) : 'Belum ditautkan'}</dd>
              </div>
              <div class="min-w-0">
                <dt class="app-text-muted">Pesan Terkirim</dt>
                <dd data-session-sent="${escapeHtml(s.session_id)}" class="mt-0.5 font-mono font-semibold app-text-primary">Hari ini: ${todaySent}${dailyLimit > 0 ? `/${dailyLimit}` : ''}${hourlyLimit > 0 ? ` (${hourlyLimit}/jam)` : ''} | Total: ${Number(s.messages_sent || 0)}</dd>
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
  const filtered = state.logSessionFilter
    ? state.dbLogs.filter((l) => l.session_id === state.logSessionFilter)
    : state.dbLogs;

  if (filtered.length === 0) {
    pane.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Belum ada riwayat pesan di database.</p>';
    return;
  }

  pane.innerHTML = filtered
    .map((row) => {
      const isInbound = row.direction === 'inbound';
      const badgeCls =
        row.status === 'failed'
          ? 'app-badge app-badge-danger'
          : ['sent', 'delivered', 'read', 'received'].includes(row.status)
            ? 'app-badge app-badge-emerald'
            : 'app-badge app-badge-amber';

      return `
        <div class="app-subcard p-2.5 text-xs space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="font-mono font-semibold app-text-primary truncate">${isInbound ? 'Masuk' : 'Keluar'} | ${escapeHtml(row.session_id)}</span>
            <span class="${badgeCls} text-[11px]">${escapeHtml(row.status)}</span>
          </div>
          <p class="font-mono text-[11px] app-text-muted break-all tabular-nums">
            ${isInbound ? 'Dari' : 'Ke'}: ${escapeHtml(row.target_number)} (${escapeHtml(formatTime(row.created_at))})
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
  const dailyLimit = Number(s.daily_limit || 0);
  const todaySent = Number(s.today_messages_sent ?? 0);
  const sentLabel = `Hari ini: ${todaySent}${dailyLimit > 0 ? `/${dailyLimit}` : ''} | Total: ${Number(s.messages_sent || 0)}`;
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

function stopQrCountdownTimer() {
  if (state.qrTimer?.timerId) {
    clearInterval(state.qrTimer.timerId);
    state.qrTimer.timerId = null;
  }
  byId('qrCountdownWrap')?.classList.add('hidden');
}

function startQrCountdownTimer(sessionId, payload = {}) {
  stopQrCountdownTimer();
  const intervalSec = Math.max(5, Number(payload.qrIntervalSeconds || 20));
  const expiresAt = Number(payload.expiresAt) || Date.now() + intervalSec * 1000;
  const attempt = Number(payload.attempt || 0);
  const maxAttempts = Number(payload.maxAttempts || 0);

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

  if (status === 'qr_ready' && qrDataUrl) {
    spinner?.classList.add('hidden');
    img.src = qrDataUrl;
    img.classList.remove('hidden');
    statusEl.textContent = 'Pindai QR Code ini dari aplikasi WhatsApp';
    subEl.textContent = 'WhatsApp > Perangkat Tertaut > Tautkan Perangkat';
    startQrCountdownTimer(sessionId, qrMeta || {});
  } else if (status === 'connected') {
    spinner?.classList.add('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    statusEl.textContent = 'Akun sudah terhubung.';
    subEl.textContent = 'Sesi siap digunakan untuk mengirim dan menerima pesan.';
  } else if (status === 'authenticated') {
    spinner?.classList.remove('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    statusEl.textContent = `Autentikasi berhasil (${loadingPercent}%).`;
    subEl.textContent = 'Sedang menyinkronkan data sesi WhatsApp.';
  } else if (['qr_timeout', 'error', 'auth_failed'].includes(status)) {
    spinner?.classList.add('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    statusEl.textContent = lastError || 'Sesi tidak aktif atau QR kedaluwarsa.';
    subEl.textContent = 'Klik tombol Generate Ulang QR di bawah untuk memulai ulang.';
  } else {
    spinner?.classList.remove('hidden');
    stopQrCountdownTimer();
    img.classList.add('hidden');
    statusEl.textContent = 'Menyiapkan instance browser WhatsApp...';
    subEl.textContent = 'QR Code akan muncul otomatis dalam beberapa detik.';
  }
}

export async function openQrModal(sessionId) {
  state.activeQrSessionId = sessionId;
  switchQrTabMode('scan');
  byId('qrPairingCodeBox')?.classList.add('hidden');
  byId('qrPairingError')?.classList.add('hidden');
  updateQrModalView(sessionId, 'connecting', null);
  openModal('qrModal');
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/qr?autoStart=true`);
    const data = res.data;
    updateQrModalView(sessionId, data.status, data.qrDataUrl, data.loadingPercent, data.lastError, data);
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
  const searchEl = byId('groupsModalSearchInput');
  if (searchEl) searchEl.value = '';
  const subEl = byId('groupsModalSubtitle');
  if (subEl) subEl.textContent = `Sesi: ${sessionId}`;
  openModal('groupsModal');
  await fetchGroupsModalPage(1);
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

export function openProfileModal() {
  const changeForm = byId('changePasswordForm');
  const editNameForm = byId('profileEditNameForm');
  const editNameFeedback = byId('profileEditNameFeedback');
  const tabsTray = byId('profileTabsTray');
  byId('newScopedApiKeyBanner')?.classList.add('hidden');
  if (state.authType === 'user' && state.currentUser) {
    const u = state.currentUser;
    renderProfileInfoSummary(u);
    if (byId('inputProfileFullName')) byId('inputProfileFullName').value = u.full_name || '';
    editNameFeedback?.classList.add('hidden');
    editNameForm?.classList.remove('hidden');
    changeForm.classList.remove('hidden');
    tabsTray?.classList.remove('hidden');
  } else {
    renderProfileInfoSummary(null);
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
  if (action === 'sync-history') {
    try {
      showToast(`Menyinkronkan riwayat chat ${sessionId}...`, 'info');
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/sync-history`, {
        method: 'POST',
        body: JSON.stringify({ chatLimit: 25, messagesPerChat: 20 }),
      });
      const d = res.data || {};
      const synced = d.syncedMessages ?? d.importedCount ?? 0;
      const scanned = d.chatsScanned ?? d.chatsProcessed ?? 0;
      showToast(
        `Sinkron selesai: ${synced} pesan baru dari ${scanned} obrolan.`,
        'success'
      );
      if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
        await callbacks.loadInboxConversations?.(1);
      }
    } catch (err) {
      showToast(`Gagal sinkron riwayat: ${err.message}`, 'error');
    }
    return;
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
    });
    tabDb.addEventListener('click', () => {
      setTabActive([tabLive, tabDb], (b) => b === tabDb);
      dbPane?.classList.remove('hidden');
      livePane?.classList.add('hidden');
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
    const useBtn = e.target.closest('button[data-group-use]');
    if (useBtn) {
      closeModal('groupsModal');
      switchView('kirim');
      const singleSelect = byId('singleSessionSelect');
      const singleInput = byId('singleTargetInput');
      if (singleSelect) singleSelect.value = useBtn.dataset.groupSession;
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
    const webhook_url = byId('inputWebhookUrl').value.trim();
    const webhook_secret_raw = byId('inputWebhookSecret')?.value.trim() || '';
    const clear_webhook_secret = Boolean(byId('checkClearWebhookSecret')?.checked);
    const checkedEvents = Array.from(document.querySelectorAll('input[name="sessionWebhookEvent"]:checked')).map(
      (cb) => cb.value
    );
    const totalEventCheckboxes = document.querySelectorAll('input[name="sessionWebhookEvent"]').length;
    const webhook_events = checkedEvents.length === totalEventCheckboxes ? [] : checkedEvents;
    const queue_min_delay_ms = Math.max(0, Number(byId('inputQueueMinDelayMs')?.value || 0));
    const queue_max_delay_ms = Math.max(0, Number(byId('inputQueueMaxDelayMs')?.value || 0));
    const quietRaw = byId('inputQuietHoursOverride')?.value || '';
    const quiet_hours_respect_override = quietRaw === '' ? null : quietRaw === 'true';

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
        webhook_url,
        webhook_events,
        queue_min_delay_ms,
        queue_max_delay_ms,
        quiet_hours_respect_override,
      };
      if (webhook_secret_raw) {
        configPayload.webhook_secret = webhook_secret_raw;
      } else if (mode === 'edit' && clear_webhook_secret) {
        configPayload.clear_webhook_secret = true;
      }

      if (mode === 'create') {
        await apiFetch('/api/sessions', {
          method: 'POST',
          body: JSON.stringify({ session_id, ...configPayload, autoStart: true }),
        });
        closeModal('sessionModal');
        showToast(`Akun ${session_id} dibuat, menyiapkan QR Code`, 'success');
        await loadSessions({ silent: true });
        await openQrModal(session_id);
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
    if (!state.activeQrSessionId) return;
    switchQrTabMode('scan');
    updateQrModalView(state.activeQrSessionId, 'connecting', null);
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(state.activeQrSessionId)}/start`, { method: 'POST' });
    } catch (err) {
      updateQrModalView(state.activeQrSessionId, 'error', null, 0, err.message);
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
}
