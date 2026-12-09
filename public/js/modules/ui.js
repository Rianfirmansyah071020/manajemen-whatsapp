import { STORAGE_KEY_THEME, state } from './state.js';

const { debounce, escapeHtml, formatWibDatetimeLocal, parseIsoOrSqliteUtc } = window.GwUtils;

export const PAGINATION_LIMITS = [10, 25, 50, 100];

export function createRequestTracker() {
  let seq = 0;
  let controller = null;
  return {
    next() {
      seq += 1;
      if (controller) {
        try {
          controller.abort();
        } catch {}
      }
      controller = typeof AbortController === 'function' ? new AbortController() : null;
      return seq;
    },
    signal() {
      return controller?.signal || undefined;
    },
    abort() {
      if (controller) {
        try {
          controller.abort();
        } catch {}
        controller = null;
      }
    },
    isLatest(token) {
      return token === seq;
    },
  };
}

export function initPaginationBar(hostEl, { idPrefix = 'pg', defaultLimit = 25, ariaLabel = 'Navigasi halaman', onPageChange, onLimitChange } = {}) {
  if (!hostEl) return;
  if (!hostEl.dataset.pgBound) {
    hostEl.className = 'app-pagination-bar';
    hostEl.setAttribute('aria-label', ariaLabel);
    const limitOptionsHtml = PAGINATION_LIMITS.map(
      (n) => `<option value="${n}" ${Number(defaultLimit) === n ? 'selected' : ''}>${n} / hal</option>`
    ).join('');
    hostEl.innerHTML = `
      <div class="flex flex-wrap items-center gap-2.5">
        <span data-pg-summary class="font-mono text-xs app-text-muted tabular-nums">0 data</span>
        <label class="inline-flex items-center gap-1.5 text-xs app-text-muted">
          <span class="sr-only">Jumlah baris per halaman</span>
          <select id="${escapeHtml(idPrefix)}LimitSelect" data-pg-limit data-no-live-search="true" class="app-limit-select tabular-nums" aria-label="Baris per halaman ${escapeHtml(ariaLabel)}">
            ${limitOptionsHtml}
          </select>
        </label>
      </div>
      <div class="flex items-center gap-2">
        <button type="button" id="${escapeHtml(idPrefix)}PrevBtn" data-pg-prev class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="chevron-left" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Sebelumnya</span></button>
        <span data-pg-pageinfo class="font-mono text-xs app-text-secondary tabular-nums px-1">Hal 1 / 1</span>
        <button type="button" id="${escapeHtml(idPrefix)}NextBtn" data-pg-next class="app-btn app-btn-xs app-btn-secondary"><span>Berikutnya</span><i data-lucide="chevron-right" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i></button>
      </div>
    `;
    refreshIcons(hostEl);
    hostEl.dataset.pgBound = '1';
    hostEl._pgHandlers = { onPageChange, onLimitChange };

    hostEl.querySelector('[data-pg-limit]')?.addEventListener('change', (e) => {
      const nextLimit = Number(e.target.value) || 25;
      hostEl._pgHandlers?.onLimitChange?.(nextLimit);
    });
    hostEl.querySelector('[data-pg-prev]')?.addEventListener('click', () => {
      const curPage = Number(hostEl.dataset.pgPage || 1);
      if (curPage > 1) hostEl._pgHandlers?.onPageChange?.(curPage - 1);
    });
    hostEl.querySelector('[data-pg-next]')?.addEventListener('click', () => {
      const curPage = Number(hostEl.dataset.pgPage || 1);
      const totalPages = Number(hostEl.dataset.pgTotalPages || 1);
      if (curPage < totalPages) hostEl._pgHandlers?.onPageChange?.(curPage + 1);
    });
  } else if (onPageChange || onLimitChange) {
    hostEl._pgHandlers = { onPageChange, onLimitChange };
  }
}

export function syncPaginationBar(hostEl, pagination, shownCount, noun = 'data') {
  if (!hostEl) return;
  const page = Math.max(1, Number(pagination?.page || 1));
  const limit = Math.max(1, Number(pagination?.limit || 25));
  const total = Math.max(0, Number(pagination?.total ?? shownCount ?? 0));
  const totalPages = Math.max(1, Number(pagination?.totalPages || Math.ceil(total / limit) || 1));

  hostEl.dataset.pgPage = String(page);
  hostEl.dataset.pgTotalPages = String(totalPages);

  const summaryEl = hostEl.querySelector('[data-pg-summary]');
  const pageInfoEl = hostEl.querySelector('[data-pg-pageinfo]');
  const limitSel = hostEl.querySelector('[data-pg-limit]');
  const prevBtn = hostEl.querySelector('[data-pg-prev]');
  const nextBtn = hostEl.querySelector('[data-pg-next]');

  if (summaryEl) {
    if (total === 0) {
      summaryEl.textContent = `0 ${noun}`;
    } else {
      const start = (page - 1) * limit + 1;
      const end = Math.min(total, start + Math.max(0, shownCount - 1));
      summaryEl.textContent = `Menampilkan ${start}-${end} dari ${total} ${noun}`;
    }
  }
  if (pageInfoEl) pageInfoEl.textContent = `Hal ${page} / ${totalPages}`;
  if (limitSel && PAGINATION_LIMITS.includes(limit)) limitSel.value = String(limit);
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalPages;
}

export function getMsgStatusBadgeClass(status) {
  if (status === 'failed') return 'app-badge app-badge-danger';
  if (['sent', 'delivered', 'read', 'received'].includes(status)) return 'app-badge app-badge-emerald';
  return 'app-badge app-badge-amber';
}

export function byId(id) {
  return document.getElementById(id);
}

const debouncedRefreshIcons = debounce(() => {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}, 50);

export function refreshIcons(immediateOrRoot = false) {
  if (immediateOrRoot && typeof immediateOrRoot === 'object' && typeof immediateOrRoot.querySelectorAll === 'function') {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons({ root: immediateOrRoot });
    }
    return;
  }
  if (immediateOrRoot === true) {
    debouncedRefreshIcons.cancel();
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
    return;
  }
  debouncedRefreshIcons();
}

const animEndListeners = new WeakMap();

export function prefersReducedMotion() {
  return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

export function animatePanelEntrance(el, className = 'app-anim-enter') {
  if (!el || prefersReducedMotion()) return;
  const prevHandler = animEndListeners.get(el);
  if (prevHandler) {
    el.removeEventListener('animationend', prevHandler);
    animEndListeners.delete(el);
  }
  el.classList.remove(className);
  void el.offsetWidth;
  const onEnd = (e) => {
    if (e.target !== el) return;
    el.classList.remove(className);
    el.removeEventListener('animationend', onEnd);
    animEndListeners.delete(el);
  };
  animEndListeners.set(el, onEnd);
  el.addEventListener('animationend', onEnd);
  el.classList.add(className);
}

const queuedToastsDuringModal = [];

function getSwalToastMixin() {
  if (!window.Swal || typeof window.Swal.mixin !== 'function') return null;
  return window.Swal.mixin({
    toast: true,
    position: 'bottom-end',
    showConfirmButton: false,
    showCloseButton: true,
    closeButtonAriaLabel: 'Tutup notifikasi',
    timer: 3200,
    timerProgressBar: true,
    didOpen: (toastEl) => {
      toastEl.addEventListener('mouseenter', window.Swal.stopTimer);
      toastEl.addEventListener('mouseleave', window.Swal.resumeTimer);
    },
  });
}

export function showToast(message, variant = 'info') {
  const tone = ['success', 'error', 'warn', 'info'].includes(variant) ? variant : 'info';
  const swalIcon = tone === 'warn' ? 'warning' : tone;
  const text = String(message ?? '');
  const swal = window.Swal;

  if (swal) {
    const activePopup = typeof swal.getPopup === 'function' ? swal.getPopup() : null;
    if (swal.isVisible?.() && activePopup && !activePopup.classList.contains('swal2-toast')) {
      queuedToastsDuringModal.push({ message: text, variant: tone });
      return;
    }

    const toastMixin = getSwalToastMixin();
    if (toastMixin) {
      toastMixin.fire({
        icon: swalIcon,
        titleText: text,
        animation: !prefersReducedMotion(),
        customClass: {
          popup: `app-swal-toast app-swal-toast-${tone}`,
          title: 'app-swal-toast-title',
          closeButton: 'app-swal-close',
        },
      });
      return;
    }
  }

  const fallbackClasses = {
    success: 'app-alert-emerald',
    error: 'app-alert-danger',
    warn: 'app-alert-amber',
    info: 'app-card border-[var(--border-control)]',
  };
  const el = document.createElement('div');
  el.setAttribute('role', 'status');
  el.className = `fixed bottom-4 right-4 z-50 max-w-sm px-4 py-3 text-xs font-semibold shadow-lg ${fallbackClasses[tone]}`;
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

export function syncThemeUI() {
  const isDark = document.documentElement.classList.contains('dark');
  const moon = byId('themeIconMoon');
  const sun = byId('themeIconSun');
  const text = byId('themeToggleText');
  if (moon) moon.classList.toggle('hidden', isDark);
  if (sun) sun.classList.toggle('hidden', !isDark);
  if (text) text.textContent = isDark ? 'Mode Terang' : 'Mode Gelap';
}

export function toggleTheme() {
  const root = document.documentElement;
  root.classList.add('theme-switching');
  const isDark = root.classList.toggle('dark');
  try {
    localStorage.setItem(STORAGE_KEY_THEME, isDark ? 'dark' : 'light');
  } catch {}
  syncThemeUI();
  refreshIcons();
  requestAnimationFrame(() => {
    root.classList.remove('theme-switching');
  });
}

const modalTrapListeners = new WeakMap();
const modalCloseTimers = new WeakMap();

function getFocusableInModal(modal) {
  const selector = [
    'a[href]:not([disabled]):not([tabindex="-1"])',
    'button:not([disabled]):not([tabindex="-1"])',
    'input:not([type="hidden"]):not([disabled]):not([tabindex="-1"])',
    'select:not([disabled]):not([tabindex="-1"]):not([aria-hidden="true"])',
    'textarea:not([disabled]):not([tabindex="-1"]):not([aria-hidden="true"])',
    '[contenteditable="true"]:not([tabindex="-1"])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  return Array.from(modal.querySelectorAll(selector)).filter((el) => {
    const style = window.getComputedStyle(el);
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      el.getAttribute('aria-hidden') !== 'true' &&
      !el.closest('.hidden')
    );
  });
}

export function closeFloatingMenus() {
  if (window.LiveSelect) window.LiveSelect.closeActive(false);
  state.openCardMenuId = null;
  byId('sessionCardMenuPortal')?.classList.add('hidden');
  document
    .querySelectorAll('button[data-card-menu-toggle][aria-expanded="true"]')
    .forEach((btn) => btn.setAttribute('aria-expanded', 'false'));
  byId('singleTargetSuggestions')?.classList.add('hidden');
  byId('singleTargetInput')?.setAttribute('aria-expanded', 'false');
  byId('userAccountMenuPanel')?.classList.add('hidden');
  byId('btnUserAccountMenu')?.setAttribute('aria-expanded', 'false');
  byId('userAccountChevron')?.classList.remove('rotate-180');
}

export function openModal(modalId) {
  const modal = byId(modalId);
  if (!modal) return;
  closeFloatingMenus();
  const pendingClose = modalCloseTimers.get(modal);
  if (pendingClose) {
    clearTimeout(pendingClose);
    modalCloseTimers.delete(modal);
  }
  if (modal.classList.contains('hidden') || modal.classList.contains('is-closing')) {
    const returnFocus = document.activeElement;
    // Track focus per opened modal so nested modals restore cleanly in LIFO order.
    state.modalFocusStack = (state.modalFocusStack || []).filter((item) => item.modalId !== modalId);
    state.modalFocusStack.push({ modalId, returnFocus });
    state.lastFocusedBeforeModal = returnFocus;
  }
  modal.classList.remove('hidden', 'is-closing');
  if (modal.classList.contains('app-modal-backdrop') && !prefersReducedMotion()) {
    modal.classList.remove('is-open');
    void modal.offsetWidth;
    modal.classList.add('is-open');
  } else {
    modal.classList.add('is-open');
  }

  if (!modalTrapListeners.has(modal)) {
    const onKeyDown = (e) => {
      if (e.key !== 'Tab' || modal.classList.contains('hidden')) return;
      const focusables = getFocusableInModal(modal);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !modal.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !modal.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };
    modalTrapListeners.set(modal, onKeyDown);
    modal.addEventListener('keydown', onKeyDown);
  }

  const firstInput =
    modal.querySelector('[data-autofocus]:not([disabled]):not([tabindex="-1"])') ||
    getFocusableInModal(modal)[0] ||
    null;
  if (firstInput) firstInput.focus({ preventScroll: true });
}

export function closeModal(modalId) {
  const modal = byId(modalId);
  if (!modal || modal.classList.contains('hidden') || modal.classList.contains('is-closing')) return;
  if (window.LiveSelect) window.LiveSelect.closeActive(false);

  const pendingClose = modalCloseTimers.get(modal);
  if (pendingClose) {
    clearTimeout(pendingClose);
    modalCloseTimers.delete(modal);
  }

  const prevTrap = modalTrapListeners.get(modal);
  if (prevTrap) {
    modal.removeEventListener('keydown', prevTrap);
    modalTrapListeners.delete(modal);
  }
  if (modalId === 'qrModal') {
    state.activeQrSessionId = null;
    if (state.qrTimer?.timerId) {
      clearInterval(state.qrTimer.timerId);
      state.qrTimer = { sessionId: null, expiresAt: 0, timerId: null };
    }
    if (state.qrPollTimerId) {
      clearInterval(state.qrPollTimerId);
      state.qrPollTimerId = null;
    }
  }
  if (modalId === 'groupsModal') state.activeGroupsModalSessionId = null;
  if (modalId === 'sessionAccessModal') state.activeAccessSessionId = null;
  if (modalId === 'mobileNavDrawer') {
    const btn = byId('btnMobileMenu');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  const stack = state.modalFocusStack || [];
  const stackIdx = stack.findIndex((item) => item.modalId === modalId);
  let focusTarget = null;
  if (stackIdx !== -1) {
    focusTarget = stack.splice(stackIdx, 1)[0]?.returnFocus || null;
  } else {
    focusTarget = state.lastFocusedBeforeModal;
  }
  state.lastFocusedBeforeModal = stack.length > 0 ? stack[stack.length - 1].returnFocus : null;

  if (focusTarget && document.contains(focusTarget) && typeof focusTarget.focus === 'function') {
    focusTarget.focus({ preventScroll: true });
  }

  if (modal.classList.contains('app-modal-backdrop') && !prefersReducedMotion()) {
    modal.classList.remove('is-open');
    modal.classList.add('is-closing');
    const timer = setTimeout(() => {
      modal.classList.remove('is-closing');
      modal.classList.add('hidden');
      modalCloseTimers.delete(modal);
    }, 150);
    modalCloseTimers.set(modal, timer);
    return;
  }

  modal.classList.remove('is-open', 'is-closing');
  modal.classList.add('hidden');
}

export async function openConfirmModal(title, message, onConfirm, options = {}) {
  const heading = title || 'Konfirmasi Tindakan';
  const body = message || '';
  const isDanger = options.danger !== false;
  const confirmText = options.confirmText || 'Ya, Lanjutkan';
  const cancelText = options.cancelText || 'Batal';
  const icon = options.icon || (isDanger ? 'warning' : 'question');

  if (window.Swal && typeof window.Swal.fire === 'function') {
    queuedToastsDuringModal.length = 0;
    const result = await window.Swal.fire({
      titleText: heading,
      text: body,
      icon,
      showCancelButton: true,
      confirmButtonText: confirmText,
      cancelButtonText: cancelText,
      closeButtonAriaLabel: 'Tutup dialog',
      reverseButtons: true,
      focusCancel: isDanger,
      buttonsStyling: false,
      animation: !prefersReducedMotion(),
      customClass: {
        popup: 'app-swal-popup',
        title: 'app-swal-title',
        htmlContainer: 'app-swal-text',
        actions: 'app-swal-actions',
        confirmButton: isDanger ? 'app-btn app-btn-danger-solid text-sm' : 'app-btn app-btn-primary text-sm',
        cancelButton: 'app-btn app-btn-secondary text-sm',
        closeButton: 'app-swal-close',
      },
    });
    const replayQueuedToasts = () => {
      if (queuedToastsDuringModal.length === 0) return;
      const pending = queuedToastsDuringModal.splice(0);
      const unique = [];
      const seen = new Set();
      for (const item of pending) {
        const key = `${item.variant}:${item.message}`;
        if (!seen.has(key)) {
          seen.add(key);
          unique.push(item);
        }
      }
      unique.slice(-3).forEach((item, idx) => {
        setTimeout(() => showToast(item.message, item.variant), idx * 350);
      });
    };
    if (result.isConfirmed) {
      if (typeof onConfirm === 'function') await onConfirm();
      replayQueuedToasts();
      return true;
    }
    replayQueuedToasts();
    return false;
  }

  const confirmed = window.confirm(`${heading}\n\n${body}`);
  if (confirmed && typeof onConfirm === 'function') {
    await onConfirm();
  }
  return Boolean(confirmed);
}

export function setTabActive(buttons, isMatchFn) {
  buttons.forEach((btn) => {
    const active = Boolean(isMatchFn(btn));
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active && btn.id) {
      const panelId = btn.getAttribute('aria-controls');
      const panel = panelId ? document.getElementById(panelId) : null;
      if (panel && panel.dataset.sharedTabpanel === 'true') {
        panel.setAttribute('aria-labelledby', btn.id);
      }
    }
  });
}

export function setChipActive(buttons, isMatchFn) {
  buttons.forEach((btn) => {
    const active = Boolean(isMatchFn(btn));
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

export function getStatusMeta(status) {
  const map = {
    connected: { label: 'Terhubung', icon: 'check-circle-2', badgeClass: 'app-badge app-badge-emerald' },
    qr_ready: { label: 'Menunggu Scan QR', icon: 'qr-code', badgeClass: 'app-badge app-badge-amber' },
    connecting: { label: 'Menyambungkan', icon: 'loader', badgeClass: 'app-badge app-badge-amber', iconClass: 'app-spin' },
    authenticated: { label: 'Sinkronisasi WA', icon: 'refresh-cw', badgeClass: 'app-badge app-badge-indigo', iconClass: 'app-spin' },
    hibernated: { label: 'Hibernasi', icon: 'moon', badgeClass: 'app-badge app-badge-neutral' },
    qr_timeout: { label: 'QR Kedaluwarsa', icon: 'clock', badgeClass: 'app-badge app-badge-danger' },
    auth_failed: { label: 'Autentikasi Gagal', icon: 'shield-alert', badgeClass: 'app-badge app-badge-danger' },
    error: { label: 'Gangguan Sesi', icon: 'alert-triangle', badgeClass: 'app-badge app-badge-danger' },
    logged_out: { label: 'Keluar', icon: 'log-out', badgeClass: 'app-badge app-badge-neutral' },
    stopped: { label: 'Dihentikan', icon: 'pause-circle', badgeClass: 'app-badge app-badge-neutral' },
    disconnected: { label: 'Terputus', icon: 'wifi-off', badgeClass: 'app-badge app-badge-neutral' },
  };
  return map[status] || map.disconnected;
}

export function updateSocketBadge(connected, labelText) {
  const badge = byId('socketStatusBadge');
  const textEl = byId('socketStatusText');
  const dotEl = byId('socketStatusDot');
  const resolvedLabel = labelText || (connected ? 'Socket Aktif' : 'Socket Terputus');

  if (badge && textEl) {
    const visibleCls = state.authType ? 'hidden sm:inline-flex' : 'hidden';
    const toneCls = connected ? 'app-badge-emerald' : state.authType ? 'app-badge-danger' : 'app-badge-neutral';
    badge.className = `${visibleCls} app-badge ${toneCls} shrink-0`;
    if (dotEl) dotEl.classList.toggle('animate-pulse', Boolean(connected));
    textEl.textContent = resolvedLabel;
  }

  const mobBadge = byId('mobileSocketStatusBadge');
  const mobText = byId('mobileSocketStatusText');
  const mobDot = byId('mobileSocketStatusDot');
  if (mobBadge && mobText) {
    const mobVisibleCls = state.authType ? 'inline-flex' : 'hidden';
    const mobToneCls = connected ? 'app-badge-emerald' : state.authType ? 'app-badge-danger' : 'app-badge-neutral';
    mobBadge.className = `${mobVisibleCls} app-badge ${mobToneCls} w-full justify-center`;
    if (mobDot) mobDot.classList.toggle('animate-pulse', Boolean(connected));
    mobText.textContent = resolvedLabel;
  }
}

export function applyMediaModeUi(modeEl, urlWrapEl, fileWrapEl) {
  if (!modeEl || !urlWrapEl || !fileWrapEl) return;
  const mode = modeEl.value;
  urlWrapEl.classList.toggle('hidden', mode !== 'url');
  fileWrapEl.classList.toggle('hidden', mode !== 'file');
}

function formatByteSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${n} B`;
}

export function renderMediaPreviewBox(previewBoxEl, items, onRemoveAt, onClearAll, onMove) {
  if (!previewBoxEl) return;
  const list = Array.isArray(items) ? items : items ? [items] : [];
  if (list.length === 0) {
    previewBoxEl.innerHTML = '';
    previewBoxEl.classList.add('hidden');
    return;
  }
  const { escapeHtml } = window.GwUtils;
  const totalBytes = list.reduce((acc, it) => acc + Number(it.size || 0), 0);

  const itemsHtml = list
    .map((uploadedObj, idx) => {
      const isImage = String(uploadedObj.mimetype || '').startsWith('image/') && uploadedObj.previewDataUrl;
      const thumbHtml = isImage
        ? `<img src="${escapeHtml(uploadedObj.previewDataUrl)}" alt="Pratinjau ${escapeHtml(uploadedObj.filename || 'lampiran')}" class="w-11 h-11 rounded-md object-cover border border-[var(--border-subtle)] shrink-0" />`
        : '<span class="w-11 h-11 rounded-md bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center app-text-secondary shrink-0" aria-hidden="true"><i data-lucide="file-text" class="w-5 h-5"></i></span>';
      const reorderBtns =
        list.length > 1
          ? `<button type="button" data-move-media-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="Naikkan urutan" class="app-btn app-btn-xs app-btn-secondary shrink-0 px-2" title="Naikkan urutan">&uarr;</button>
             <button type="button" data-move-media-down="${idx}" ${idx === list.length - 1 ? 'disabled' : ''} aria-label="Turunkan urutan" class="app-btn app-btn-xs app-btn-secondary shrink-0 px-2" title="Turunkan urutan">&darr;</button>`
          : '';
      return `
        <div class="py-1.5 space-y-1.5 ${idx > 0 ? 'border-t border-[var(--border-subtle)]' : ''}">
          <div class="flex items-center justify-between gap-2.5">
            <div class="flex items-center gap-2.5 min-w-0">
              ${thumbHtml}
              <div class="min-w-0">
                <p class="font-semibold app-text-primary truncate">${escapeHtml(uploadedObj.filename || `lampiran-${idx + 1}`)}</p>
                <p class="font-mono text-[11px] app-text-muted">${escapeHtml(uploadedObj.mimetype || 'file')} | ${escapeHtml(formatByteSize(uploadedObj.size))}${uploadedObj.compressed ? ' (terkompres)' : ''}</p>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              ${reorderBtns}
              <button type="button" data-remove-media-idx="${idx}" aria-label="Hapus ${escapeHtml(uploadedObj.filename || 'file')}" class="app-btn app-btn-xs app-btn-secondary shrink-0"><i data-lucide="trash-2" class="w-3.5 h-3.5 text-[var(--danger-text)] shrink-0" aria-hidden="true"></i><span>Hapus</span></button>
            </div>
          </div>
          ${
            list.length > 1
              ? `<input type="text" data-caption-media-idx="${idx}" value="${escapeHtml(uploadedObj.caption || '')}" placeholder="Caption khusus file ini (opsional)..." class="app-input text-xs py-1.5" />`
              : ''
          }
        </div>
      `;
    })
    .join('');

  const wasHidden = previewBoxEl.classList.contains('hidden');
  previewBoxEl.className = 'mt-2 app-subcard p-2.5 text-xs space-y-1.5';
  previewBoxEl.innerHTML = `
    <div class="flex items-center justify-between gap-2 pb-1 border-b border-[var(--border-subtle)]">
      <span class="font-mono text-[11px] font-semibold app-text-secondary">${list.length} file siap (${escapeHtml(formatByteSize(totalBytes))})</span>
      ${list.length > 1 ? '<button type="button" data-clear-all-media="1" class="text-[11px] font-semibold text-[var(--danger-text)] underline min-h-[44px] px-2">Hapus Semua</button>' : ''}
    </div>
    <div>${itemsHtml}</div>
  `;
  if (wasHidden) animatePanelEntrance(previewBoxEl);
  refreshIcons(previewBoxEl);

  previewBoxEl.querySelectorAll('[data-remove-media-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (typeof onRemoveAt === 'function') onRemoveAt(Number(btn.dataset.removeMediaIdx));
    });
  });
  previewBoxEl.querySelectorAll('[data-move-media-up]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.moveMediaUp);
      if (typeof onMove === 'function' && idx > 0) onMove(idx, idx - 1);
    });
  });
  previewBoxEl.querySelectorAll('[data-move-media-down]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.moveMediaDown);
      if (typeof onMove === 'function' && idx < list.length - 1) onMove(idx, idx + 1);
    });
  });
  previewBoxEl.querySelectorAll('[data-caption-media-idx]').forEach((input) => {
    input.addEventListener('input', () => {
      const targetItem = list[Number(input.dataset.captionMediaIdx)];
      if (targetItem) targetItem.caption = input.value;
    });
  });
  previewBoxEl.querySelector('[data-clear-all-media]')?.addEventListener('click', () => {
    if (typeof onClearAll === 'function') onClearAll();
  });
}

async function compressImageDataUrlIfNeeded(file, origDataUrl, { thresholdBytes = 1.5 * 1024 * 1024, maxDim = 1600, quality = 0.82 } = {}) {
  const mime = String(file?.type || '').toLowerCase();
  if (!mime.startsWith('image/') || mime.includes('gif') || mime.includes('svg') || Number(file?.size || 0) <= thresholdBytes) {
    return null;
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) return resolve(null);
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const outUrl = canvas.toDataURL('image/jpeg', quality);
        const approxBytes = Math.round((outUrl.length * 3) / 4);
        if (approxBytes < Number(file.size || 0) * 0.92) {
          return resolve({
            dataUrl: outUrl,
            mimetype: 'image/jpeg',
            size: approxBytes,
            filename: String(file.name || 'image').replace(/\.[^.]+$/, '') + '.jpg',
          });
        }
        return resolve(null);
      } catch {
        return resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = origDataUrl;
  });
}

export async function readFilesIntoMediaSlot(fileList, slotKey, { maxMb = 12, maxItems = 10, maxTotalMb = 30, autoCompress = false } = {}) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return state.uploadedMedia[slotKey] || [];
  if (!Array.isArray(state.uploadedMedia[slotKey])) {
    state.uploadedMedia[slotKey] = [];
  }
  const current = state.uploadedMedia[slotKey];

  for (const file of files) {
    if (current.length >= maxItems) {
      showToast(`Maksimal ${maxItems} file media per pesan`, 'warn');
      break;
    }
    const rawLimitMb = autoCompress && String(file.type || '').startsWith('image/') ? Math.max(maxMb, 20) : maxMb;
    if (file.size > rawLimitMb * 1024 * 1024) {
      showToast(`File "${file.name}" melebihi batas ${maxMb} MB`, 'error');
      continue;
    }
    let dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Gagal membaca file'));
      reader.readAsDataURL(file);
    });
    let finalMime = file.type || 'application/octet-stream';
    let finalName = file.name;
    let finalSize = file.size;
    let compressed = false;

    if (autoCompress) {
      const compRes = await compressImageDataUrlIfNeeded(file, dataUrl);
      if (compRes) {
        dataUrl = compRes.dataUrl;
        finalMime = compRes.mimetype;
        finalName = compRes.filename;
        finalSize = compRes.size;
        compressed = true;
      }
    }

    if (finalSize > maxMb * 1024 * 1024) {
      showToast(`File "${finalName}" melebihi batas ${maxMb} MB setelah kompresi`, 'error');
      continue;
    }
    const currentTotal = current.reduce((acc, it) => acc + Number(it.size || 0), 0);
    if (currentTotal + finalSize > maxTotalMb * 1024 * 1024) {
      showToast(`Total ukuran lampiran melebihi batas ${maxTotalMb} MB`, 'error');
      break;
    }

    const commaIdx = dataUrl.indexOf(',');
    current.push({
      base64: commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl,
      mimetype: finalMime,
      filename: finalName,
      size: finalSize,
      compressed,
      previewDataUrl: finalMime.startsWith('image/') ? dataUrl : null,
    });
  }
  return current;
}

export function bindMediaUploadControl(
  modeEl,
  urlWrapEl,
  fileWrapEl,
  fileInputEl,
  slotKey,
  maxMb = 12,
  previewBoxEl = null,
  maxItems = 10,
  extraOpts = {}
) {
  if (!modeEl || !fileInputEl) return;
  if (!Array.isArray(state.uploadedMedia[slotKey])) {
    state.uploadedMedia[slotKey] = [];
  }

  const syncPreview = () => {
    renderMediaPreviewBox(
      previewBoxEl,
      state.uploadedMedia[slotKey],
      (idx) => {
        state.uploadedMedia[slotKey].splice(idx, 1);
        syncPreview();
      },
      () => {
        state.uploadedMedia[slotKey] = [];
        fileInputEl.value = '';
        syncPreview();
      },
      (fromIdx, toIdx) => {
        const arr = state.uploadedMedia[slotKey];
        if (!Array.isArray(arr) || fromIdx < 0 || toIdx < 0 || fromIdx >= arr.length || toIdx >= arr.length) return;
        const [moved] = arr.splice(fromIdx, 1);
        arr.splice(toIdx, 0, moved);
        syncPreview();
      }
    );
    modeEl.dispatchEvent(new CustomEvent('wa:media-slot-changed', { bubbles: true, detail: { slotKey } }));
  };

  modeEl.addEventListener('change', () => {
    applyMediaModeUi(modeEl, urlWrapEl, fileWrapEl);
    if (modeEl.value === 'none' || modeEl.value === 'text') {
      state.uploadedMedia[slotKey] = [];
      fileInputEl.value = '';
      renderMediaPreviewBox(previewBoxEl, []);
    } else if (modeEl.value !== 'file') {
      renderMediaPreviewBox(previewBoxEl, []);
    } else {
      syncPreview();
    }
  });

  modeEl.addEventListener('wa:media-slot-refresh', syncPreview);

  fileInputEl.addEventListener('change', async (e) => {
    try {
      const autoCompress = extraOpts?.compressCheckboxEl ? Boolean(extraOpts.compressCheckboxEl.checked) : true;
      await readFilesIntoMediaSlot(e.target.files, slotKey, { maxMb, maxItems, autoCompress });
    } catch (err) {
      showToast(err.message || 'Gagal membaca file lampiran', 'error');
    } finally {
      fileInputEl.value = '';
      syncPreview();
    }
  });
}

export function resetMediaUploadSlot(slotKey, modeEl, urlEl, fileInputEl, urlWrapEl, fileWrapEl, previewBoxEl) {
  state.uploadedMedia[slotKey] = [];
  if (fileInputEl) fileInputEl.value = '';
  if (urlEl) urlEl.value = '';
  if (modeEl) {
    const hasNone = Boolean(modeEl.querySelector('option[value="none"]'));
    modeEl.value = hasNone ? 'none' : modeEl.options?.[0]?.value || 'text';
  }
  applyMediaModeUi(modeEl, urlWrapEl, fileWrapEl);
  renderMediaPreviewBox(previewBoxEl, []);
}

export function bindTablistKeyboardNavigation(rootEl = document) {
  const tablists = rootEl.querySelectorAll('[role="tablist"]');
  tablists.forEach((list) => {
    if (list.dataset.kbdBound === '1') return;
    list.dataset.kbdBound = '1';
    list.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const tabs = Array.from(list.querySelectorAll('[role="tab"]')).filter(
        (t) => !t.disabled && !t.classList.contains('hidden') && !t.closest('.hidden')
      );
      if (tabs.length < 2) return;
      const currentIdx = tabs.indexOf(document.activeElement);
      if (currentIdx === -1) return;
      e.preventDefault();
      let nextIdx = currentIdx;
      if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      tabs[nextIdx].focus();
      tabs[nextIdx].click();
    });
  });
}

export function parseMediaUrlsInput(rawUrlText) {
  return String(rawUrlText || '')
    .split(/[\r\n,]+/)
    .map((u) => u.trim())
    .filter(Boolean);
}

export function attachMediaToPayload(payload, mode, rawUrlText, uploadedItems, captionText, urlMetaMap = null) {
  if (mode === 'url' && rawUrlText) {
    const urls = parseMediaUrlsInput(rawUrlText);
    if (urls.length > 0) {
      payload.mediaUrl = urls[0];
      payload.media_url = urls[0];
      payload.mediaItems = urls.map((u) => {
        const meta = urlMetaMap instanceof Map ? urlMetaMap.get(u) : null;
        return meta?.caption ? { mediaUrl: u, caption: meta.caption } : { mediaUrl: u };
      });
      if (captionText) payload.caption = captionText;
    }
  } else if (mode === 'file') {
    const list = Array.isArray(uploadedItems) ? uploadedItems : uploadedItems ? [uploadedItems] : [];
    if (list.length > 0) {
      payload.mediaBase64 = list[0].base64;
      payload.mimetype = list[0].mimetype;
      payload.filename = list[0].filename;
      payload.mediaItems = list.map((f) => ({
        mediaBase64: f.base64,
        mimetype: f.mimetype,
        filename: f.filename,
        ...(f.caption ? { caption: f.caption } : {}),
      }));
      if (captionText) payload.caption = captionText;
    }
  }
}

export function toDatetimeLocalValue(isoOrSql) {
  if (!isoOrSql) return '';
  if (typeof formatWibDatetimeLocal === 'function') {
    return formatWibDatetimeLocal(isoOrSql);
  }
  const d = typeof parseIsoOrSqliteUtc === 'function' ? parseIsoOrSqliteUtc(isoOrSql) : new Date(isoOrSql);
  if (!d || Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function appendGroupJidToTextarea(selectEl, textareaEl, afterCb) {
  const jid = selectEl?.value;
  if (!jid) {
    showToast('Pilih grup WhatsApp pada dropdown dahulu', 'warn');
    return;
  }
  const existing = textareaEl.value.trim();
  if (existing.includes(jid)) {
    showToast('Grup tersebut sudah ada di daftar target', 'info');
    return;
  }
  const label = selectEl.options[selectEl.selectedIndex]?.textContent || 'Grup WA';
  const cleanLabel = label.replace(/,/g, ' ');
  const header = existing ? '' : 'nomor,nama,keterangan\n';
  textareaEl.value = `${existing ? `${existing}\n` : header}${jid},${cleanLabel},Grup WA`;
  if (afterCb) afterCb();
  showToast('ID grup ditambahkan ke target', 'success');
}
