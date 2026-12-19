import { state } from './state.js';
import {
  animatePanelEntrance,
  byId,
  closeModal,
  createRequestTracker,
  getMsgStatusBadgeClass,
  initPaginationBar,
  openConfirmModal,
  openModal,
  readFilesIntoMediaSlot,
  refreshIcons,
  setTabActive,
  showToast,
  syncPaginationBar,
} from './ui.js';
import { apiFetch, downloadAuthorizedFile } from './api.js';
import { loadSessions, updateInboxSessionSelectUnread } from './sessions.js';
import { syncDashboardHash, updateAuthChrome } from './router.js';
import { openInteractiveMapPicker } from './map-picker.js';
import { bindLocationPickerGroup, bindPollBuilder, openVcardContactPicker } from './rich-composer.js';

const { escapeHtml, formatStatusLabel, formatTime, formatWaitDuration, debounce, canonicalPeerKeyClient, promptDialogValue } = window.GwUtils;

const historyTracker = createRequestTracker();
const historyThreadTracker = createRequestTracker();
const apiLogsTracker = createRequestTracker();
const inboxListTracker = createRequestTracker();
const inboxThreadTracker = createRequestTracker();
let pendingBubbleAnimateId = null;
let unreadSummaryInFlight = null;
let lastUnreadSummaryAt = 0;
let lastUnreadAuthKey = '';
let totalMessageSyncTimer = null;
let inboxTypingStopTimer = null;
let lastInboxTypingEmitAt = 0;
let activeVoiceRecorder = null;
let activeVoiceStream = null;
let activeVoiceTimer = null;
let activeVoiceCancelled = false;
let inboxNotesForceOpen = false;
let inboxSlashIndex = 0;
let inboxActiveProfileWaBlocked = false;
let inboxMentionIndex = 0;

function getInboxDraftKey(sid, peer) {
  return `wa_gw_inbox_draft_${sid}_${canonicalPeerKeyClient(peer) || peer}`;
}

function saveInboxDraft(sid, peer, text) {
  if (!sid || !peer) return;
  try {
    const key = getInboxDraftKey(sid, peer);
    if (text && text.trim()) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
  } catch {}
}

function loadInboxDraft(sid, peer) {
  if (!sid || !peer) return '';
  try {
    return localStorage.getItem(getInboxDraftKey(sid, peer)) || '';
  } catch {
    return '';
  }
}

function clearInboxDraft(sid, peer) {
  if (!sid || !peer) return;
  try {
    localStorage.removeItem(getInboxDraftKey(sid, peer));
  } catch {}
}

function playInboxChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const playTone = (freq, startOffset, duration) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + startOffset);
      gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.08, ctx.currentTime + startOffset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + startOffset);
      osc.stop(ctx.currentTime + startOffset + duration);
    };
    playTone(587.33, 0, 0.14);
    playTone(880, 0.12, 0.22);
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch {}
}

function syncInboxBulkBarUi() {
  const bar = byId('inboxBulkBar');
  const toggleBtn = byId('btnToggleInboxBulk');
  const countEl = byId('inboxBulkCountLabel');
  const delBtn = byId('btnInboxBulkDelete');
  const sid = byId('inboxSessionSelect')?.value || null;
  const on = Boolean(state.inboxBulkMode);
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    toggleBtn.classList.toggle('is-active', on);
  }
  if (delBtn) delBtn.classList.toggle('hidden', !canDeleteSessionHistory(sid));
  if (bar) {
    bar.classList.toggle('hidden', !on);
    if (on) refreshIcons(bar);
  }
  if (countEl) countEl.textContent = `${state.inboxSelectedPeers?.size || 0} dipilih`;
}

function getPresenceKey(sid, peer) {
  return `${sid}::${canonicalPeerKeyClient(peer) || peer}`;
}

function emitInboxViewing(sid, peer, active = true) {
  if (!state.socket || !sid || !peer) return;
  try {
    state.socket.emit('inbox:viewing', { session_id: sid, peer, active });
  } catch {}
}

function emitInboxTyping(sid, peer, typing = true) {
  if (!state.socket || !sid || !peer) return;
  try {
    state.socket.emit('inbox:typing', { session_id: sid, peer, typing });
  } catch {}
}

function renderInboxPresenceBanner() {
  const banner = byId('inboxPresenceBanner');
  if (!banner) return;
  const conv = state.inboxActiveConv;
  if (!conv || !conv.session_id || !conv.peer) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const key = getPresenceKey(conv.session_id, conv.peer);
  const peersMap = state.inboxPresenceMap.get(key);
  if (!(peersMap instanceof Map) || peersMap.size === 0) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const now = Date.now();
  const selfUserId = state.currentUser?.id ? Number(state.currentUser.id) : null;
  const others = [];
  for (const [actorKey, info] of peersMap.entries()) {
    if (!info || info.state === 'left' || now - Number(info.ts || 0) > 35000) {
      peersMap.delete(actorKey);
      continue;
    }
    if (selfUserId && info.userId && Number(info.userId) === selfUserId) continue;
    others.push(info);
  }
  if (others.length === 0) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const typingUsers = others.filter((o) => o.typing || o.state === 'typing');
  const label =
    typingUsers.length > 0
      ? `${typingUsers.map((o) => escapeHtml(o.fullName || o.username || 'Operator')).join(', ')} sedang mengetik balasan...`
      : `${others.map((o) => escapeHtml(o.fullName || o.username || 'Operator')).join(', ')} juga membuka obrolan ini`;
  banner.innerHTML = `<span class="w-2 h-2 rounded-full ${typingUsers.length > 0 ? 'bg-amber-500 animate-pulse' : 'bg-sky-500'} shrink-0" aria-hidden="true"></span><span>${label}</span>`;
  banner.classList.remove('hidden');
}

export function handleInboxPresenceEvent(payload) {
  if (!payload || !payload.session_id || !payload.peer) return;
  const key = getPresenceKey(payload.session_id, payload.peer);
  if (!state.inboxPresenceMap.has(key)) {
    state.inboxPresenceMap.set(key, new Map());
  }
  const peersMap = state.inboxPresenceMap.get(key);
  const actorKey = String(payload.actorKey || payload.userId || payload.username || 'unknown');
  if (payload.state === 'left' || payload.state === 'idle') {
    peersMap.delete(actorKey);
  } else {
    peersMap.set(actorKey, { ...payload, ts: Number(payload.ts || Date.now()) });
  }
  renderInboxPresenceBanner();
}

export function handleInboxMetaUpdatedEvent(meta) {
  if (!meta || !meta.session_id || !meta.peer_key) return;
  const normPeer = meta.peer_key;
  const patchConv = (c) => ({
    ...c,
    assignedUserId: meta.assigned_user_id ?? null,
    assignedUsername: meta.assigned_username || null,
    assignedFullName: meta.assigned_full_name || null,
    ticketStatus: meta.ticket_status || 'open',
    isArchived: Boolean(meta.is_archived),
    isMuted: Boolean(meta.is_muted),
  });
  const listIdx = state.inboxConversations.findIndex(
    (c) => c.session_id === meta.session_id && (canonicalPeerKeyClient(c.peer) || c.peer) === normPeer
  );
  if (listIdx !== -1) {
    state.inboxConversations[listIdx] = patchConv(state.inboxConversations[listIdx]);
    renderInboxConversations();
  }
  if (
    state.inboxActiveConv &&
    state.inboxActiveConv.session_id === meta.session_id &&
    (canonicalPeerKeyClient(state.inboxActiveConv.peer) || state.inboxActiveConv.peer) === normPeer
  ) {
    state.inboxActiveConv = patchConv(state.inboxActiveConv);
    renderInboxPeerHeader(state.inboxActiveConv);
  }
}

export function handleInboxNoteEvent(kind, payload) {
  const conv = state.inboxActiveConv;
  if (!conv || !payload) return;
  const convPeer = canonicalPeerKeyClient(conv.peer) || conv.peer;
  const payloadPeer = canonicalPeerKeyClient(payload.peer_key || payload.peer) || payload.peer_key;
  if (conv.session_id !== payload.session_id || convPeer !== payloadPeer) return;

  if (kind === 'added' && payload.id) {
    if (!state.inboxNotes.some((n) => Number(n.id) === Number(payload.id))) {
      state.inboxNotes.push(payload);
    }
  } else if (kind === 'deleted' && payload.id) {
    state.inboxNotes = state.inboxNotes.filter((n) => Number(n.id) !== Number(payload.id));
  }
  renderInboxNotesPanel();
  renderInboxPeerHeader(conv);
}

function renderInboxNotesPanel() {
  const panel = byId('inboxNotesPanel');
  const list = byId('inboxNotesList');
  if (!panel || !list) return;
  const hasConv = Boolean(state.inboxActiveConv);
  const notes = Array.isArray(state.inboxNotes) ? state.inboxNotes : [];
  if (!hasConv || (!inboxNotesForceOpen && notes.length === 0)) {
    panel.classList.add('hidden');
  } else {
    panel.classList.remove('hidden');
  }
  if (notes.length === 0) {
    list.innerHTML = '<p class="text-[11px] app-text-muted">Belum ada catatan internal tim.</p>';
    return;
  }
  list.innerHTML = notes
    .map(
      (n) => `
      <div class="rounded-lg border border-amber-500/30 bg-[var(--bg-surface)] px-2.5 py-1.5 flex items-start justify-between gap-2">
        <div class="min-w-0">
          <p class="text-[11px] font-bold text-amber-700 dark:text-amber-300">${escapeHtml(n.author_full_name || n.author_name || 'Operator')} <span class="font-mono font-normal app-text-muted">${escapeHtml(formatTime(n.created_at))}</span></p>
          <p class="text-xs app-text-primary break-words">${escapeHtml(n.content)}</p>
        </div>
        <button type="button" data-delete-note="${n.id}" aria-label="Hapus catatan" class="text-[11px] text-[var(--danger-text)] hover:underline shrink-0">Hapus</button>
      </div>`
    )
    .join('');
}

async function ensureInboxAgents(sessionId) {
  if (!sessionId) {
    state.inboxAgents = [];
    return [];
  }
  try {
    const res = await apiFetch(`/api/messages/inbox/agents?session_id=${encodeURIComponent(sessionId)}`);
    state.inboxAgents = Array.isArray(res.data) ? res.data : [];
  } catch {
    state.inboxAgents = [];
  }
  return state.inboxAgents;
}

function syncInboxMobilePane() {
  const listPane = byId('inboxListPane');
  const threadPane = byId('inboxThreadPane');
  if (!listPane || !threadPane) return;
  if (state.inboxMobileThreadOpen) {
    listPane.classList.add('hidden', 'lg:flex');
    threadPane.classList.remove('hidden');
    threadPane.classList.add('flex');
  } else {
    listPane.classList.remove('hidden');
    threadPane.classList.add('hidden', 'lg:flex');
  }
}

export function renderQueueControls() {
  const grid = byId('queueControlsGrid');
  if (!grid) return;
  if (state.sessions.length === 0) {
    grid.innerHTML = '<p class="text-xs app-text-muted">Belum ada sesi untuk dikelola antreannya.</p>';
    return;
  }

  grid.innerHTML = state.sessions
    .map((s) => {
      const q = s.queue || { waiting: 0, active: 0, completed: 0, failed: 0, paused: false };
      return `
        <div class="app-subcard p-3.5 space-y-3 text-xs">
          <div class="flex items-center justify-between gap-2">
            <span class="font-bold app-text-primary truncate">${escapeHtml(s.account_name)} <span class="font-mono font-normal app-text-muted">(${escapeHtml(s.session_id)})</span></span>
            <span class="app-badge ${q.paused ? 'app-badge-amber' : 'app-badge-emerald'} shrink-0">${q.paused ? 'Dijeda' : 'Aktif'}</span>
          </div>
          <div class="grid grid-cols-4 gap-1.5">
            <div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-center">
              <div class="font-mono font-bold text-sm tabular-nums app-text-primary">${Number(q.waiting || 0)}</div>
              <div class="text-[11px] app-text-muted">Menunggu</div>
            </div>
            <div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-center">
              <div class="font-mono font-bold text-sm tabular-nums text-[var(--brand-surface-text)]">${Number(q.active || 0)}</div>
              <div class="text-[11px] app-text-muted">Proses</div>
            </div>
            <div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-center">
              <div class="font-mono font-bold text-sm tabular-nums app-text-primary">${Number(q.completed || 0)}</div>
              <div class="text-[11px] app-text-muted">Selesai</div>
            </div>
            <div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-center">
              <div class="font-mono font-bold text-sm tabular-nums ${Number(q.failed || 0) > 0 ? 'text-[var(--danger-text)]' : 'app-text-primary'}">${Number(q.failed || 0)}</div>
              <div class="text-[11px] app-text-muted">Gagal</div>
            </div>
          </div>
          <div class="flex flex-wrap gap-2">
            ${
              q.paused
                ? `<button type="button" data-queue-action="resume" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-primary"><i data-lucide="play" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Lanjutkan</span></button>`
                : `<button type="button" data-queue-action="pause" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-amber"><i data-lucide="pause" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Jeda</span></button>`
            }
            <button type="button" data-queue-inspect="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="eye" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Lihat Pekerjaan</span></button>
            <button type="button" data-queue-action="drain" data-id="${escapeHtml(s.session_id)}" class="app-btn app-btn-xs app-btn-danger"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Kosongkan Antrean</span></button>
          </div>
        </div>
      `;
    })
    .join('');
  refreshIcons(grid);
}

export async function loadQueueControls() {
  await loadSessions({ silent: true });
  renderQueueControls();
}

function getRowMediaList(row) {
  if (!row) return [];
  if (Array.isArray(row.media_items) && row.media_items.length > 0) {
    return row.media_items;
  }
  if (row.media_url) {
    return [{ url: row.media_url, mimetype: row.media_mime || null, filename: row.media_filename || null }];
  }
  return [];
}

function isLocalMediaMissing(row, item, idx) {
  const cacheKey = `${row?.id}:${idx}`;
  if (state.missingMediaKeys instanceof Set && state.missingMediaKeys.has(cacheKey)) {
    return true;
  }
  if (item && typeof item === 'object' && item.available !== undefined) {
    return item.available === false;
  }
  return row?.media_available === false;
}

function markMediaMissingInDom(cacheKey) {
  const key = String(cacheKey || '').trim();
  if (!key) return;
  if (state.missingMediaKeys instanceof Set) {
    state.missingMediaKeys.add(key);
  }
  const [logId, mediaIdx] = key.split(':');
  const escapedKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(key) : key;
  document.querySelectorAll(`[data-media-missing="${escapedKey}"]`).forEach((el) => {
    el.classList.remove('hidden');
  });
  document.querySelectorAll(`[data-media-actions="${escapedKey}"]`).forEach((el) => {
    el.classList.add('hidden');
  });
  if (logId) {
    const safeId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(logId) : logId;
    const safeIdx =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(mediaIdx || '0') : mediaIdx || '0';
    document
      .querySelectorAll(`[data-media-log-id="${safeId}"][data-media-index="${safeIdx}"]`)
      .forEach((mediaEl) => {
        mediaEl.classList.add('hidden');
        mediaEl.removeAttribute('src');
        mediaEl.dataset.loaded = '1';
      });
  }
}

function extractFilenameFromUrlClient(rawUrl) {
  const str = String(rawUrl || '').trim();
  if (!str || str.startsWith('local://')) return '';
  try {
    const parsed = new URL(str);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    let pathname = parsed.pathname || '';
    try {
      pathname = decodeURIComponent(pathname);
    } catch {}
    const seg = pathname.split('/').filter(Boolean).pop() || '';
    if (!seg || !/\.[a-z0-9]{1,10}$/i.test(seg)) return '';
    if (/\.(?:php|asp|aspx|jsp|cgi|html?)$/i.test(seg)) return '';
    return seg;
  } catch {
    return '';
  }
}

function formatMediaPlaceholderLabel(rawText, itemList = [], fallbackFilename = '') {
  const raw = String(rawText || '').trim();
  const match = raw.match(/^\[(?:(\d+)\s+)?Media:\s*(https?:\/\/[^\]]+)\]$/i);
  if (!match) return raw;
  const countPrefix = match[1] ? `${match[1]} ` : '';
  const firstItem = Array.isArray(itemList) && itemList.length > 0 ? itemList[0] : null;
  const cleanName =
    firstItem?.filename ||
    fallbackFilename ||
    extractFilenameFromUrlClient(match[2]) ||
    extractFilenameFromUrlClient(firstItem?.sourceUrl) ||
    'lampiran';
  return `[${countPrefix}Media: ${cleanName}]`;
}

async function downloadLogMediaAttachment(logId, mediaIdx = '0', defaultFilename = 'lampiran') {
  const idxStr = String(mediaIdx ?? '0');
  const cacheKey = `${logId}:${idxStr}`;
  if (state.missingMediaKeys instanceof Set && state.missingMediaKeys.has(cacheKey)) {
    markMediaMissingInDom(cacheKey);
    showToast('File media sudah kedaluwarsa atau dihapus dari server', 'warn');
    return;
  }
  const result = await downloadAuthorizedFile(
    `/api/messages/media/${encodeURIComponent(logId)}?index=${encodeURIComponent(idxStr)}&download=1`,
    defaultFilename
  );
  if (result && !result.ok && (result.status === 404 || result.status === 410)) {
    markMediaMissingInDom(cacheKey);
  }
}

function renderMediaListMarkup(row, items, { compact = false } = {}) {
  if (!items || items.length === 0) return '';
  const blocks = items
    .map((item, idx) => {
      const url = String(item.url || '');
      const mime = String(item.mimetype || '').toLowerCase();
      const isLocal = url.startsWith('local://');
      const isHttp = /^https?:\/\//i.test(url);
      if (!isLocal && !isHttp) return '';

      const resolvedDisplayName =
        item.filename ||
        extractFilenameFromUrlClient(url) ||
        extractFilenameFromUrlClient(item.sourceUrl) ||
        `lampiran-${row.id ?? 'media'}-${idx + 1}`;
      const safeName = escapeHtml(resolvedDisplayName);

      if (row.id != null) {
        const cacheKey = `${row.id}:${idx}`;
        const isMissing = isLocalMediaMissing(row, item, idx);
        if (isMissing) {
          return `
            <div data-media-wrap="${cacheKey}" class="space-y-1.5 ${idx > 0 ? 'pt-1.5 border-t border-current/15' : 'pt-0.5'}">
              <p data-media-missing="${cacheKey}" class="text-[11px] font-mono opacity-80 italic">File media sudah kedaluwarsa atau dihapus dari server.</p>
            </div>
          `;
        }
        const isImg = mime.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(resolvedDisplayName);
        const isAudio = mime.startsWith('audio/') || /\.(?:mp3|ogg|m4a|aac|amr|wav|opus)$/i.test(resolvedDisplayName);
        const isVideo = mime.startsWith('video/') || /\.(?:mp4|3gp|mov|webm)$/i.test(resolvedDisplayName);
        const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(resolvedDisplayName);
        return `
          <div data-media-wrap="${cacheKey}" class="space-y-1.5 ${idx > 0 ? 'pt-1.5 border-t border-current/15' : 'pt-0.5'}">
            ${isLocal && isImg ? `<img data-media-log-id="${row.id}" data-media-index="${idx}" alt="${safeName}" class="hidden ${compact ? 'max-h-40' : 'max-h-48'} max-w-full rounded-lg border border-black/10 object-contain" />` : ''}
            ${isLocal && isAudio ? `<audio controls preload="metadata" data-media-log-id="${row.id}" data-media-index="${idx}" data-media-tag="audio" class="hidden w-full max-w-xs"></audio>` : ''}
            ${isLocal && isVideo ? `<video controls preload="metadata" data-media-log-id="${row.id}" data-media-index="${idx}" data-media-tag="video" class="hidden ${compact ? 'max-h-40' : 'max-h-56'} max-w-full rounded-lg border border-black/10"></video>` : ''}
            <p data-media-missing="${cacheKey}" class="hidden text-[11px] font-mono opacity-80 italic">File media sudah kedaluwarsa atau dihapus dari server.</p>
            <div class="flex flex-wrap items-center gap-1.5" data-media-actions="${cacheKey}">
              ${
                isPdf
                  ? `<button type="button" data-preview-pdf="${row.id}" data-media-index="${idx}" class="min-h-[36px] px-2.5 py-1 rounded-lg border border-current/35 bg-current/5 hover:bg-current/10 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"><i data-lucide="eye" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Pratinjau PDF</span></button>`
                  : ''
              }
              <button type="button" data-download-media="${row.id}" data-media-index="${idx}" data-media-filename="${safeName}" class="min-h-[36px] px-2.5 py-1 rounded-lg border border-current/35 bg-current/5 hover:bg-current/10 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"><i data-lucide="download" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Unduh ${safeName}</span></button>
            </div>
          </div>
        `;
      }
      if (isHttp) {
        return `<div class="${idx > 0 ? 'pt-1' : ''}"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="underline text-xs font-mono break-all">${safeName}</a></div>`;
      }
      return '';
    })
    .join('');
  return blocks;
}

async function openPdfPreviewTab(logId, mediaIdx = '0') {
  try {
    const cacheKey = `${logId}:${mediaIdx}`;
    if (state.missingMediaKeys instanceof Set && state.missingMediaKeys.has(cacheKey)) {
      markMediaMissingInDom(cacheKey);
      showToast('File media sudah kedaluwarsa atau dihapus dari server', 'warn');
      return;
    }
    let objUrl = state.mediaObjectUrls.get(cacheKey);
    if (!objUrl) {
      const res = await fetch(
        `/api/messages/media/${encodeURIComponent(logId)}?index=${encodeURIComponent(mediaIdx)}`,
        {
          headers: state.apiKey ? { 'X-API-Key': state.apiKey } : {},
          credentials: 'same-origin',
        }
      );
      if (!res.ok) {
        let serverErr = '';
        try {
          const ct = res.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const payload = await res.json();
            serverErr = String(payload?.error || payload?.message || '').trim();
          }
        } catch {}
        if (res.status === 404 || res.status === 410) {
          markMediaMissingInDom(cacheKey);
        }
        throw new Error(
          serverErr ||
            (res.status === 404 || res.status === 410
              ? 'File media sudah kedaluwarsa atau dihapus dari server'
              : 'Gagal membuka pratinjau file')
        );
      }
      const rawBlob = await res.blob();
      const pdfBlob =
        rawBlob.type && rawBlob.type !== 'application/octet-stream'
          ? rawBlob
          : new Blob([rawBlob], { type: 'application/pdf' });
      objUrl = URL.createObjectURL(pdfBlob);
      state.mediaObjectUrls.set(cacheKey, objUrl);
    }
    const opened = window.open(objUrl, '_blank', 'noopener,noreferrer');
    if (!opened) {
      if (window.Swal && typeof window.Swal.fire === 'function') {
        const res = await window.Swal.fire({
          title: 'Pratinjau PDF Siap',
          html: `<p class="text-xs mb-3">Browser memblokir popup otomatis. Klik tombol di bawah untuk membuka PDF atau mengunduhnya:</p><a href="${escapeHtml(objUrl)}" target="_blank" rel="noopener noreferrer" class="app-btn app-btn-sm app-btn-primary inline-flex items-center justify-center">Buka PDF di Tab Baru</a>`,
          showCancelButton: true,
          showConfirmButton: true,
          confirmButtonText: 'Unduh PDF',
          cancelButtonText: 'Tutup',
        });
        if (res?.isConfirmed) {
          await downloadLogMediaAttachment(logId, mediaIdx, 'dokumen.pdf');
        }
      } else {
        showToast('Popup diblokir browser; mengunduh file PDF...', 'info');
        await downloadLogMediaAttachment(logId, mediaIdx, 'dokumen.pdf');
      }
    }
  } catch (err) {
    showToast(err.message || 'Gagal membuka pratinjau PDF', 'error');
  }
}

function openMessageDetailModal(logId) {
  const row =
    state.historyRows.find((r) => String(r.id) === String(logId)) ||
    state.historyThread.find((r) => String(r.id) === String(logId));
  if (!row) return;

  const titleEl = byId('messageDetailTitle');
  const bodyEl = byId('messageDetailBody');
  const retryBtn = byId('btnModalRetryMessage');

  if (titleEl) {
    titleEl.textContent = `Detail Pesan Keluar #${row.id}`;
  }

  const badgeCls = getMsgStatusBadgeClass(row.status);
  const mediaList = getRowMediaList(row);
  const mediaDesc =
    mediaList.length > 0
      ? mediaList
          .map((it, i) => {
            const label = it.filename || extractFilenameFromUrlClient(it.url) || it.mimetype || 'Media';
            const srcNote = it.sourceUrl ? ` | Sumber: ${it.sourceUrl}` : '';
            return `${i + 1}. ${label} (${it.url}${srcNote})`;
          })
          .join(' | ')
      : '-';

  if (bodyEl) {
    const mediaHtml = mediaList.length > 0 ? renderMediaListMarkup(row, mediaList, { compact: true }) : '';
    bodyEl.innerHTML = `
      <dl class="app-subcard p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
        <div>
          <dt class="app-text-muted">Akun / Sesi</dt>
          <dd class="font-mono font-semibold app-text-primary mt-0.5">${escapeHtml(row.session_id)}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Status Pengiriman</dt>
          <dd class="mt-0.5"><span class="${badgeCls}">${escapeHtml(formatStatusLabel(row.status))}</span></dd>
        </div>
        <div>
          <dt class="app-text-muted">Nomor Tujuan</dt>
          <dd class="font-mono app-text-primary mt-0.5 break-all">${escapeHtml(row.target_number)}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Waktu Tercatat</dt>
          <dd class="font-mono app-text-secondary mt-0.5 tabular-nums">${escapeHtml(formatTime(row.created_at))}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Tipe &amp; Pemicu</dt>
          <dd class="font-mono app-text-secondary mt-0.5">${escapeHtml(row.message_type || 'text')}${row.triggered_by ? ` | ${escapeHtml(row.triggered_by)}` : ''}${row.source_channel ? ` (${escapeHtml(row.source_channel)})` : ''}</dd>
        </div>
        ${
          row.api_key_prefix
            ? `<div>
                 <dt class="app-text-muted">Kunci API Pemanggil</dt>
                 <dd class="font-mono app-text-primary mt-0.5">${escapeHtml(row.api_key_prefix)}</dd>
               </div>`
            : ''
        }
        <div>
          <dt class="app-text-muted">Lampiran (${mediaList.length})</dt>
          <dd class="font-mono app-text-secondary mt-0.5 break-all">${escapeHtml(mediaDesc)}</dd>
        </div>
      </dl>
      ${mediaHtml ? `<div class="app-subcard p-3 space-y-2">${mediaHtml}</div>` : ''}
      <div class="space-y-1.5">
        <p class="text-xs font-semibold app-text-secondary">Isi Pesan Lengkap</p>
        <div class="app-subcard p-3.5 text-xs sm:text-sm app-text-primary whitespace-pre-wrap break-words leading-relaxed max-h-60 overflow-y-auto app-scroll-thin">${escapeHtml(row.content || '-')}</div>
      </div>
      ${
        row.error_message
          ? `<div class="app-alert-danger p-3 text-xs font-medium break-words">Error: ${escapeHtml(row.error_message)}</div>`
          : ''
      }
    `;
    if (mediaHtml) {
      hydrateLocalMediaElements(bodyEl);
      bodyEl.querySelectorAll('button[data-preview-pdf]').forEach((btn) => {
        btn.addEventListener('click', () => openPdfPreviewTab(btn.dataset.previewPdf, btn.dataset.mediaIndex || '0'));
      });
      bodyEl.querySelectorAll('button[data-download-media]').forEach((btn) => {
        btn.addEventListener('click', () => {
          downloadLogMediaAttachment(
            btn.dataset.downloadMedia,
            btn.dataset.mediaIndex || '0',
            btn.dataset.mediaFilename || 'lampiran'
          );
        });
      });
    }
  }

  const cancelBtn = byId('btnModalCancelMessage');
  if (cancelBtn) {
    const canCancel = row.direction === 'outbound' && row.status === 'queued';
    cancelBtn.classList.toggle('hidden', !canCancel);
    cancelBtn.dataset.cancelLog = canCancel ? String(row.id) : '';
  }

  const deleteBtn = byId('btnModalDeleteMessage');
  if (deleteBtn) {
    const isQueuedOrProc = ['queued', 'processing'].includes(String(row.status || '').toLowerCase());
    const canDel = !isQueuedOrProc && canDeleteSessionHistory(row.session_id);
    deleteBtn.classList.toggle('hidden', !canDel);
    deleteBtn.dataset.deleteLog = canDel ? String(row.id) : '';
  }

  if (retryBtn) {
    const canRetry = row.direction === 'outbound' && row.status === 'failed';
    retryBtn.classList.toggle('hidden', !canRetry);
    retryBtn.dataset.retryLog = canRetry ? String(row.id) : '';
  }

  openModal('messageDetailModal');
}

function canDeleteSessionHistory(sessionId = null) {
  if (!state.authType) return false;
  if (state.role === 'admin' || state.role === 'master' || state.authType === 'apikey') {
    return true;
  }
  const sessions = Array.isArray(state.sessions) ? state.sessions : [];
  if (sessionId) {
    const match = sessions.find((s) => s.session_id === sessionId);
    if (!match) return false;
    return ['owner', 'operator'].includes(String(match.my_permission || match.permission || '').toLowerCase());
  }
  return sessions.some((s) => ['owner', 'operator'].includes(String(s.my_permission || s.permission || '').toLowerCase()));
}

function getSelectedFailedIdsFromHistory() {
  const rowMap = new Map(state.historyRows.map((r) => [Number(r.id), r]));
  const out = [];
  for (const id of state.historySelectedIds) {
    const row = rowMap.get(Number(id));
    if (row && row.direction === 'outbound' && row.status === 'failed') {
      out.push(Number(id));
    }
  }
  return out;
}

function syncHistoryFailedSelectionToolbar() {
  const isFlat = state.historyViewMode === 'flat';
  const deletableVisibleIds = state.historyRows
    .filter((r) => !['queued', 'processing'].includes(String(r.status || '').toLowerCase()))
    .map((r) => Number(r.id));
  const selectedIds = state.historySelectedIds instanceof Set ? state.historySelectedIds : new Set();
  const visibleSelectedFailed = getSelectedFailedIdsFromHistory();
  state.historySelectedFailedIds = new Set(visibleSelectedFailed);

  const count = selectedIds.size;
  const failedCount = visibleSelectedFailed.length;
  const countEl = byId('selectedHistoryFailedCount');
  const bulkBtn = byId('btnBulkRetryHistory');
  const delCountEl = byId('selectedHistoryDeleteCount');
  const bulkDelBtn = byId('btnBulkDeleteHistory');
  const filteredDelBtn = byId('btnDeleteFilteredHistory');
  const selectAllEl = byId('checkSelectAllHistoryFailed');
  const canDeleteAny = canDeleteSessionHistory(byId('histSessionSelect')?.value || null);

  if (countEl) countEl.textContent = String(failedCount);
  if (bulkBtn) bulkBtn.classList.toggle('hidden', !isFlat || failedCount === 0);
  if (delCountEl) delCountEl.textContent = String(count);
  if (bulkDelBtn) bulkDelBtn.classList.toggle('hidden', !isFlat || count === 0 || !canDeleteAny);
  if (filteredDelBtn) filteredDelBtn.classList.toggle('hidden', !canDeleteAny);
  if (selectAllEl) {
    selectAllEl.disabled = deletableVisibleIds.length === 0;
    selectAllEl.checked =
      deletableVisibleIds.length > 0 && deletableVisibleIds.every((id) => selectedIds.has(id));
  }
}

function getHistoryOriginBadgeHtml(row) {
  const src = String(row?.source_channel || '').trim().toLowerCase();
  const trig = String(row?.triggered_by || '').trim().toLowerCase();
  if (src === 'api' || trig.startsWith('apikey:') || trig === 'master') {
    return '<span class="app-badge app-badge-sky text-[11px]">API</span>';
  }
  if (
    src === 'automation' ||
    trig.startsWith('schedule:') ||
    trig.startsWith('campaign:') ||
    trig.startsWith('autoreply:') ||
    trig.startsWith('flow:') ||
    ['auto_reply', 'auto_optout', 'auto_resubscribe', 'call_auto_reply', 'ai_fallback', 'forward'].includes(trig)
  ) {
    return '<span class="app-badge app-badge-amber text-[11px]">Otomasi</span>';
  }
  return '<span class="app-badge app-badge-neutral text-[11px]">Dashboard</span>';
}

function getHistoryFilterParams() {
  return {
    q: byId('histQueryInput')?.value.trim() || '',
    session_id: byId('histSessionSelect')?.value || '',
    source: byId('histSourceSelect')?.value || '',
    status: byId('histStatusSelect')?.value || '',
    direction: byId('histDirectionSelect')?.value || 'outbound',
    dateFrom: byId('histDateFrom')?.value || '',
    dateTo: byId('histDateTo')?.value || '',
    groupScope: byId('histGroupScopeSelect')?.value || state.historyGroupScope || 'session_peer',
  };
}

function buildHistoryGroupKey(groupScope, sessionId, peerKey) {
  const cleanPeer = canonicalPeerKeyClient(peerKey) || String(peerKey || '').trim();
  if (groupScope === 'peer') return `peer::${cleanPeer}`;
  return `sp::${String(sessionId || '')}::${cleanPeer}`;
}

function syncHistoryLayoutMode() {
  const isGrouped = state.historyViewMode !== 'flat';
  const btnGrouped = byId('btnHistoryModeGrouped');
  const btnFlat = byId('btnHistoryModeFlat');
  const scopeWrap = byId('histGroupScopeWrap');
  const listPane = byId('historyPeerListPane');
  const threadPane = byId('historyThreadPane');
  const bulkBtn = byId('btnBulkRetryHistory');
  const bulkDelBtn = byId('btnBulkDeleteHistory');
  const filteredDelBtn = byId('btnDeleteFilteredHistory');

  if (btnGrouped) {
    btnGrouped.setAttribute('aria-pressed', isGrouped ? 'true' : 'false');
    btnGrouped.classList.toggle('app-btn-primary', isGrouped);
    btnGrouped.classList.toggle('app-btn-ghost', !isGrouped);
  }
  if (btnFlat) {
    btnFlat.setAttribute('aria-pressed', isGrouped ? 'false' : 'true');
    btnFlat.classList.toggle('app-btn-primary', !isGrouped);
    btnFlat.classList.toggle('app-btn-ghost', isGrouped);
  }
  if (scopeWrap) {
    scopeWrap.classList.toggle('hidden', !isGrouped);
  }
  if (filteredDelBtn) {
    filteredDelBtn.classList.toggle('hidden', !canDeleteSessionHistory(byId('histSessionSelect')?.value || null));
  }
  if (isGrouped) {
    if (bulkBtn) bulkBtn.classList.add('hidden');
    if (bulkDelBtn) bulkDelBtn.classList.add('hidden');
  } else {
    syncHistoryFailedSelectionToolbar();
  }

  if (listPane) {
    listPane.classList.toggle('lg:col-span-5', isGrouped);
    listPane.classList.toggle('lg:col-span-12', !isGrouped);
  }
  if (!isGrouped) {
    if (listPane) listPane.classList.remove('hidden');
    if (threadPane) {
      threadPane.classList.add('hidden');
      threadPane.classList.remove('flex', 'lg:flex');
    }
    return;
  }

  if (!listPane || !threadPane) return;
  if (state.historyMobileThreadOpen && state.historyActiveGroup) {
    listPane.classList.add('hidden', 'lg:flex');
    threadPane.classList.remove('hidden');
    threadPane.classList.add('flex', 'lg:flex');
  } else {
    listPane.classList.remove('hidden');
    threadPane.classList.add('hidden', 'lg:flex');
    threadPane.classList.remove('flex');
  }
}

function formatGroupedPreviewSnippet(g) {
  if (g.last_is_revoked) return 'Pesan ditarik / dihapus';
  const raw = formatMediaPlaceholderLabel(
    String(g.last_content || '').trim(),
    g.last_media_items || [],
    g.last_media_filename || ''
  );
  if (raw) return raw.length > 90 ? `${raw.slice(0, 87)}...` : raw;
  const mediaCount = Number(g.last_media_count || 0);
  if (mediaCount > 0) return mediaCount > 1 ? `[${mediaCount} Lampiran Media]` : '[Lampiran Media]';
  return `[${g.last_message_type || 'pesan'}]`;
}

function syncHistoryScrollBottomBtn() {
  const container = byId('historyThreadContainer');
  const btn = byId('btnHistoryScrollBottom');
  if (!container || !btn) return;
  const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  btn.classList.toggle('hidden', state.historyThread.length === 0 || distFromBottom <= 140);
}

function buildClientSideGroupedFallback(rows = [], groupScope = 'session_peer') {
  const scope = groupScope === 'peer' ? 'peer' : 'session_peer';
  const groups = new Map();

  for (const r of rows || []) {
    const cleanPeer = canonicalPeerKeyClient(r.peer_key || r.target_number) || String(r.target_number || '-');
    const sid = String(r.session_id || '');
    const key = scope === 'peer' ? cleanPeer : `${sid}::${cleanPeer}`;
    let grp = groups.get(key);
    const mediaCount = getRowMediaList(r).length;

    if (!grp) {
      grp = {
        peer_key: cleanPeer,
        is_group: cleanPeer.endsWith('@g.us'),
        session_id: sid,
        session_count: 1,
        sessions: sid ? [sid] : [],
        display_name: '',
        is_opted_out: false,
        last_log_id: Number(r.id || 0),
        first_log_id: Number(r.id || 0),
        total_count: 0,
        inbound_count: 0,
        outbound_count: 0,
        failed_count: 0,
        queued_count: 0,
        delivered_count: 0,
        last_direction: r.direction,
        last_target_number: r.target_number,
        last_sender_jid: r.sender_jid || null,
        last_message_type: r.message_type || 'text',
        last_content: r.content || '',
        last_media_count: mediaCount,
        last_status: r.status,
        last_error_message: r.error_message || null,
        last_is_revoked: Boolean(r.is_revoked),
        last_at: r.created_at,
      };
      groups.set(key, grp);
    }

    grp.total_count += 1;
    if (r.direction === 'inbound') grp.inbound_count += 1;
    else grp.outbound_count += 1;
    if (r.status === 'failed') grp.failed_count += 1;
    if (r.status === 'queued' || r.status === 'processing') grp.queued_count += 1;
    if (r.direction === 'outbound' && ['sent', 'delivered', 'read', 'played'].includes(r.status)) {
      grp.delivered_count += 1;
    }
    if (sid && !grp.sessions.includes(sid)) {
      grp.sessions.push(sid);
      grp.session_count = grp.sessions.length;
    }

    const rowId = Number(r.id || 0);
    if (rowId > grp.last_log_id) {
      grp.last_log_id = rowId;
      grp.session_id = sid;
      grp.last_direction = r.direction;
      grp.last_target_number = r.target_number;
      grp.last_sender_jid = r.sender_jid || null;
      grp.last_message_type = r.message_type || 'text';
      grp.last_content = r.content || '';
      grp.last_media_count = mediaCount;
      grp.last_status = r.status;
      grp.last_error_message = r.error_message || null;
      grp.last_is_revoked = Boolean(r.is_revoked);
      grp.last_at = r.created_at;
    }
    if (rowId > 0 && (grp.first_log_id === 0 || rowId < grp.first_log_id)) {
      grp.first_log_id = rowId;
    }
  }

  return Array.from(groups.values()).sort((a, b) => Number(b.last_log_id || 0) - Number(a.last_log_id || 0));
}

function renderGroupedHistoryList() {
  syncHistoryLayoutMode();
  const p = state.historyGroupedPagination;
  syncPaginationBar(byId('historyPaginationBar'), p, state.historyGroupedRows.length, 'nomor kontak');

  const topLabel = byId('historyTotalLabel');
  if (topLabel) {
    if (p.total === 0) {
      topLabel.textContent = '0 nomor tujuan sesuai filter';
    } else {
      const start = (p.page - 1) * p.limit + 1;
      const end = start + Math.max(0, state.historyGroupedRows.length - 1);
      topLabel.textContent = `Menampilkan ${start}-${end} dari ${p.total} nomor tujuan`;
    }
  }

  const container = byId('historyTableContainer');
  if (!container) return;
  if (state.historyGroupedRows.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-8 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Tidak ada riwayat pesan keluar dari aplikasi/API yang cocok dengan filter.</p>';
    return;
  }

  const activeScope = state.historyGroupScope || 'session_peer';
  const activeKey = state.historyActiveGroup
    ? buildHistoryGroupKey(activeScope, state.historyActiveGroup.session_id, state.historyActiveGroup.peer_key)
    : '';

  const cardsHtml = state.historyGroupedRows
    .map((g) => {
      const rowKey = buildHistoryGroupKey(activeScope, g.session_id, g.peer_key);
      const isSelected = Boolean(activeKey) && activeKey === rowKey;
      const titleName = g.display_name || g.peer_key || '-';
      const showSubNumber = Boolean(g.display_name) && g.peer_key;
      const initial = String(titleName).trim().charAt(0).toUpperCase() || '?';
      const avatarInner = g.is_group
        ? '<i data-lucide="users" class="w-4 h-4"></i>'
        : escapeHtml(initial);
      const avatarTone = isSelected
        ? 'bg-[var(--brand-primary)] text-[var(--brand-ink)] border-[var(--brand-primary)]'
        : 'bg-[var(--bg-subtle)] text-[var(--text-primary)] border-[var(--border-subtle)]';
      const activeCls = isSelected
        ? 'border-[var(--brand-primary)] bg-[var(--brand-surface)] shadow-xs'
        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)]';

      const sessionLabel =
        activeScope === 'peer' && g.session_count > 1
          ? `${g.session_id} (+${g.session_count - 1})`
          : g.session_id || '-';
      const dirPrefix = 'Keluar: ';
      const preview = formatGroupedPreviewSnippet(g);
      const lastStatusBadge = getMsgStatusBadgeClass(g.last_status);

      const failedPill =
        g.failed_count > 0
          ? `<span class="app-badge app-badge-danger text-[11px] font-mono tabular-nums">${g.failed_count} gagal</span>`
          : '';
      const queuedPill =
        g.queued_count > 0
          ? `<span class="app-badge app-badge-amber text-[11px] font-mono tabular-nums">${g.queued_count} antre</span>`
          : '';

      const canDeleteCard = canDeleteSessionHistory(activeScope === 'peer' ? null : g.session_id);
      const deleteCardBtn = canDeleteCard
        ? `<div class="flex items-center pr-1.5 pl-1 shrink-0 border-l border-[var(--border-subtle)]/70">
             <button
               type="button"
               data-delete-group-peer="${escapeHtml(g.peer_key)}"
               data-delete-group-session="${escapeHtml(g.session_id || '')}"
               data-delete-group-name="${escapeHtml(titleName)}"
               title="Hapus riwayat chat ${escapeHtml(titleName)}"
               aria-label="Hapus riwayat chat ${escapeHtml(titleName)}"
               class="w-9 h-9 min-h-[36px] rounded-xl flex items-center justify-center app-text-muted hover:text-[var(--danger-text)] hover:bg-[var(--danger-surface)] transition-colors"
             >
               <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
             </button>
           </div>`
        : '';

      return `
        <div class="rounded-2xl border flex items-stretch overflow-hidden transition-colors ${activeCls}">
          <button
            type="button"
            data-history-group-peer="${escapeHtml(g.peer_key)}"
            data-history-group-session="${escapeHtml(g.session_id || '')}"
            class="flex-1 min-w-0 min-h-[44px] text-left p-3 text-xs flex items-start gap-2.5"
          >
            <span class="w-9 h-9 rounded-full border flex items-center justify-center font-mono font-bold text-xs shrink-0 ${avatarTone}" aria-hidden="true">${avatarInner}</span>
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <p class="font-bold app-text-primary truncate">${escapeHtml(titleName)}</p>
                  ${showSubNumber ? `<p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(g.peer_key)}</p>` : ''}
                </div>
                <span class="font-mono text-[11px] app-text-muted shrink-0 tabular-nums">${escapeHtml(formatTime(g.last_at))}</span>
              </div>
              <p class="truncate app-text-secondary">${escapeHtml(dirPrefix)}${escapeHtml(preview)}</p>
              <div class="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                <div class="flex flex-wrap items-center gap-1">
                  <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(sessionLabel)}</span>
                  <span class="font-mono text-[11px] app-text-muted tabular-nums">${Number(g.outbound_count || g.total_count || 0)} pesan keluar</span>
                </div>
                <div class="flex flex-wrap items-center gap-1">
                  ${failedPill}
                  ${queuedPill}
                  <span class="${lastStatusBadge} text-[11px]">${escapeHtml(formatStatusLabel(g.last_status))}</span>
                </div>
              </div>
            </div>
          </button>
          ${deleteCardBtn}
        </div>
      `;
    })
    .join('');

  const fallbackBanner = state.historyGroupedFallbackActive
    ? '<div class="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 mb-2">Backend berjalan belum memuat rute terbaru (/api/messages/logs/grouped). Menampilkan pengelompokan sementara halaman aktif; restart server backend agar pengelompokan penuh aktif.</div>'
    : '';
  container.innerHTML = `${fallbackBanner}<div class="space-y-2">${cardsHtml}</div>`;
  refreshIcons(container);
}

function renderHistoryThreadHeader() {
  const headerEl = byId('historyThreadHeader');
  if (!headerEl) return;
  const active = state.historyActiveGroup;
  if (!active) {
    headerEl.innerHTML =
      '<span class="text-xs app-text-muted">Klik salah satu nomor HP di daftar untuk menampilkan riwayat percakapan lengkap.</span>';
    return;
  }

  const meta = state.historyThreadMeta || {};
  const info = meta.peerInfo || {};
  const summary = meta.summary || {};
  const displayName = info.display_name || active.display_name || active.peer_key;
  const subPeer = displayName !== active.peer_key ? active.peer_key : '';
  const sessionLabel =
    state.historyGroupScope === 'peer' && Number(summary.sessionCount || 1) > 1
      ? `${summary.sessionCount} akun WA`
      : info.session_id || active.session_id || '-';
  const hasFiltersInForm = Boolean(
    byId('histQueryInput')?.value.trim() ||
      byId('histSourceSelect')?.value ||
      byId('histStatusSelect')?.value ||
      byId('histDateFrom')?.value ||
      byId('histDateTo')?.value
  );

  const filterToggleBtn = hasFiltersInForm
    ? `<button type="button" id="btnHistoryThreadToggleFilter" class="app-btn app-btn-xs ${meta.applyFilters ? 'app-btn-amber' : 'app-btn-secondary'} shrink-0" title="Beralih antara pesan sesuai filter audit dan seluruh percakapan">${meta.applyFilters ? `Sesuai Filter (${summary.matchedCount ?? state.historyThread.length})` : `Semua Pesan (${summary.totalCount ?? state.historyThread.length})`}</button>`
    : '';

  const inboxSessionId = info.session_id || active.session_id || '';
  const openInboxBtn = inboxSessionId
    ? `<button type="button" id="btnHistoryOpenInbox" class="app-btn app-btn-xs app-btn-secondary shrink-0"><i data-lucide="message-square" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Buka Live Inbox</span></button>`
    : '';
  const canDeletePeer = canDeleteSessionHistory(state.historyGroupScope === 'peer' ? null : inboxSessionId || null);
  const deletePeerBtn = canDeletePeer
    ? `<button type="button" id="btnHistoryDeletePeer" class="app-btn app-btn-xs app-btn-danger shrink-0" title="Hapus seluruh riwayat chat nomor ini"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Hapus Riwayat</span></button>`
    : '';

  headerEl.innerHTML = `
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
      <div class="min-w-0 space-y-0.5">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="font-bold text-xs sm:text-sm app-text-primary truncate">${escapeHtml(displayName)}</span>
          ${subPeer ? `<span class="font-mono text-[11px] app-text-muted">${escapeHtml(subPeer)}</span>` : ''}
          <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(sessionLabel)}</span>
          ${info.is_opted_out ? '<span class="app-badge app-badge-danger text-[11px]">Opt-Out</span>' : ''}
        </div>
        <p class="font-mono text-[11px] app-text-muted tabular-nums">
          Total ${Number(summary.outboundCount || summary.totalCount || state.historyThread.length)} pesan keluar (Aplikasi &amp; API)${Number(summary.failedCount || 0) > 0 ? ` | <span class="text-[var(--danger-text)] font-bold">${Number(summary.failedCount)} gagal</span>` : ''}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-1.5 shrink-0">
        ${filterToggleBtn}
        ${openInboxBtn}
        ${deletePeerBtn}
      </div>
    </div>
  `;
  refreshIcons(headerEl);
}

function renderHistoryThread({ scrollMode = 'bottom' } = {}) {
  const container = byId('historyThreadContainer');
  if (!container) return;

  if (!state.historyActiveGroup) {
    container.innerHTML = `
      <div class="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-4 py-10 space-y-2">
        <span class="w-11 h-11 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-center app-text-muted" aria-hidden="true">
          <i data-lucide="messages-square" class="w-5 h-5"></i>
        </span>
        <p class="text-xs sm:text-sm font-semibold app-text-primary">Belum ada nomor HP dipilih</p>
        <p class="text-xs app-text-muted max-w-sm">Pilih salah satu nomor pengirim atau penerima pada daftar di sebelah kiri untuk menampilkan riwayat percakapan lengkap.</p>
      </div>
    `;
    refreshIcons(container);
    syncHistoryScrollBottomBtn();
    return;
  }

  if (state.historyThread.length === 0) {
    const canShowAll = Boolean(state.historyThreadMeta?.applyFilters && state.historyThreadMeta?.summary?.totalCount > 0);
    container.innerHTML = `
      <div class="py-10 text-center space-y-2.5">
        <p class="text-xs app-text-muted">Tidak ada pesan pada nomor ini yang cocok dengan filter saat ini.</p>
        ${canShowAll ? '<button type="button" id="btnHistoryShowUnfiltered" class="app-btn app-btn-xs app-btn-secondary">Tampilkan Semua Chat Nomor Ini</button>' : ''}
      </div>
    `;
    syncHistoryScrollBottomBtn();
    return;
  }

  const prevScrollHeight = container.scrollHeight;
  const prevScrollTop = container.scrollTop;
  const showSessionBadge = state.historyGroupScope === 'peer' || Number(state.historyThreadMeta?.summary?.sessionCount || 1) > 1;

  const olderBtnHtml = state.historyThreadMeta?.hasMore
    ? `<div class="flex justify-center pb-1"><button type="button" id="btnHistoryLoadOlder" ${state.historyThreadMeta.loadingOlder ? 'disabled' : ''} class="app-btn app-btn-xs app-btn-secondary">${state.historyThreadMeta.loadingOlder ? 'Memuat pesan lama...' : 'Muat pesan lebih lama'}</button></div>`
    : '';

  const messagesHtml = state.historyThread
    .map((m) =>
      renderMessageBubbleHtml(m, {
        threadRows: state.historyThread,
        mode: 'history',
        showSessionBadge,
      })
    )
    .join('');

  container.innerHTML = olderBtnHtml + messagesHtml;
  hydrateLocalMediaElements(container);
  refreshIcons(container);

  if (scrollMode === 'preserve') {
    const delta = container.scrollHeight - prevScrollHeight;
    container.scrollTop = prevScrollTop + Math.max(0, delta);
  } else if (scrollMode === 'keep') {
    container.scrollTop = prevScrollTop;
  } else if (scrollMode === 'bottom') {
    container.scrollTop = container.scrollHeight;
  }
  syncHistoryScrollBottomBtn();
}

export async function openHistoryPeerThread(peerKey, sessionId = '', { keepApplyFilters = false, scrollMode = 'bottom' } = {}) {
  const cleanPeer = canonicalPeerKeyClient(peerKey) || String(peerKey || '').trim();
  if (!cleanPeer) return;
  const filters = getHistoryFilterParams();
  const scope = filters.groupScope === 'peer' ? 'peer' : 'session_peer';
  const matchedGroup =
    state.historyGroupedRows.find(
      (g) =>
        (canonicalPeerKeyClient(g.peer_key) || g.peer_key) === cleanPeer &&
        (scope === 'peer' || !sessionId || g.session_id === sessionId)
    ) || null;

  const targetSessionId =
    scope === 'peer'
      ? filters.session_id || ''
      : sessionId || matchedGroup?.session_id || filters.session_id || '';

  const nextApplyFilters = keepApplyFilters
    ? state.historyThreadMeta?.applyFilters !== false
    : true;

  state.historyActiveGroup = {
    peer_key: cleanPeer,
    session_id: targetSessionId || matchedGroup?.session_id || '',
    display_name: matchedGroup?.display_name || state.historyActiveGroup?.display_name || '',
  };
  state.historyMobileThreadOpen = true;
  state.historyThreadMeta = {
    ...(state.historyThreadMeta || {}),
    hasMore: false,
    oldestId: null,
    loadingOlder: false,
    applyFilters: nextApplyFilters,
  };

  renderGroupedHistoryList();
  renderHistoryThreadHeader();

  const container = byId('historyThreadContainer');
  if (container && scrollMode === 'bottom') {
    container.innerHTML = '<p class="text-xs app-text-muted py-8 text-center">Memuat riwayat percakapan...</p>';
  }

  const token = historyThreadTracker.next();
  const params = new URLSearchParams({
    peer: cleanPeer,
    groupScope: scope,
    limit: '60',
    applyFilters: nextApplyFilters ? 'true' : 'false',
  });
  if (targetSessionId) params.set('session_id', targetSessionId);
  if (nextApplyFilters) {
    if (filters.q) params.set('q', filters.q);
    if (filters.source) params.set('source', filters.source);
    if (filters.status) params.set('status', filters.status);
    if (filters.direction) params.set('direction', filters.direction);
    if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
    if (filters.dateTo) params.set('dateTo', filters.dateTo);
  }

  try {
    const res = await apiFetch(`/api/messages/logs/peer-thread?${params.toString()}`, {
      signal: historyThreadTracker.signal(),
    });
    if (!historyThreadTracker.isLatest(token)) return;
    state.historyGroupedFallbackActive = false;
    state.historyThread = Array.isArray(res.data) ? res.data : [];
    state.historyThreadMeta = {
      hasMore: Boolean(res.pagination?.hasMore),
      oldestId: res.pagination?.oldestId || state.historyThread[0]?.id || null,
      loadingOlder: false,
      applyFilters: res.summary?.applyFilters !== undefined ? Boolean(res.summary.applyFilters) : nextApplyFilters,
      summary: res.summary || null,
      peerInfo: res.peerInfo || null,
    };
    if (res.peerInfo) {
      state.historyActiveGroup = {
        ...state.historyActiveGroup,
        display_name: res.peerInfo.display_name || state.historyActiveGroup.display_name || '',
        session_id: res.peerInfo.session_id || state.historyActiveGroup.session_id || '',
      };
    }
    renderHistoryThreadHeader();
    renderHistoryThread({ scrollMode });
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !historyThreadTracker.isLatest(token)) return;
    if (err?.status === 404) {
      try {
        const legacyParams = new URLSearchParams({ page: '1', limit: '100' });
        if (targetSessionId) legacyParams.set('session_id', targetSessionId);
        const rawLookup = cleanPeer.includes('@') ? cleanPeer : cleanPeer.replace(/^62/, '');
        if (rawLookup) legacyParams.set('q', rawLookup);
        const legacyRes = await apiFetch(`/api/messages/logs?${legacyParams.toString()}`, {
          signal: historyThreadTracker.signal(),
        });
        if (!historyThreadTracker.isLatest(token)) return;
        const pool = [...(state.historyRows || []), ...(Array.isArray(legacyRes?.data) ? legacyRes.data : [])];
        const byIdMap = new Map();
        for (const r of pool) {
          const rPeer = canonicalPeerKeyClient(r.peer_key || r.target_number) || String(r.target_number || '');
          if (rPeer !== cleanPeer) continue;
          if (scope !== 'peer' && targetSessionId && r.session_id !== targetSessionId) continue;
          byIdMap.set(Number(r.id), r);
        }
        const matched = Array.from(byIdMap.values()).sort((a, b) => Number(a.id) - Number(b.id));
        const inboundCount = matched.filter((r) => r.direction === 'inbound').length;
        const outboundCount = matched.length - inboundCount;
        const failedCount = matched.filter((r) => r.status === 'failed').length;
        state.historyGroupedFallbackActive = true;
        state.historyThread = matched;
        state.historyThreadMeta = {
          hasMore: false,
          oldestId: matched[0]?.id || null,
          loadingOlder: false,
          applyFilters: false,
          summary: {
            totalCount: matched.length,
            inboundCount,
            outboundCount,
            failedCount,
            sessionCount: scope === 'peer' ? new Set(matched.map((r) => r.session_id)).size || 1 : 1,
            hasActiveFilter: false,
            applyFilters: false,
          },
          peerInfo: {
            peer_key: cleanPeer,
            session_id: targetSessionId || matched[matched.length - 1]?.session_id || null,
            groupScope: scope,
            is_group: cleanPeer.endsWith('@g.us'),
            display_name: matchedGroup?.display_name || '',
            is_opted_out: false,
          },
        };
        renderHistoryThreadHeader();
        renderHistoryThread({ scrollMode });
        return;
      } catch (fbErr) {
        if (fbErr?.isAborted || fbErr?.name === 'AbortError' || !historyThreadTracker.isLatest(token)) return;
      }
    }
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] p-3">Gagal memuat riwayat chat: ${escapeHtml(err.message)}</p>`;
    }
  }
}

async function loadOlderHistoryThread() {
  const active = state.historyActiveGroup;
  const meta = state.historyThreadMeta;
  if (!active || !meta?.hasMore || meta.loadingOlder || !meta.oldestId) return;

  meta.loadingOlder = true;
  const olderBtn = byId('btnHistoryLoadOlder');
  if (olderBtn) {
    olderBtn.disabled = true;
    olderBtn.textContent = 'Memuat pesan lama...';
  }

  const filters = getHistoryFilterParams();
  const scope = filters.groupScope === 'peer' ? 'peer' : 'session_peer';
  const targetSessionId = scope === 'peer' ? filters.session_id || '' : active.session_id || '';
  const applyFilters = meta.applyFilters !== false;

  const params = new URLSearchParams({
    peer: active.peer_key,
    groupScope: scope,
    limit: '60',
    beforeId: String(meta.oldestId),
    applyFilters: applyFilters ? 'true' : 'false',
  });
  if (targetSessionId) params.set('session_id', targetSessionId);
  if (applyFilters) {
    if (filters.q) params.set('q', filters.q);
    if (filters.source) params.set('source', filters.source);
    if (filters.status) params.set('status', filters.status);
    if (filters.direction) params.set('direction', filters.direction);
    if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
    if (filters.dateTo) params.set('dateTo', filters.dateTo);
  }

  try {
    const res = await apiFetch(`/api/messages/logs/peer-thread?${params.toString()}`);
    const olderRows = Array.isArray(res.data) ? res.data : [];
    const seen = new Set(state.historyThread.map((m) => Number(m.id)));
    const freshOlder = olderRows.filter((m) => !seen.has(Number(m.id)));
    state.historyThread = [...freshOlder, ...state.historyThread];
    state.historyThreadMeta = {
      ...meta,
      hasMore: Boolean(res.pagination?.hasMore),
      oldestId: res.pagination?.oldestId || state.historyThread[0]?.id || meta.oldestId,
      loadingOlder: false,
    };
    renderHistoryThread({ scrollMode: 'preserve' });
  } catch (err) {
    meta.loadingOlder = false;
    showToast(err.message || 'Gagal memuat pesan lama', 'error');
    renderHistoryThread({ scrollMode: 'keep' });
  }
}

export function handleLiveMessageForHistory(logRow, isNewMessage) {
  if (!logRow) return;
  const incomingPeer = canonicalPeerKeyClient(logRow.target_number || logRow.peer_key);
  const viewingMain = state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'main';
  if (!viewingMain) return;

  if (state.historyViewMode !== 'grouped') return;
  const active = state.historyActiveGroup;
  if (!active || !incomingPeer) return;
  const activePeer = canonicalPeerKeyClient(active.peer_key) || active.peer_key;
  if (activePeer !== incomingPeer) return;
  if (state.historyGroupScope !== 'peer' && active.session_id && active.session_id !== logRow.session_id) {
    return;
  }

  const container = byId('historyThreadContainer');
  const nearBottom = container
    ? container.scrollHeight - container.scrollTop - container.clientHeight < 90
    : true;
  const idx = state.historyThread.findIndex((m) => Number(m.id) === Number(logRow.id));
  const showSessionBadge = state.historyGroupScope === 'peer' || Number(state.historyThreadMeta?.summary?.sessionCount || 1) > 1;

  if (idx !== -1) {
    const updatedMsg = { ...state.historyThread[idx], ...logRow };
    state.historyThread[idx] = updatedMsg;
    const existingNode =
      container && updatedMsg.id != null
        ? container.querySelector(`[data-msg-row-id="${CSS?.escape ? CSS.escape(String(updatedMsg.id)) : String(updatedMsg.id)}"]`)
        : null;
    if (existingNode) {
      const prevScrollTop = container.scrollTop;
      const tpl = document.createElement('template');
      tpl.innerHTML = renderMessageBubbleHtml(updatedMsg, {
        threadRows: state.historyThread,
        mode: 'history',
        showSessionBadge,
      }).trim();
      const nextNode = tpl.content.firstElementChild;
      if (nextNode) {
        existingNode.replaceWith(nextNode);
        hydrateLocalMediaElements(nextNode);
        refreshIcons(nextNode);
        if (nearBottom) container.scrollTop = container.scrollHeight;
        else container.scrollTop = prevScrollTop;
      }
      return;
    }
    renderHistoryThread({ scrollMode: nearBottom ? 'bottom' : 'keep' });
    return;
  }

  if (isNewMessage || logRow.direction === 'outbound') {
    if (state.historyThreadMeta?.applyFilters !== false) {
      const filters = getHistoryFilterParams();
      if (filters.direction && logRow.direction !== filters.direction) return;
      if (filters.status && logRow.status !== filters.status) return;
    }
    state.historyThread.push(logRow);
    renderHistoryThread({ scrollMode: nearBottom ? 'bottom' : 'keep' });
  }
}

export function renderHistoryTable() {
  if (state.historyViewMode !== 'flat') {
    renderGroupedHistoryList();
    return;
  }
  syncHistoryLayoutMode();
  const p = state.historyPagination;
  syncPaginationBar(byId('historyPaginationBar'), p, state.historyRows.length, 'catatan pesan');

  const topLabel = byId('historyTotalLabel');
  if (topLabel) {
    if (p.total === 0) {
      topLabel.textContent = '0 catatan pesan sesuai filter';
    } else {
      const start = (p.page - 1) * p.limit + 1;
      const end = start + Math.max(0, state.historyRows.length - 1);
      topLabel.textContent = `Menampilkan ${start}-${end} dari ${p.total} catatan pesan`;
    }
  }

  const container = byId('historyTableContainer');
  if (!container) return;
  if (state.historyRows.length === 0) {
    state.historySelectedIds.clear();
    state.historySelectedFailedIds.clear();
    syncHistoryFailedSelectionToolbar();
    container.innerHTML =
      '<p class="text-xs app-text-muted py-8 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Tidak ada riwayat pesan yang cocok dengan filter.</p>';
    return;
  }

  const rowsHtml = state.historyRows
    .map((row) => {
      const statusBadge = getMsgStatusBadgeClass(row.status);
      const isQueuedOrProc = ['queued', 'processing'].includes(String(row.status || '').toLowerCase());
      const isFailedOutbound = row.direction === 'outbound' && row.status === 'failed';
      const canDeleteRow = !isQueuedOrProc && canDeleteSessionHistory(row.session_id);
      const isSelectable = !isQueuedOrProc && (isFailedOutbound || canDeleteRow);
      const checked = isSelectable && state.historySelectedIds.has(Number(row.id)) ? 'checked' : '';
      const dirBadge = '<span class="app-badge app-badge-neutral text-[11px] inline-flex items-center gap-1"><i data-lucide="arrow-up-right" class="w-3 h-3 shrink-0" aria-hidden="true"></i><span>Keluar</span></span>';
      const originBadge = getHistoryOriginBadgeHtml(row);
      const senderNote = '';
      const rawContent = String(row.content || '');
      const snippet = rawContent.length > 120 ? `${rawContent.slice(0, 117)}...` : rawContent || '-';
      const mediaCount = getRowMediaList(row).length;
      const hasMedia =
        mediaCount > 1
          ? `<span class="app-badge app-badge-neutral font-mono text-[11px]">Media (${mediaCount})</span>`
          : mediaCount === 1
            ? '<span class="app-badge app-badge-neutral font-mono text-[11px]">Media</span>'
            : '';

      return `
        <tr>
          <td class="w-10">
            ${
              isSelectable
                ? `<label class="min-h-[44px] sm:min-h-[36px] min-w-[44px] sm:min-w-[36px] flex items-center justify-center cursor-pointer">
                     <input type="checkbox" class="history-failed-check app-checkbox" data-history-check="${row.id}" aria-label="Pilih catatan pesan #${row.id}" ${checked} />
                   </label>`
                : '<span class="sr-only">-</span>'
            }
          </td>
          <td class="font-mono whitespace-nowrap tabular-nums">
            <div class="font-semibold app-text-primary">#${row.id}</div>
            <div class="text-[11px] app-text-muted">${escapeHtml(formatTime(row.created_at))}</div>
          </td>
          <td class="whitespace-nowrap">
            <div class="flex flex-wrap items-center gap-1.5">
              ${dirBadge}
              ${originBadge}
              <span class="font-mono font-medium app-text-primary">${escapeHtml(row.session_id)}</span>
            </div>
            ${
              row.triggered_by || row.api_key_prefix
                ? `<div class="mt-0.5 font-mono text-[11px] app-text-muted">${escapeHtml(row.triggered_by || '')}${row.api_key_prefix ? ` (${escapeHtml(row.api_key_prefix)})` : ''}</div>`
                : ''
            }
          </td>
          <td class="font-mono break-all min-w-[140px]">
            <div class="app-text-primary">${escapeHtml(row.target_number)}</div>
            ${senderNote}
          </td>
          <td class="min-w-[220px] max-w-md">
            <div class="flex items-start gap-1.5">
              ${hasMedia}
              <p class="app-text-secondary break-words">${escapeHtml(snippet)}</p>
            </div>
            ${row.error_message ? `<p class="mt-1 text-[11px] font-medium text-[var(--danger-text)] break-words">Error: ${escapeHtml(row.error_message)}</p>` : ''}
          </td>
          <td class="whitespace-nowrap">
            <span class="${statusBadge}">${escapeHtml(formatStatusLabel(row.status))}</span>
          </td>
          <td class="whitespace-nowrap">
            <div class="flex items-center gap-1.5">
              <button type="button" data-detail-log="${row.id}" class="app-btn app-btn-xs app-btn-secondary">Detail</button>
              ${
                row.direction === 'outbound' && row.status === 'queued'
                  ? `<button type="button" data-cancel-log="${row.id}" class="app-btn app-btn-xs app-btn-amber">Batalkan</button>`
                  : ''
              }
              ${
                isFailedOutbound
                  ? `<button type="button" data-retry-log="${row.id}" class="app-btn app-btn-xs app-btn-primary">Kirim Ulang</button>`
                  : ''
              }
              ${
                canDeleteRow
                  ? `<button type="button" data-delete-log="${row.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>`
                  : ''
              }
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  container.innerHTML = `
    <div class="app-table-wrap app-scroll-thin">
      <table class="app-table">
        <thead>
          <tr>
            <th class="w-10">
              <label class="min-h-[36px] min-w-[36px] flex items-center justify-center cursor-pointer" title="Pilih semua pesan pada halaman ini">
                <input id="checkSelectAllHistoryFailed" type="checkbox" class="app-checkbox" aria-label="Pilih semua pesan di halaman ini" />
              </label>
            </th>
            <th>ID &amp; Waktu</th>
            <th>Sesi &amp; Sumber</th>
            <th>Nomor Tujuan</th>
            <th>Cuplikan Pesan</th>
            <th>Status</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  syncHistoryFailedSelectionToolbar();
  refreshIcons(container);
}

export async function loadHistoryTable(page = 1) {
  const token = historyTracker.next();
  const container = byId('historyTableContainer');
  if (
    state.authType === 'user' &&
    state.role !== 'admin' &&
    state.role !== 'master' &&
    (!Array.isArray(state.sessions) || state.sessions.length === 0)
  ) {
    await loadSessions({ silent: true }).catch(() => {});
  }
  const filters = getHistoryFilterParams();
  const isGrouped = state.historyViewMode !== 'flat';
  state.historyGroupScope = filters.groupScope === 'peer' ? 'peer' : 'session_peer';
  syncHistoryLayoutMode();

  if (container && (isGrouped ? state.historyGroupedRows.length === 0 : state.historyRows.length === 0)) {
    container.innerHTML = '<p class="text-xs app-text-muted py-6 text-center">Memuat riwayat pesan...</p>';
  }

  const limit = isGrouped
    ? Number(state.historyGroupedPagination.limit) || 25
    : Number(state.historyPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });

  if (filters.q) params.set('q', filters.q);
  if (filters.session_id) params.set('session_id', filters.session_id);
  if (filters.source) params.set('source', filters.source);
  if (filters.status) params.set('status', filters.status);
  if (filters.direction) params.set('direction', filters.direction);
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);
  if (isGrouped) params.set('groupScope', state.historyGroupScope);

  try {
    const endpoint = isGrouped ? '/api/messages/logs/grouped' : '/api/messages/logs';
    const res = await apiFetch(`${endpoint}?${params.toString()}`, {
      signal: historyTracker.signal(),
    });
    if (!historyTracker.isLatest(token)) return;
    if (isGrouped) {
      state.historyGroupedFallbackActive = false;
      state.historyGroupedFallbackNoticeShown = false;
      state.historyGroupedRows = res.data || [];
      state.historyGroupedPagination = res.pagination || {
        total: state.historyGroupedRows.length,
        page,
        limit,
        totalPages: 1,
      };
      state.dirty.history = false;
      state.loadedFlags.history = true;
      if (
        !filters.q &&
        !filters.session_id &&
        !filters.source &&
        !filters.status &&
        !filters.direction &&
        !filters.dateFrom &&
        !filters.dateTo
      ) {
        if (res.totalMessages !== undefined && res.totalMessages !== null) {
          state.totalMessageCount = Math.max(0, Number(res.totalMessages || 0));
          updateAuthChrome();
        } else {
          loadInboxUnreadSummary();
        }
      }
      renderGroupedHistoryList();
      if (!state.historyActiveGroup) {
        renderHistoryThreadHeader();
        renderHistoryThread();
      }
    } else {
      state.historyRows = res.data || [];
      state.historyPagination = res.pagination || {
        total: state.historyRows.length,
        page,
        limit,
        totalPages: 1,
      };
      state.dirty.history = false;
      state.loadedFlags.history = true;
      if (
        !filters.q &&
        !filters.session_id &&
        !filters.source &&
        !filters.status &&
        !filters.direction &&
        !filters.dateFrom &&
        !filters.dateTo &&
        res.pagination?.total !== undefined
      ) {
        state.totalMessageCount = Math.max(0, Number(res.pagination.total || 0));
        updateAuthChrome();
      }
      renderHistoryTable();
    }
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !historyTracker.isLatest(token)) return;
    if (isGrouped && err?.status === 404) {
      try {
        const legacyParams = new URLSearchParams(params);
        legacyParams.delete('groupScope');
        const legacyRes = await apiFetch(`/api/messages/logs?${legacyParams.toString()}`, {
          signal: historyTracker.signal(),
        });
        if (!historyTracker.isLatest(token)) return;
        const rawRows = legacyRes.data || [];
        state.historyRows = rawRows;
        state.historyGroupedFallbackActive = true;
        state.historyGroupedRows = buildClientSideGroupedFallback(rawRows, state.historyGroupScope);
        state.historyGroupedPagination = legacyRes.pagination || {
          total: state.historyGroupedRows.length,
          page,
          limit,
          totalPages: 1,
        };
        if (!state.historyGroupedFallbackNoticeShown) {
          state.historyGroupedFallbackNoticeShown = true;
          showToast(
            'Server backend perlu di-restart untuk endpoint /api/messages/logs/grouped. Mode pengelompokan sementara aktif.',
            'warn'
          );
        }
        renderGroupedHistoryList();
        if (!state.historyActiveGroup) {
          renderHistoryThreadHeader();
          renderHistoryThread();
        }
        return;
      } catch (fbErr) {
        if (fbErr?.isAborted || fbErr?.name === 'AbortError' || !historyTracker.isLatest(token)) return;
      }
    }
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] p-3">Gagal memuat riwayat: ${escapeHtml(err.message)}</p>`;
    }
  }
}

function formatApiKeyTypeBadge(keyType) {
  switch (keyType) {
    case 'session_key':
      return '<span class="app-badge app-badge-emerald text-[11px]">Session Key (wa_sk)</span>';
    case 'scoped_key':
      return '<span class="app-badge app-badge-indigo text-[11px]">Scoped Key (wa_ak)</span>';
    case 'master_key':
      return '<span class="app-badge app-badge-amber text-[11px]">Master Key</span>';
    case 'bearer_jwt':
      return '<span class="app-badge app-badge-sky text-[11px]">Bearer JWT</span>';
    case 'invalid_key':
      return '<span class="app-badge app-badge-danger text-[11px]">Key Tidak Valid</span>';
    case 'none':
      return '<span class="app-badge app-badge-neutral text-[11px]">Tanpa Key</span>';
    default:
      return `<span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(keyType || '-')}</span>`;
  }
}

function getApiOutcomeBadge(row) {
  const status = Number(row.http_status || 0);
  if (row.outcome === 'deduplicated') {
    return `<span class="app-badge app-badge-sky font-mono text-[11px]">HTTP ${status} (Deduplikasi)</span>`;
  }
  if (status >= 200 && status < 300) {
    return `<span class="app-badge app-badge-emerald font-mono text-[11px]">HTTP ${status} (Diterima)</span>`;
  }
  if (status >= 400 && status < 500) {
    return `<span class="app-badge app-badge-amber font-mono text-[11px]">HTTP ${status} (Ditolak)</span>`;
  }
  return `<span class="app-badge app-badge-danger font-mono text-[11px]">HTTP ${status || 500} (Error)</span>`;
}

function renderApiWaStatusCell(row) {
  if (row.recipient_count > 1 && row.bulk_status_counts) {
    const c = row.bulk_status_counts;
    const sentOk = Number(c.sent || 0) + Number(c.delivered || 0) + Number(c.read || 0) + Number(c.played || 0);
    return `
      <div class="text-[11px] font-mono tabular-nums space-y-0.5">
        <span class="app-badge app-badge-sky">Bulk ${sentOk}/${c.total} terkirim</span>
        ${c.failed > 0 ? `<div class="text-[var(--danger-text)]">Gagal: ${c.failed}</div>` : ''}
      </div>
    `;
  }
  if (row.wa_status) {
    return `<span class="${getMsgStatusBadgeClass(row.wa_status)}">${escapeHtml(formatStatusLabel(row.wa_status))}</span>`;
  }
  if (row.outcome === 'rejected' || row.outcome === 'error') {
    return '<span class="text-[11px] app-text-muted">Tidak masuk antrean</span>';
  }
  return '<span class="text-[11px] app-text-muted">-</span>';
}

function getApiLogFilterParams() {
  return {
    q: byId('apiLogQueryInput')?.value.trim() || '',
    session_id: byId('apiLogSessionSelect')?.value || '',
    key_type: byId('apiLogKeyTypeSelect')?.value || '',
    outcome: byId('apiLogOutcomeSelect')?.value || '',
    wa_status: byId('apiLogWaStatusSelect')?.value || '',
    dateFrom: byId('apiLogDateFrom')?.value || '',
    dateTo: byId('apiLogDateTo')?.value || '',
  };
}

function renderApiLogsSummary() {
  const s = state.apiLogsSummary || {};
  const setTxt = (id, val) => {
    const el = byId(id);
    if (el) el.textContent = val;
  };
  setTxt('apiStatTotal', String(s.totalRequests || 0));
  setTxt('apiStatAvgLatency', `Rata-rata ${s.avgDurationMs || 0} ms`);
  setTxt('apiStatAccepted', String((s.acceptedCount || 0) + (s.deduplicatedCount || 0)));
  setTxt('apiStatDeduplicated', `Deduplikasi: ${s.deduplicatedCount || 0}`);
  setTxt('apiStatWaDelivered', String(s.waDeliveredCount || 0));
  setTxt('apiStatWaFailed', `Gagal kirim WA: ${s.waFailedCount || 0}`);
  setTxt('apiStatRejected', String((s.rejectedCount || 0) + (s.errorCount || 0)));
  const top = Array.isArray(s.topKeys) && s.topKeys.length > 0 ? s.topKeys[0] : null;
  setTxt('apiStatTopKey', top ? `Terbanyak: ${top.key_prefix} (${top.requestCount}x)` : 'Kunci terbanyak: -');
}

export function renderApiSendLogs() {
  renderApiLogsSummary();
  const p = state.apiLogsPagination;
  syncPaginationBar(byId('apiSendLogsPaginationBar'), p, state.apiLogs.length, 'log API');

  const topLabel = byId('apiLogsTotalLabel');
  if (topLabel) {
    if ((p.total || 0) === 0) {
      topLabel.textContent = '0 permintaan API tercatat sesuai filter.';
    } else {
      const start = (p.page - 1) * p.limit + 1;
      const end = start + Math.max(0, state.apiLogs.length - 1);
      topLabel.textContent = `Menampilkan ${start}-${end} dari ${p.total} permintaan API.`;
    }
  }

  const container = byId('apiSendLogsContainer');
  if (!container) return;
  if (!Array.isArray(state.apiLogs) || state.apiLogs.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-8 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Belum ada catatan pengiriman chat melalui API yang cocok dengan filter.</p>';
    return;
  }

  const rowsHtml = state.apiLogs
    .map((row) => {
      const preview = String(row.content_preview || '').trim();
      const shortPreview = preview.length > 90 ? `${preview.slice(0, 87)}...` : preview || '-';
      const keyLabel = row.key_prefix
        ? `<div class="font-mono text-[11px] app-text-primary mt-0.5">${escapeHtml(row.key_prefix)}${row.api_key_name ? ` <span class="app-text-muted">(${escapeHtml(row.api_key_name)})</span>` : ''}</div>`
        : '';
      const callerMeta = `<div class="text-[11px] font-mono app-text-muted mt-0.5">IP: ${escapeHtml(row.ip_address || '-')} | ${escapeHtml(row.auth_channel || '-')}</div>`;
      const errNote = row.error_message
        ? `<div class="mt-1 text-[11px] font-medium text-[var(--danger-text)] break-words">${escapeHtml(row.error_message)}</div>`
        : row.wa_error_message
          ? `<div class="mt-1 text-[11px] font-medium text-[var(--danger-text)] break-words">WA Error: ${escapeHtml(row.wa_error_message)}</div>`
          : '';
      return `
        <tr>
          <td class="font-mono whitespace-nowrap tabular-nums">
            <div class="font-semibold app-text-primary">#${row.id}</div>
            <div class="text-[11px] app-text-muted">${escapeHtml(formatTime(row.created_at))}</div>
            <div class="text-[11px] app-text-muted">${Number(row.duration_ms || 0)} ms</div>
          </td>
          <td class="whitespace-nowrap">
            <div class="font-mono font-semibold app-text-primary">${escapeHtml(row.session_id || '-')}</div>
            <div class="font-mono text-[11px] app-text-secondary">${escapeHtml(row.endpoint)}</div>
            ${row.request_id ? `<div class="font-mono text-[11px] app-text-muted truncate max-w-[150px]" title="${escapeHtml(row.request_id)}">req: ${escapeHtml(row.request_id)}</div>` : ''}
          </td>
          <td class="min-w-[190px]">
            <div class="flex flex-wrap items-center gap-1">${formatApiKeyTypeBadge(row.key_type)}</div>
            ${keyLabel}
            ${callerMeta}
          </td>
          <td class="min-w-[190px] max-w-xs">
            <div class="font-mono text-xs app-text-primary break-all">${escapeHtml(row.target_number || '-')}${row.recipient_count > 1 ? ` <span class="app-badge app-badge-neutral text-[11px]">${row.recipient_count} tujuan</span>` : ''}</div>
            <p class="text-[11px] app-text-secondary break-words mt-0.5">${row.message_type ? `<span class="font-mono">[${escapeHtml(row.message_type)}]</span> ` : ''}${escapeHtml(shortPreview)}</p>
            ${errNote}
          </td>
          <td class="whitespace-nowrap space-y-1">
            <div>${getApiOutcomeBadge(row)}</div>
            <div>${renderApiWaStatusCell(row)}</div>
          </td>
          <td class="whitespace-nowrap">
            <button type="button" data-detail-api-log="${row.id}" class="app-btn app-btn-xs app-btn-secondary">Detail</button>
          </td>
        </tr>
      `;
    })
    .join('');

  container.innerHTML = `
    <div class="app-table-wrap app-scroll-thin">
      <table class="app-table">
        <thead>
          <tr>
            <th>ID &amp; Waktu</th>
            <th>Sesi &amp; Endpoint</th>
            <th>Kunci API &amp; Pemanggil</th>
            <th>Tujuan &amp; Isi</th>
            <th>HTTP &amp; Status WA</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  refreshIcons(container);
}

export async function loadApiSendLogs(page = 1) {
  const token = apiLogsTracker.next();
  const container = byId('apiSendLogsContainer');
  if (container && state.apiLogs.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-6 text-center">Memuat log pengiriman API...</p>';
  }

  const limit = Number(state.apiLogsPagination.limit) || 25;
  const filters = getApiLogFilterParams();
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (filters.q) params.set('q', filters.q);
  if (filters.session_id) params.set('session_id', filters.session_id);
  if (filters.key_type) params.set('key_type', filters.key_type);
  if (filters.outcome) params.set('outcome', filters.outcome);
  if (filters.wa_status) params.set('wa_status', filters.wa_status);
  if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
  if (filters.dateTo) params.set('dateTo', filters.dateTo);

  try {
    const res = await apiFetch(`/api/messages/api-logs?${params.toString()}`, {
      signal: apiLogsTracker.signal(),
    });
    if (!apiLogsTracker.isLatest(token)) return;
    state.apiLogs = Array.isArray(res.data) ? res.data : [];
    state.dirty.apiLogs = false;
    state.loadedFlags.apiLogs = true;
    state.apiLogsSummary = res.summary || null;
    state.apiLogsPagination = res.pagination || {
      total: state.apiLogs.length,
      page,
      limit,
      totalPages: 1,
    };
    renderApiSendLogs();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !apiLogsTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] p-3">Gagal memuat log kirim API: ${escapeHtml(err.message)}</p>`;
    }
  }
}

async function openApiLogDetailModal(apiLogId) {
  const titleEl = byId('apiLogDetailTitle');
  const bodyEl = byId('apiLogDetailBody');
  if (!bodyEl) return;
  if (titleEl) titleEl.textContent = `Detail Request API #${apiLogId}`;
  bodyEl.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat detail request...</p>';
  openModal('apiLogDetailModal');

  try {
    const res = await apiFetch(`/api/messages/api-logs/${encodeURIComponent(apiLogId)}`);
    const row = res.data;
    if (!row) {
      bodyEl.innerHTML = '<p class="text-xs app-text-muted">Data log tidak ditemukan.</p>';
      return;
    }
    const linkedList = Array.isArray(row.linked_messages) ? row.linked_messages : [];
    const linkedMarkup =
      linkedList.length > 0
        ? `
          <div class="space-y-1.5">
            <p class="text-xs font-semibold app-text-secondary">Status Pengiriman WhatsApp Terkait (${linkedList.length})</p>
            <div class="app-subcard p-2.5 max-h-48 overflow-y-auto app-scroll-thin space-y-1.5 text-[11px]">
              ${linkedList
                .map(
                  (m) => `
                    <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] last:border-0 pb-1 last:pb-0">
                      <span class="font-mono app-text-primary">#${m.id} → ${escapeHtml(m.target_number)}</span>
                      <span class="${getMsgStatusBadgeClass(m.status)}">${escapeHtml(formatStatusLabel(m.status))}</span>
                    </div>
                  `
                )
                .join('')}
            </div>
          </div>`
        : '';

    bodyEl.innerHTML = `
      <dl class="app-subcard p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs">
        <div>
          <dt class="app-text-muted">Waktu Request &amp; Latensi</dt>
          <dd class="font-mono app-text-primary mt-0.5 tabular-nums">${escapeHtml(formatTime(row.created_at))} (${Number(row.duration_ms || 0)} ms)</dd>
        </div>
        <div>
          <dt class="app-text-muted">Endpoint &amp; Hasil HTTP</dt>
          <dd class="mt-0.5 flex flex-wrap items-center gap-1.5"><span class="font-mono app-text-primary">${escapeHtml(row.endpoint)}</span> ${getApiOutcomeBadge(row)}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Sesi Target</dt>
          <dd class="font-mono font-semibold app-text-primary mt-0.5">${escapeHtml(row.session_id || '-')}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Jenis Kunci &amp; Prefix</dt>
          <dd class="mt-0.5 space-y-0.5">${formatApiKeyTypeBadge(row.key_type)} ${row.key_prefix ? `<span class="font-mono app-text-primary ml-1">${escapeHtml(row.key_prefix)}</span>` : ''}${row.api_key_name ? `<div class="text-[11px] app-text-muted">${escapeHtml(row.api_key_name)}</div>` : ''}</dd>
        </div>
        <div>
          <dt class="app-text-muted">IP Pemanggil &amp; Channel</dt>
          <dd class="font-mono app-text-secondary mt-0.5">${escapeHtml(row.ip_address || '-')} | ${escapeHtml(row.auth_channel || '-')}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Request ID &amp; Job ID</dt>
          <dd class="font-mono app-text-secondary mt-0.5 break-all">${escapeHtml(row.request_id || '-')} / ${escapeHtml(row.job_id || '-')}</dd>
        </div>
        <div class="sm:col-span-2">
          <dt class="app-text-muted">User-Agent Pemanggil</dt>
          <dd class="font-mono text-[11px] app-text-muted mt-0.5 break-all">${escapeHtml(row.user_agent || '-')}</dd>
        </div>
      </dl>
      ${
        row.content_preview
          ? `<div class="space-y-1.5">
               <p class="text-xs font-semibold app-text-secondary">Cuplikan Pesan (${escapeHtml(row.message_type || '-')})</p>
               <div class="app-subcard p-3 text-xs app-text-primary whitespace-pre-wrap break-words">${escapeHtml(row.content_preview)}</div>
             </div>`
          : ''
      }
      ${
        row.error_message
          ? `<div class="app-alert-danger p-3 text-xs font-medium break-words">Error API: ${escapeHtml(row.error_message)}</div>`
          : ''
      }
      ${linkedMarkup}
    `;
  } catch (err) {
    bodyEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">Gagal memuat detail log API: ${escapeHtml(err.message)}</p>`;
  }
}

const scheduleApiLogsRefresh = debounce(() => {
  if (state.authType && state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'api-logs') {
    loadApiSendLogs(state.apiLogsPagination?.page || 1);
  }
}, 400);

export function handleLiveApiSendLogged(entry) {
  if (!entry) return;
  if (!(state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'api-logs')) {
    state.dirty.apiLogs = true;
    return;
  }

  const qVal = (byId('apiLogQueryInput')?.value || '').trim().toLowerCase();
  const sessVal = byId('apiLogSessionSelect')?.value || '';
  const keyTypeVal = byId('apiLogKeyTypeSelect')?.value || '';
  const outcomeVal = byId('apiLogOutcomeSelect')?.value || '';
  const waStatusVal = byId('apiLogWaStatusSelect')?.value || '';
  const dfVal = byId('apiLogDateFrom')?.value || '';
  const dtVal = byId('apiLogDateTo')?.value || '';

  const matchesSess = !sessVal || entry.session_id === sessVal;
  const matchesKeyType = !keyTypeVal || entry.key_type === keyTypeVal;
  const matchesOutcome = !outcomeVal || entry.outcome === outcomeVal;
  const matchesWa = !waStatusVal || (entry.wa_status || '') === waStatusVal;
  const matchesQuery =
    !qVal ||
    [
      entry.session_id,
      entry.target_number,
      entry.endpoint,
      entry.content_preview,
      entry.message_preview,
      entry.error_message,
      entry.ip_address,
      entry.request_ip,
      entry.key_prefix,
      entry.api_key_prefix,
    ]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(qVal));
  const matchesPageAndDate = Number(state.apiLogsPagination?.page || 1) === 1 && !dfVal && !dtVal;

  if (matchesSess && matchesKeyType && matchesOutcome && matchesWa && matchesQuery && matchesPageAndDate) {
    const limit = Number(state.apiLogsPagination?.limit) || 25;
    const curList = Array.isArray(state.apiLogs) ? state.apiLogs : [];
    const entryId = entry.id != null ? Number(entry.id) : null;
    const entryLogId = entry.log_id ?? entry.message_log_id ?? null;
    const existingIdx =
      entryId != null
        ? curList.findIndex((r) => Number(r.id) === entryId)
        : entryLogId != null
          ? curList.findIndex((r) => Number(r.log_id ?? r.message_log_id) === Number(entryLogId))
          : -1;
    state.apiLogs =
      existingIdx >= 0
        ? curList.map((r, i) => (i === existingIdx ? { ...r, ...entry } : r))
        : [entry, ...curList].slice(0, limit);
    if (existingIdx < 0) {
      const nextTotal = Number(state.apiLogsPagination?.total || 0) + 1;
      state.apiLogsPagination = {
        ...(state.apiLogsPagination || { page: 1, limit }),
        total: nextTotal,
        totalPages: Math.max(1, Math.ceil(nextTotal / limit)),
      };
      if (state.apiLogsSummary && typeof state.apiLogsSummary === 'object') {
        state.apiLogsSummary = {
          ...state.apiLogsSummary,
          totalRequests: Number(state.apiLogsSummary.totalRequests || 0) + 1,
          acceptedCount: Number(state.apiLogsSummary.acceptedCount || 0) + (entry.outcome === 'accepted' ? 1 : 0),
          deduplicatedCount:
            Number(state.apiLogsSummary.deduplicatedCount || 0) + (entry.outcome === 'deduplicated' ? 1 : 0),
          rejectedCount: Number(state.apiLogsSummary.rejectedCount || 0) + (entry.outcome === 'rejected' ? 1 : 0),
          errorCount: Number(state.apiLogsSummary.errorCount || 0) + (entry.outcome === 'error' ? 1 : 0),
          waDeliveredCount:
            Number(state.apiLogsSummary.waDeliveredCount || 0) + (entry.wa_status === 'sent' ? 1 : 0),
          waFailedCount: Number(state.apiLogsSummary.waFailedCount || 0) + (entry.wa_status === 'failed' ? 1 : 0),
        };
      }
    }
    state.dirty.apiLogs = false;
    state.loadedFlags.apiLogs = true;
    renderApiSendLogs();
    return;
  }

  state.dirty.apiLogs = true;
  scheduleApiLogsRefresh();
}

export function handleLiveMessageStatusForApiLogs(logRow) {
  if (!logRow || !Array.isArray(state.apiLogs) || state.apiLogs.length === 0) return;
  let patched = false;
  for (const row of state.apiLogs) {
    if (Number(row.log_id) === Number(logRow.id)) {
      row.wa_status = logRow.status;
      row.wa_error_message = logRow.error_message || null;
      row.wa_message_id = logRow.wa_message_id || row.wa_message_id;
      patched = true;
    } else if (Array.isArray(row.log_ids) && row.log_ids.includes(Number(logRow.id))) {
      scheduleApiLogsRefresh();
      return;
    }
  }
  if (patched && state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'api-logs') {
    renderApiSendLogs();
  }
}

export function switchRiwayatSubtab(subtab, { skipInboxLoad = false, skipApiLogsLoad = false } = {}) {
  const normalized = subtab === 'inbox' ? 'inbox' : subtab === 'api-logs' ? 'api-logs' : 'main';
  state.activeRiwayatSubtab = normalized;
  if (state.activeView === 'riwayat') syncDashboardHash('riwayat', state.activeRiwayatSubtab);
  const mainPanel = byId('riwayatMainPanel');
  const inboxPanel = byId('riwayatInboxPanel');
  const apiLogsPanel = byId('riwayatApiLogsPanel');
  const mainWasHidden = mainPanel?.classList.contains('hidden');
  const inboxWasHidden = inboxPanel?.classList.contains('hidden');
  const apiWasHidden = apiLogsPanel?.classList.contains('hidden');
  mainPanel?.classList.toggle('hidden', normalized !== 'main');
  inboxPanel?.classList.toggle('hidden', normalized !== 'inbox');
  apiLogsPanel?.classList.toggle('hidden', normalized !== 'api-logs');
  if (normalized === 'main' && mainWasHidden) animatePanelEntrance(mainPanel);
  if (normalized === 'inbox' && inboxWasHidden) animatePanelEntrance(inboxPanel);
  if (normalized === 'api-logs' && apiWasHidden) animatePanelEntrance(apiLogsPanel);
  const tabMain = byId('tabRiwayatMain');
  const tabInbox = byId('tabRiwayatInbox');
  const tabApiLogs = byId('tabRiwayatApiLogs');
  const allTabs = [tabMain, tabInbox, tabApiLogs].filter(Boolean);
  if (allTabs.length > 0) {
    setTabActive(allTabs, (b) =>
      normalized === 'inbox' ? b === tabInbox : normalized === 'api-logs' ? b === tabApiLogs : b === tabMain
    );
  }
  if (normalized === 'inbox') {
    state.inboxMobileThreadOpen = false;
    syncInboxMobilePane();
    if (!skipInboxLoad) {
      loadInboxConversations(1);
    }
  } else if (normalized === 'api-logs') {
    if (!skipApiLogsLoad && state.activeView === 'riwayat') {
      loadApiSendLogs(state.apiLogsPagination?.page || 1);
    }
  } else {
    syncHistoryLayoutMode();
    if (state.activeView === 'riwayat') {
      const activePage =
        state.historyViewMode === 'flat'
          ? state.historyPagination.page
          : state.historyGroupedPagination.page;
      loadHistoryTable(activePage || 1);
    }
  }
  window.dispatchEvent(new CustomEvent('gw:subtab-changed'));
}

function setInboxReplyEnabled(enabled) {
  byId('inboxReplyInput').disabled = !enabled;
  byId('btnInboxSend').disabled = !enabled;
  byId('inboxTemplateSelect').disabled = !enabled;
  byId('inboxMediaFile').disabled = !enabled;
  const attachBtn = byId('btnInboxAttachMedia');
  if (attachBtn) attachBtn.disabled = !enabled;
  const voiceBtn = byId('btnInboxVoiceRecord');
  if (voiceBtn) voiceBtn.disabled = !enabled;
  const activeSid = state.inboxActiveConv?.session_id || '';
  const activeSession = (state.sessions || []).find((s) => s.session_id === activeSid);
  const isCloud = activeSession?.driver_type === 'cloud_api';
  const locBtn = byId('btnInboxSendLocation');
  if (locBtn) locBtn.disabled = !enabled;
  const contactBtn = byId('btnInboxSendContact');
  if (contactBtn) contactBtn.disabled = !enabled;
  const pollBtn = byId('btnInboxSendPoll');
  if (pollBtn) pollBtn.disabled = !enabled || isCloud;
  const docChk = byId('inboxSendAsDocument');
  if (docChk) docChk.disabled = !enabled;
  const stChk = byId('inboxSendAsSticker');
  if (stChk) stChk.disabled = !enabled;
}

function renderInboxMediaAttachmentUi() {
  const badge = byId('inboxMediaBadge');
  const nameEl = byId('inboxMediaName');
  const chipsEl = byId('inboxMediaChips');
  const items = Array.isArray(state.uploadedMedia.inbox) ? state.uploadedMedia.inbox : [];
  if (!badge || !nameEl) return;
  if (items.length === 0) {
    nameEl.textContent = '';
    if (chipsEl) chipsEl.innerHTML = '';
    badge.classList.add('hidden');
    return;
  }
  nameEl.textContent = items.length === 1 ? items[0].filename : `${items.length} file siap`;
  if (chipsEl) {
    chipsEl.innerHTML = items
      .map(
        (f, idx) =>
          `<button type="button" data-inbox-remove-media="${idx}" aria-label="Hapus lampiran ${escapeHtml(f.filename)}" class="app-btn app-btn-xs app-btn-secondary font-mono inline-flex items-center gap-1.5">${
            f.previewDataUrl
              ? `<img src="${escapeHtml(f.previewDataUrl)}" alt="" class="w-5 h-5 rounded object-cover shrink-0 border border-[var(--border-subtle)]" />`
              : ''
          }<span class="truncate max-w-[140px]">${escapeHtml(f.filename)}</span> <span>x</span></button>`
      )
      .join('');
  }
  badge.classList.remove('hidden');
}

function clearInboxMediaAttachment() {
  state.uploadedMedia.inbox = [];
  if (byId('inboxMediaFile')) byId('inboxMediaFile').value = '';
  renderInboxMediaAttachmentUi();
}

function getUnreadKey(sid, peer) {
  return `${sid}::${peer}`;
}

export function updateInboxUnreadBadge() {
  const badge = byId('inboxTabUnreadBadge');
  if (!badge) return;
  let total = 0;
  if (state.inboxSessionUnreadTotals instanceof Map && state.inboxSessionUnreadTotals.size > 0) {
    for (const count of state.inboxSessionUnreadTotals.values()) {
      total += Math.max(0, Number(count || 0));
    }
  } else {
    for (const count of state.inboxUnreadMap.values()) {
      total += Math.max(0, Number(count || 0));
    }
  }
  badge.textContent = String(total);
  badge.classList.toggle('hidden', total <= 0);
  updateInboxSessionSelectUnread();
  updateAuthChrome();
}

export function scheduleTotalMessageSync(delayMs = 450) {
  if (!state.authType) return;
  if (totalMessageSyncTimer) clearTimeout(totalMessageSyncTimer);
  totalMessageSyncTimer = setTimeout(() => {
    totalMessageSyncTimer = null;
    loadInboxUnreadSummary({ force: true });
  }, Math.max(100, Number(delayMs) || 450));
}

export async function loadInboxUnreadSummary({ force = false } = {}) {
  if (!state.authType) {
    lastUnreadAuthKey = '';
    return;
  }
  const authKey = `${state.authType}:${state.currentUser?.id || state.role || ''}`;
  if (authKey !== lastUnreadAuthKey) {
    lastUnreadSummaryAt = 0;
    lastUnreadAuthKey = authKey;
  }
  if (!force && unreadSummaryInFlight) return unreadSummaryInFlight;
  const now = Date.now();
  if (!force && now - lastUnreadSummaryAt < 2000) return;

  unreadSummaryInFlight = (async () => {
    try {
      const res = await apiFetch('/api/messages/inbox/unread');
      const nextTotals = new Map();
      for (const [sid, info] of Object.entries(res.data || {})) {
        nextTotals.set(sid, Number(info?.unreadMessages || 0));
      }
      state.inboxSessionUnreadTotals = nextTotals;
      if (res.totalMessages !== undefined && res.totalMessages !== null) {
        state.totalMessageCount = Math.max(0, Number(res.totalMessages || 0));
      }
      lastUnreadSummaryAt = Date.now();
      updateInboxUnreadBadge();
    } catch {
      // Avoid tight retry loops if transient network errors occur on page load.
      lastUnreadSummaryAt = Date.now();
    } finally {
      unreadSummaryInFlight = null;
    }
  })();

  return unreadSummaryInFlight;
}

function renderInboxConversations() {
  const container = byId('inboxConversationsList');
  if (!container) return;
  if (state.inboxConversations.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada riwayat percakapan untuk akun ini.</p>';
    syncInboxBulkBarUi();
    return;
  }
  const sid = byId('inboxSessionSelect')?.value || '';
  const activePeer = state.inboxActiveConv?.peer;
  const itemsHtml = state.inboxConversations
    .map((c) => {
      const isSelected = activePeer === c.peer;
      const unreadCount = state.inboxUnreadMap.get(getUnreadKey(sid, c.peer)) || 0;
      const isGroup = String(c.peer || '').endsWith('@g.us');
      const initial = String(c.name || c.peer || '?')
        .trim()
        .charAt(0)
        .toUpperCase() || '?';
      const avatarInner = isGroup
        ? '<i data-lucide="users" class="w-4 h-4"></i>'
        : escapeHtml(initial);
      const avatarTone = isSelected
        ? 'bg-[var(--brand-primary)] text-[var(--brand-ink)] border-[var(--brand-primary)]'
        : 'bg-[var(--bg-subtle)] text-[var(--text-primary)] border-[var(--border-subtle)]';
      const activeCls = isSelected
        ? 'border-[var(--brand-primary)] bg-[var(--brand-surface)] shadow-xs'
        : unreadCount > 0
          ? 'border-[var(--brand-primary)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-subtle)]';
      const unreadPill =
        unreadCount > 0
          ? `<span class="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-[var(--brand-primary)] text-[var(--brand-ink)] font-mono text-[11px] font-bold tabular-nums">${unreadCount} baru</span>`
          : '';
      const ticketBadgeCls =
        c.ticketStatus === 'resolved'
          ? 'app-badge-emerald'
          : c.ticketStatus === 'pending'
            ? 'app-badge-amber'
            : 'app-badge-neutral';
      const ticketBadge =
        c.ticketStatus && c.ticketStatus !== 'open'
          ? `<span class="app-badge ${ticketBadgeCls} text-[11px]">${escapeHtml(c.ticketStatus)}</span>`
          : '';
      const assigneePill = c.assignedUsername
        ? `<span class="app-badge app-badge-sky text-[11px]">@${escapeHtml(c.assignedUsername)}</span>`
        : '';
      const mutedTag = c.isMuted ? ' | Bisu' : '';
      const archivedTag = c.isArchived ? ' | Arsip' : '';
      const waitSecs = Number(c.waitSeconds || 0);
      const slaBadge =
        waitSecs >= 900
          ? `<span class="app-badge app-badge-danger text-[11px]" title="Belum dibalas">SLA ${escapeHtml(formatWaitDuration(waitSecs))}</span>`
          : waitSecs >= 300
            ? `<span class="app-badge app-badge-amber text-[11px]" title="Belum dibalas">SLA ${escapeHtml(formatWaitDuration(waitSecs))}</span>`
            : waitSecs > 0
              ? `<span class="app-badge app-badge-emerald text-[11px]" title="Menunggu balasan">${escapeHtml(formatWaitDuration(waitSecs))}</span>`
              : '';
      const handoffActive = Boolean(c.humanHandledUntil && Date.parse(`${String(c.humanHandledUntil).replace(' ', 'T')}Z`) > Date.now());
      const handoffBadge = handoffActive
        ? '<span class="app-badge app-badge-sky text-[11px]" title="Bot dijeda untuk petugas">Mode Petugas</span>'
        : '';
      const displayTime = c.lastAt || c.lastTime;
      const cleanName = String(c.name || '').trim();
      const cleanPeer = String(c.peer || '').trim();
      const hasDistinctName = Boolean(cleanName && cleanName !== cleanPeer);
      const displayTitle = cleanName || cleanPeer;
      const dirPrefix = c.lastDirection === 'inbound' ? 'Masuk: ' : 'Keluar: ';
      const isChecked = state.inboxSelectedPeers instanceof Set && state.inboxSelectedPeers.has(c.peer);
      const bulkCheckboxHtml = state.inboxBulkMode
        ? `<label class="min-h-[36px] min-w-[28px] inline-flex items-center justify-center shrink-0 cursor-pointer" data-inbox-check-wrap="1">
             <input type="checkbox" data-inbox-bulk-check="${escapeHtml(c.peer)}" aria-label="Pilih percakapan ${escapeHtml(displayTitle)}" class="app-checkbox" ${isChecked ? 'checked' : ''} />
           </label>`
        : '';
      const deleteInboxCardBtn = canDeleteSessionHistory(sid)
        ? `<div class="flex items-center pr-1.5 pl-0.5 shrink-0">
             <button
               type="button"
               data-delete-inbox-peer="${escapeHtml(c.peer)}"
               data-delete-inbox-name="${escapeHtml(displayTitle)}"
               title="Hapus riwayat chat ${escapeHtml(displayTitle)}"
               aria-label="Hapus riwayat chat ${escapeHtml(displayTitle)}"
               class="w-9 h-9 min-h-[36px] rounded-xl flex items-center justify-center app-text-muted hover:text-[var(--danger-text)] hover:bg-[var(--danger-surface)] transition-colors"
             >
               <i data-lucide="trash-2" class="w-4 h-4" aria-hidden="true"></i>
             </button>
           </div>`
        : '';
      const metaBadges = [slaBadge, handoffBadge, ticketBadge, assigneePill].filter(Boolean).join('');
      const secondaryInfoParts = [];
      if (hasDistinctName) secondaryInfoParts.push(escapeHtml(cleanPeer));
      secondaryInfoParts.push(`${Number(c.messageCount || 0)} pesan`);
      if (c.isOptedOut) secondaryInfoParts.push('Opt-Out');
      if (c.isMuted) secondaryInfoParts.push('Bisu');
      if (c.isArchived) secondaryInfoParts.push('Arsip');
      return `
        <div class="flex items-stretch gap-1.5">
          ${bulkCheckboxHtml}
          <div class="flex-1 min-w-0 rounded-xl border flex items-stretch overflow-hidden transition-colors ${activeCls}">
            <button type="button" data-inbox-peer="${escapeHtml(c.peer)}" class="flex-1 min-w-0 min-h-[44px] text-left px-3 py-2.5 text-xs flex items-start gap-2.5">
              <span class="w-9 h-9 rounded-full border flex items-center justify-center font-mono font-bold text-xs shrink-0 mt-0.5 ${avatarTone}" aria-hidden="true">${avatarInner}</span>
              <div class="min-w-0 flex-1 space-y-1">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-bold text-[13px] app-text-primary truncate">${escapeHtml(displayTitle)}</span>
                  <span class="inline-flex items-center gap-1 shrink-0">
                    ${unreadPill}
                  </span>
                </div>
                <div class="flex flex-wrap items-center gap-1 text-[11px]">
                  <span class="font-mono app-text-muted truncate">${hasDistinctName ? `${escapeHtml(cleanPeer)} | ` : ''}${displayTime ? `${escapeHtml(formatTime(displayTime))} | ` : ''}${Number(c.messageCount || 0)} pesan${c.isOptedOut ? ' | Opt-Out' : ''}${mutedTag}${archivedTag}</span>
                  ${metaBadges}
                </div>
                <p class="truncate app-text-secondary text-[11px]">${escapeHtml(dirPrefix)}${escapeHtml(c.lastMessage || '-')}</p>
              </div>
            </button>
            ${deleteInboxCardBtn}
          </div>
        </div>
      `;
    })
    .join('');

  const pg = state.inboxConvPagination;
  const remaining = Math.max(0, (pg.total || 0) - state.inboxConversations.length);
  const loadMoreHtml =
    pg.page < pg.totalPages && remaining > 0
      ? `<button type="button" id="btnInboxLoadMoreConvs" class="app-btn app-btn-xs app-btn-secondary w-full mt-1">Muat percakapan lainnya (${remaining} tersisa)</button>`
      : '';

  container.innerHTML = itemsHtml + loadMoreHtml;
  syncInboxBulkBarUi();
  refreshIcons(container);
}

export async function loadInboxConversations(page = 1, { append = false } = {}) {
  const sid = byId('inboxSessionSelect')?.value;
  const listEl = byId('inboxConversationsList');
  if (!sid) {
    state.inboxConversations = [];
    if (listEl) listEl.innerHTML = '<p class="text-xs app-text-muted py-4">Belum ada akun WhatsApp tersedia.</p>';
    return;
  }

  const token = inboxListTracker.next();
  try {
    const limit = Number(state.inboxConvPagination.limit) || 25;
    const params = new URLSearchParams({
      session_id: sid,
      page: String(page),
      limit: String(limit),
    });
    const qVal = byId('inboxSearchInput')?.value.trim() || '';
    if (qVal) params.set('q', qVal);
    if (state.inboxFilter?.unreadOnly) params.set('unreadOnly', 'true');
    if (state.inboxFilter?.assigned && state.inboxFilter.assigned !== 'all') {
      params.set('assigned', state.inboxFilter.assigned);
    }
    if (state.inboxFilter?.ticketStatus) {
      params.set('ticketStatus', state.inboxFilter.ticketStatus);
    }
    if (state.inboxFilter?.archived && state.inboxFilter.archived !== 'exclude') {
      params.set('archived', state.inboxFilter.archived);
    }
    if (state.inboxFilter?.slaFilter && state.inboxFilter.slaFilter !== 'all') {
      params.set('sla', state.inboxFilter.slaFilter);
    }

    const res = await apiFetch(`/api/messages/conversations?${params.toString()}`, {
      signal: inboxListTracker.signal(),
    });
    if (!inboxListTracker.isLatest(token)) return;

    const rows = res.data || [];
    rows.forEach((c) => {
      if (typeof c.unreadCount === 'number') {
        const key = getUnreadKey(sid, c.peer);
        if (c.unreadCount > 0) state.inboxUnreadMap.set(key, c.unreadCount);
        else state.inboxUnreadMap.delete(key);
      }
    });
    state.inboxConversations = append ? [...state.inboxConversations, ...rows] : rows;
    state.inboxConvPagination = res.pagination || {
      page,
      limit,
      total: state.inboxConversations.length,
      totalPages: 1,
    };
    state.dirty.inbox = false;
    state.loadedFlags.inbox = true;
    updateInboxUnreadBadge();
    renderInboxConversations();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !inboxListTracker.isLatest(token)) return;
    if (listEl) listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

async function hydrateLocalMediaElements(containerEl) {
  const mediaEls = containerEl.querySelectorAll('[data-media-log-id]');
  const trackThreadBottom =
    containerEl.id === 'inboxThreadContainer' || containerEl.id === 'historyThreadContainer';
  const wasNearBottom = trackThreadBottom
    ? containerEl.scrollHeight - containerEl.scrollTop - containerEl.clientHeight < 90
    : false;

  for (const mediaEl of mediaEls) {
    const logId = mediaEl.dataset.mediaLogId;
    const mediaIdx = mediaEl.dataset.mediaIndex || '0';
    if (!logId || mediaEl.dataset.loaded === '1') continue;
    mediaEl.dataset.loaded = '1';
    const cacheKey = `${logId}:${mediaIdx}`;
    if (state.missingMediaKeys instanceof Set && state.missingMediaKeys.has(cacheKey)) {
      markMediaMissingInDom(cacheKey);
      continue;
    }
    let objUrl = state.mediaObjectUrls.get(cacheKey);
    if (!objUrl) {
      try {
        const res = await fetch(
          `/api/messages/media/${encodeURIComponent(logId)}?index=${encodeURIComponent(mediaIdx)}`,
          {
            headers: state.apiKey ? { 'X-API-Key': state.apiKey } : {},
            credentials: 'same-origin',
          }
        );
        if (!res.ok) {
          if (res.status === 404 || res.status === 410) {
            markMediaMissingInDom(cacheKey);
          }
          continue;
        }
        const blob = await res.blob();
        objUrl = URL.createObjectURL(blob);
        if (state.mediaObjectUrls.size > 200) {
          const activeSrcs = new Set(
            Array.from(document.querySelectorAll('[data-media-log-id]'))
              .map((el) => el.getAttribute('src') || el.src)
              .filter(Boolean)
          );
          for (const key of state.mediaObjectUrls.keys()) {
            const url = state.mediaObjectUrls.get(key);
            if (!activeSrcs.has(url)) {
              URL.revokeObjectURL(url);
              state.mediaObjectUrls.delete(key);
              if (state.mediaObjectUrls.size <= 150) break;
            }
          }
        }
        state.mediaObjectUrls.set(cacheKey, objUrl);
      } catch {
        continue;
      }
    }
    if (mediaEl.tagName === 'IMG' && trackThreadBottom) {
      mediaEl.addEventListener(
        'load',
        () => {
          if (wasNearBottom) containerEl.scrollTop = containerEl.scrollHeight;
        },
        { once: true }
      );
    }
    mediaEl.src = objUrl;
    mediaEl.classList.remove('hidden');
  }
}

function renderInboxPeerHeader(conv) {
  const headerEl = byId('inboxActivePeerHeader');
  if (!headerEl || !conv) return;
  const isGroup = String(conv.peer || '').endsWith('@g.us');
  const assignOptions = [
    '<option value="">Belum ditugaskan</option>',
    ...(state.inboxAgents || []).map(
      (a) =>
        `<option value="${a.id}" ${Number(conv.assignedUserId) === Number(a.id) ? 'selected' : ''}>${escapeHtml(a.full_name || a.username)} (@${escapeHtml(a.username)})</option>`
    ),
  ].join('');
  const ticketVal = conv.ticketStatus || 'open';
  const showClaim = Boolean(state.currentUser?.id) && Number(conv.assignedUserId) !== Number(state.currentUser.id);
  const notesCount = Array.isArray(state.inboxNotes) ? state.inboxNotes.length : 0;
  const handoffUntilMs = conv.humanHandledUntil ? Date.parse(`${String(conv.humanHandledUntil).replace(' ', 'T')}Z`) : NaN;
  const handoffActive = Number.isFinite(handoffUntilMs) && handoffUntilMs > Date.now();
  const cleanName = String(conv.name || '').trim();
  const cleanPeer = String(conv.peer || '').trim();
  const hasDistinctName = Boolean(cleanName && cleanName !== cleanPeer);
  const displayTitle = cleanName || cleanPeer;
  const avatarInitial = isGroup
    ? '<i data-lucide="users" class="w-4 h-4" aria-hidden="true"></i>'
    : escapeHtml(displayTitle.charAt(0).toUpperCase() || '?');
  const optBtn = !isGroup
    ? `<button type="button" id="btnInboxToggleOptOut" class="app-btn app-btn-xs ${
        conv.isOptedOut ? 'app-btn-primary' : 'app-btn-amber'
      } shrink-0"><i data-lucide="${conv.isOptedOut ? 'check-circle' : 'ban'}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>${conv.isOptedOut ? 'Aktifkan (Opt-In)' : 'Opt-Out'}</span></button>`
    : '';
  const handoffBtn = !isGroup
    ? `<button type="button" data-inbox-toggle-handoff="${handoffActive ? '0' : '1'}" class="app-btn app-btn-xs ${
        handoffActive ? 'app-btn-amber' : 'app-btn-secondary'
      } shrink-0"><i data-lucide="${handoffActive ? 'bot' : 'user-check'}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>${handoffActive ? 'Aktifkan Bot' : 'Jeda Bot'}</span></button>`
    : '';
  const deletePeerBtn = canDeleteSessionHistory(conv.session_id || null)
    ? `<button type="button" id="btnInboxDeletePeer" class="app-btn app-btn-xs app-btn-danger shrink-0" title="Hapus seluruh riwayat chat percakapan ini"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span class="hidden xl:inline">Hapus</span></button>`
    : '';
  headerEl.innerHTML = `
    <div class="space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="min-w-0 flex items-center gap-2.5">
          <span class="w-8 h-8 rounded-full bg-[var(--brand-surface)] text-[var(--brand-surface-text)] border border-[var(--brand-border-soft)] flex items-center justify-center font-mono font-bold text-xs shrink-0" aria-hidden="true">${avatarInitial}</span>
          <div class="min-w-0 space-y-0.5">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-bold text-sm app-text-primary truncate">${escapeHtml(displayTitle)}</span>
              <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(conv.session_id)}</span>
              ${conv.isOptedOut ? '<span class="app-badge app-badge-danger text-[11px]">Opt-Out</span>' : ''}
              ${handoffActive ? '<span class="app-badge app-badge-sky text-[11px]">Mode Petugas Aktif</span>' : ''}
              ${conv.isMuted ? '<span class="app-badge app-badge-neutral text-[11px]">Dibisukan</span>' : ''}
              ${conv.isArchived ? '<span class="app-badge app-badge-amber text-[11px]">Arsip</span>' : ''}
            </div>
            ${hasDistinctName ? `<p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(cleanPeer)}</p>` : ''}
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1">
          <button type="button" data-inbox-toggle-notes="1" class="app-btn app-btn-xs app-btn-secondary shrink-0" title="Catatan internal tim">
            <i data-lucide="sticky-note" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>Catatan${notesCount > 0 ? ` (${notesCount})` : ''}</span>
          </button>
          <button type="button" data-inbox-open-profile="1" class="app-btn app-btn-xs app-btn-secondary shrink-0" title="Profil & blokir kontak">
            <i data-lucide="user" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>Profil</span>
          </button>
          ${handoffBtn}
          <button type="button" data-inbox-toggle-mute="1" class="app-btn app-btn-xs app-btn-secondary shrink-0" title="${conv.isMuted ? 'Bunyikan notifikasi obrolan ini' : 'Bisukan obrolan ini'}" aria-label="${conv.isMuted ? 'Bunyikan' : 'Bisukan'}">
            <i data-lucide="${conv.isMuted ? 'volume-2' : 'volume-x'}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span class="hidden 2xl:inline">${conv.isMuted ? 'Bunyikan' : 'Bisukan'}</span>
          </button>
          <button type="button" data-inbox-toggle-archive="1" class="app-btn app-btn-xs app-btn-secondary shrink-0" title="${conv.isArchived ? 'Keluarkan dari arsip' : 'Arsipkan obrolan'}" aria-label="${conv.isArchived ? 'Buka Arsip' : 'Arsipkan'}">
            <i data-lucide="archive" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span class="hidden 2xl:inline">${conv.isArchived ? 'Buka Arsip' : 'Arsipkan'}</span>
          </button>
          ${optBtn}
          ${deletePeerBtn}
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-3 pt-2 border-t border-[var(--border-subtle)] text-[11px]">
        <label class="inline-flex items-center gap-1.5">
          <span class="font-medium app-text-muted">Operator:</span>
          <select data-inbox-assign="1" aria-label="Tugaskan operator percakapan" class="app-input py-1 text-[11px] min-w-[155px]">${assignOptions}</select>
        </label>
        ${showClaim ? '<button type="button" data-inbox-claim="1" class="app-btn app-btn-xs app-btn-primary shrink-0">Klaim Tugas</button>' : ''}
        <label class="inline-flex items-center gap-1.5">
          <span class="font-medium app-text-muted">Status Tiket:</span>
          <select data-inbox-ticket-status="1" aria-label="Status tiket percakapan" class="app-input py-1 text-[11px]">
            <option value="open" ${ticketVal === 'open' ? 'selected' : ''}>Open</option>
            <option value="pending" ${ticketVal === 'pending' ? 'selected' : ''}>Pending</option>
            <option value="resolved" ${ticketVal === 'resolved' ? 'selected' : ''}>Resolved</option>
          </select>
        </label>
      </div>
    </div>
  `;
  refreshIcons(headerEl);
}

function clearInboxQuoteTarget() {
  state.inboxQuoteTarget = null;
  byId('inboxQuoteBanner')?.classList.add('hidden');
  if (byId('inboxQuotePreview')) byId('inboxQuotePreview').textContent = '';
}

function resetActiveInboxThreadUi(placeholderText = 'Pilih salah satu percakapan untuk membuka riwayat obrolan.') {
  if (state.inboxActiveConv) {
    emitInboxViewing(state.inboxActiveConv.session_id, state.inboxActiveConv.peer, false);
  }
  state.inboxActiveConv = null;
  state.inboxThread = [];
  state.inboxNotes = [];
  inboxNotesForceOpen = false;
  state.inboxThreadMeta = { hasMore: false, oldestId: null, loadingOlder: false };
  state.inboxMobileThreadOpen = false;
  clearInboxQuoteTarget();
  clearInboxMediaAttachment();
  setInboxReplyEnabled(false);
  renderInboxNotesPanel();
  renderInboxPresenceBanner();
  const headerEl = byId('inboxActivePeerHeader');
  if (headerEl) {
    headerEl.innerHTML = `<span class="text-xs app-text-muted">${escapeHtml(placeholderText)}</span>`;
  }
  syncInboxMobilePane();
  renderInboxThread();
}

export function clearActiveInboxSession(sessionId) {
  if (!sessionId) return;
  if (state.inboxActiveConv?.session_id === sessionId) {
    resetActiveInboxThreadUi('Sesi telah dihapus atau dicabut. Pilih akun/percakapan lain.');
  }
  if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
    loadInboxConversations(1);
  }
}

function setInboxQuoteTarget(waMessageId, previewText) {
  if (!waMessageId) return;
  state.inboxQuoteTarget = {
    waMessageId: String(waMessageId),
    preview: String(previewText || '[Pesan]'),
  };
  const banner = byId('inboxQuoteBanner');
  const prevEl = byId('inboxQuotePreview');
  if (prevEl) prevEl.textContent = state.inboxQuoteTarget.preview;
  banner?.classList.remove('hidden');
  byId('inboxReplyInput')?.focus();
}

function parseMessageReactionsMarkup(reactionsJson) {
  if (!reactionsJson) return '';
  let items = reactionsJson;
  if (typeof reactionsJson === 'string') {
    try {
      items = JSON.parse(reactionsJson);
    } catch {
      return '';
    }
  }
  if (!Array.isArray(items) || items.length === 0) return '';
  const counts = new Map();
  for (const r of items) {
    const emoji = String(r?.reaction || r?.emoji || r?.text || '').trim();
    if (!emoji) continue;
    counts.set(emoji, (counts.get(emoji) || 0) + 1);
  }
  if (counts.size === 0) return '';
  return `<div class="flex flex-wrap gap-1 pt-1">${Array.from(counts.entries())
    .map(([emoji, cnt]) => `<span class="px-1.5 py-0.5 rounded-full bg-black/10 text-[11px] font-mono">${escapeHtml(emoji)}${cnt > 1 ? ` ${cnt}` : ''}</span>`)
    .join('')}</div>`;
}

function formatStructuredInboxContent(m) {
  if (m.is_revoked) {
    return '<p class="italic opacity-80">Pesan ini telah ditarik / dihapus</p>';
  }
  const raw = formatMediaPlaceholderLabel(
    String(m.content || `[${m.message_type || 'pesan'}]`).trim(),
    getRowMediaList(m),
    m.media_filename || ''
  );
  if (raw.startsWith('[Lokasi')) {
    const inner = raw.slice(7, raw.endsWith(']') ? -1 : raw.length).replace(/^:\s*/, '').trim();
    const coordMatch = inner.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
    let label = inner.replace(/\(?-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\)?/, '').trim();
    if (!label && coordMatch) label = `${coordMatch[1]}, ${coordMatch[2]}`;
    const lat = coordMatch ? Number(coordMatch[1]) : NaN;
    const lng = coordMatch ? Number(coordMatch[2]) : NaN;
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    return `
      <div class="rounded-lg border border-current/20 bg-black/5 px-2.5 py-2 space-y-1">
        <div class="flex items-center gap-1.5 font-semibold">
          <i data-lucide="map-pin" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
          <span>Lokasi</span>
        </div>
        ${label ? `<p class="break-words opacity-90">${escapeHtml(label)}</p>` : ''}
        ${
          hasCoords
            ? `<a href="https://maps.google.com/?q=${encodeURIComponent(`${lat},${lng}`)}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 underline text-[11px] font-mono">Buka Peta (${escapeHtml(`${lat}, ${lng}`)})</a>`
            : ''
        }
      </div>
    `;
  }
  if (raw.startsWith('[Polling')) {
    const title = raw.slice(8, raw.endsWith(']') ? -1 : raw.length).replace(/^:\s*/, '').trim();
    const summary = m.poll_summary || null;
    const summaryOpts = Array.isArray(summary?.options) ? summary.options : [];
    const baseOptions =
      summaryOpts.length > 0
        ? summaryOpts
        : Array.isArray(m.poll_options)
          ? m.poll_options.map((name) => ({ name, count: 0 }))
          : [];
    const totalVotes = Number(summary?.totalVotes || 0);
    const totalVoters = Number(summary?.totalVoters || 0);
    const optionsHtml =
      baseOptions.length > 0
        ? `<ul class="space-y-1 pt-1">
             ${baseOptions
               .map((opt) => {
                 const optName = typeof opt === 'string' ? opt : opt?.name || '';
                 const count = Number(typeof opt === 'object' ? opt?.count || 0 : 0);
                 const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
                 return `<li class="space-y-0.5">
                   <div class="flex items-center justify-between gap-2 text-[11px]">
                     <span class="truncate">${escapeHtml(optName)}</span>
                     <span class="font-mono opacity-85 shrink-0">${count} suara${totalVotes > 0 ? ` (${pct}%)` : ''}</span>
                   </div>
                   <div class="w-full h-1.5 rounded-full bg-black/15 overflow-hidden">
                     <div class="h-full rounded-full bg-current/70" style="width:${pct}%"></div>
                   </div>
                 </li>`;
               })
               .join('')}
           </ul>`
        : '';
    return `
      <div class="rounded-lg border border-current/20 bg-black/5 px-2.5 py-2 space-y-1.5 min-w-[180px]">
        <div class="flex items-center justify-between gap-2 font-semibold">
          <span class="inline-flex items-center gap-1.5">
            <i data-lucide="bar-chart-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>Polling WhatsApp</span>
          </span>
          ${totalVoters > 0 ? `<span class="text-[11px] font-mono opacity-80">${totalVoters} pemilih</span>` : ''}
        </div>
        <p class="break-words opacity-95 font-medium">${escapeHtml(title || 'Polling interaktif')}</p>
        ${optionsHtml}
      </div>
    `;
  }
  if (raw.startsWith('[Panggilan')) {
    return `
      <div class="rounded-lg border border-current/20 bg-black/5 px-2.5 py-2 flex items-center gap-2">
        <i data-lucide="phone-off" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <p class="font-medium break-words">${escapeHtml(raw.slice(1, raw.endsWith(']') ? -1 : raw.length))}</p>
      </div>
    `;
  }
  if (raw.startsWith('[Kontak')) {
    const label = raw.slice(7, raw.endsWith(']') ? -1 : raw.length).replace(/^:\s*/, '').trim();
    return `
      <div class="rounded-lg border border-current/20 bg-black/5 px-2.5 py-2 flex items-center gap-2">
        <i data-lucide="contact" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <div class="min-w-0">
          <p class="font-semibold">Kartu Kontak (vCard)</p>
          <p class="break-words opacity-90">${escapeHtml(label || 'Kontak dibagikan')}</p>
        </div>
      </div>
    `;
  }
  return `<p class="whitespace-pre-wrap break-words leading-relaxed">${escapeHtml(raw)}</p>`;
}

function renderMessageBubbleHtml(m, { threadRows = [], mode = 'inbox', showSessionBadge = false } = {}) {
  const isOut = m.direction === 'outbound';
  const isHistory = mode === 'history';
  const wrapCls = isOut ? 'items-end' : 'items-start';
  const bubbleCls = isOut
    ? 'bg-[var(--bubble-out-bg)] text-[var(--bubble-out-text)] rounded-2xl rounded-tr-sm shadow-sm'
    : 'bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] rounded-2xl rounded-tl-sm shadow-xs';
  const senderLabel = m.sender_jid
    ? `<p class="text-[11px] font-mono opacity-85 font-semibold">Pengirim: ${escapeHtml(String(m.sender_jid).split('@')[0])}</p>`
    : '';
  const quotedSnippet = m.quoted_message_id
    ? m.quoted_preview || threadRows.find((x) => x.wa_message_id === m.quoted_message_id)?.content || ''
    : '';
  const quotedHeader = m.quoted_message_id
    ? `<p class="text-[11px] font-mono opacity-85 border-l-2 border-current/50 pl-2 truncate">Membalas: ${escapeHtml(
        quotedSnippet ? `"${String(quotedSnippet).slice(0, 64)}"` : String(m.quoted_message_id).slice(0, 32)
      )}</p>`
    : '';
  const mediaBlock = m.is_revoked ? '' : renderMediaListMarkup(m, getRowMediaList(m));
  const bubbleEnterCls = !isHistory && m.id != null && m.id === pendingBubbleAnimateId ? ' app-bubble-enter' : '';
  const trimmedContent = String(m.content || '').trim();
  const isPureMediaPlaceholder =
    Boolean(mediaBlock) &&
    (/^\[(?:\d+\s+)?Media:\s*[^\]]+\]$/i.test(trimmedContent) ||
      /^\[(?:document|image|audio|video|sticker|ptt|dokumen|gambar|audio|video|stiker|pesan)\]$/i.test(trimmedContent));
  const bodyText = isPureMediaPlaceholder ? '' : formatStructuredInboxContent(m);
  const reactionsBlock = parseMessageReactionsMarkup(m.reactions_json);
  const sessionTag =
    showSessionBadge && m.session_id
      ? `<span class="px-1.5 py-0.5 rounded bg-black/10 text-[11px] font-mono">${escapeHtml(m.session_id)}</span>`
      : '';
  const triggerTag =
    isHistory && (m.triggered_by || m.api_key_prefix)
      ? `<span class="px-1.5 py-0.5 rounded bg-black/10 text-[11px] font-mono">${escapeHtml(m.triggered_by || '')}${m.api_key_prefix ? ` (${escapeHtml(m.api_key_prefix)})` : ''}</span>`
      : '';
  const errorLine =
    isHistory && m.error_message
      ? `<p class="mt-1 rounded-lg bg-black/15 px-2 py-1 text-[11px] font-medium break-words">Error: ${escapeHtml(m.error_message)}</p>`
      : '';

  const retryInline =
    isOut && m.status === 'failed' && m.id
      ? `<button type="button" data-retry-log="${m.id}" class="underline font-bold ml-1.5 inline-flex items-center">Kirim Ulang</button>`
      : '';

  let actionControls = '';
  const isQueuedOrProc = ['queued', 'processing'].includes(String(m.status || '').toLowerCase());
  const canDeleteBubble = Boolean(m.id && !isQueuedOrProc && canDeleteSessionHistory(m.session_id));
  const microActionCls = 'inline-flex items-center gap-1 opacity-85 hover:opacity-100 rounded px-1.5 py-0.5 hover:bg-black/10 transition-colors';
  if (isHistory) {
    const cancelBtn =
      isOut && m.status === 'queued' && m.id
        ? `<button type="button" data-cancel-log="${m.id}" class="${microActionCls} font-semibold">Batalkan</button>`
        : '';
    const detailBtn = m.id
      ? `<button type="button" data-detail-log="${m.id}" class="${microActionCls}">Detail</button>`
      : '';
    const deleteBubbleBtn = canDeleteBubble
      ? `<button type="button" data-delete-log="${m.id}" class="${microActionCls}">Hapus</button>`
      : '';
    if (cancelBtn || detailBtn || deleteBubbleBtn) {
      actionControls = `<span class="inline-flex flex-wrap items-center gap-1">${cancelBtn}${detailBtn}${deleteBubbleBtn}</span>`;
    }
  } else {
    const canInteractWa = Boolean(m.wa_message_id) && !m.is_revoked;
    const canEdit = canInteractWa && isOut && (!m.message_type || m.message_type === 'text');
    const starBtn = m.id
      ? `<button type="button" data-star-msg="${escapeHtml(m.id)}" data-star-wa="${escapeHtml(m.wa_message_id || '')}" data-star-next="${m.is_starred ? '0' : '1'}" title="${m.is_starred ? 'Hapus bintang pesan' : 'Tandai bintang pesan'}" class="${microActionCls} ${m.is_starred ? 'text-amber-300 font-bold opacity-100' : ''}"><i data-lucide="star" class="w-3 h-3" aria-hidden="true"></i><span>${m.is_starred ? 'Berbintang' : 'Bintang'}</span></button>`
      : '';
    const waControls = canInteractWa
      ? `<button type="button" data-quote-msg="${escapeHtml(m.wa_message_id)}" data-quote-text="${escapeHtml((m.content || `[${m.message_type}]`).slice(0, 80))}" title="Balas pesan ini" class="${microActionCls}"><i data-lucide="reply" class="w-3 h-3" aria-hidden="true"></i><span>Balas</span></button>
         <button type="button" data-react-msg="${escapeHtml(m.wa_message_id)}" title="Kirim reaksi emoji" class="${microActionCls}"><i data-lucide="smile-plus" class="w-3 h-3" aria-hidden="true"></i><span>Reaksi</span></button>
         ${canEdit ? `<button type="button" data-edit-msg="${escapeHtml(m.wa_message_id)}" data-edit-text="${escapeHtml(m.content || '')}" title="Edit teks pesan terkirim" class="${microActionCls}"><i data-lucide="pencil" class="w-3 h-3" aria-hidden="true"></i><span>Ubah</span></button>` : ''}
         <button type="button" data-forward-msg="${escapeHtml(m.wa_message_id)}" title="Teruskan pesan ke kontak lain" class="${microActionCls}"><i data-lucide="forward" class="w-3 h-3" aria-hidden="true"></i><span>Teruskan</span></button>
         ${isOut ? `<button type="button" data-revoke-msg="${escapeHtml(m.wa_message_id)}" title="Tarik atau hapus pesan" class="${microActionCls}"><i data-lucide="undo-2" class="w-3 h-3" aria-hidden="true"></i><span>Tarik</span></button>` : ''}`
      : '';
    const deleteInboxBubbleBtn = canDeleteBubble
      ? `<button type="button" data-delete-log="${m.id}" title="Hapus catatan pesan ini dari riwayat" class="${microActionCls}"><i data-lucide="trash-2" class="w-3 h-3" aria-hidden="true"></i><span>Hapus</span></button>`
      : '';
    if (starBtn || waControls || deleteInboxBubbleBtn) {
      actionControls = `<span class="inline-flex flex-wrap items-center gap-1">${starBtn}${waControls}${deleteInboxBubbleBtn}</span>`;
    }
  }

  return `
    <div data-msg-row-id="${escapeHtml(m.id ?? '')}" class="flex flex-col ${wrapCls}${bubbleEnterCls}">
      <div class="max-w-[85%] sm:max-w-[78%] px-3.5 py-2.5 text-xs space-y-1.5 ${bubbleCls}">
        ${senderLabel}
        ${quotedHeader}
        ${mediaBlock}
        ${bodyText}
        ${errorLine}
        ${reactionsBlock}
        <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] opacity-90 font-mono tabular-nums pt-1.5 border-t border-current/15">
          <span class="inline-flex flex-wrap items-center gap-1.5">${sessionTag}${triggerTag}<span>${escapeHtml(formatTime(m.created_at))} | ${escapeHtml(formatStatusLabel(m.status))}${m.edited_at ? ' (diedit)' : ''}</span></span>
          <span class="inline-flex flex-wrap items-center gap-1">${retryInline}${actionControls}</span>
        </div>
      </div>
    </div>
  `;
}

function renderSingleInboxBubbleHtml(m) {
  return renderMessageBubbleHtml(m, { threadRows: state.inboxThread, mode: 'inbox', showSessionBadge: false });
}

function syncInboxScrollBottomBtn() {
  const container = byId('inboxThreadContainer');
  const btn = byId('btnInboxScrollBottom');
  if (!container || !btn) return;
  const distFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
  btn.classList.toggle('hidden', state.inboxThread.length === 0 || distFromBottom <= 140);
}

export function renderInboxThread({ scrollMode = 'bottom' } = {}) {
  const container = byId('inboxThreadContainer');
  if (!container) return;
  if (state.inboxThread.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-6 text-center">Belum ada pesan pada utas ini.</p>';
    return;
  }

  const prevScrollHeight = container.scrollHeight;
  const prevScrollTop = container.scrollTop;

  const searchQuery = byId('inboxThreadSearchInput')?.value.trim().toLowerCase() || '';
  const visibleMessages = state.inboxThread.filter((m) => {
    if (state.inboxStarredOnly && !m.is_starred) return false;
    if (searchQuery) {
      return `${m.content || ''} ${m.media_filename || ''} ${m.message_type || ''} ${m.sender_jid || ''}`
        .toLowerCase()
        .includes(searchQuery);
    }
    return true;
  });

  const olderBtnHtml = state.inboxThreadMeta.hasMore && !searchQuery && !state.inboxStarredOnly
    ? `<div class="flex justify-center pb-1"><button type="button" id="btnInboxLoadOlder" ${state.inboxThreadMeta.loadingOlder ? 'disabled' : ''} class="app-btn app-btn-xs app-btn-secondary">${state.inboxThreadMeta.loadingOlder ? 'Memuat pesan lama...' : 'Muat pesan lebih lama'}</button></div>`
    : '';

  const messagesHtml =
    visibleMessages.length === 0
      ? '<p class="text-xs app-text-muted py-6 text-center">Tidak ada pesan yang cocok dengan kata kunci pencarian.</p>'
      : visibleMessages.map(renderSingleInboxBubbleHtml).join('');

  container.innerHTML = olderBtnHtml + messagesHtml;
  pendingBubbleAnimateId = null;
  hydrateLocalMediaElements(container);
  refreshIcons(container);

  if (scrollMode === 'preserve') {
    const delta = container.scrollHeight - prevScrollHeight;
    container.scrollTop = prevScrollTop + Math.max(0, delta);
  } else if (scrollMode === 'keep') {
    container.scrollTop = prevScrollTop;
  } else if (scrollMode === 'bottom') {
    container.scrollTop = container.scrollHeight;
  }
  syncInboxScrollBottomBtn();
}

async function markActivePeerReadOnServer(sid, peer) {
  const maxId = state.inboxThread.reduce((acc, m) => Math.max(acc, Number(m.id || 0)), 0);
  try {
    await apiFetch('/api/messages/inbox/read', {
      method: 'POST',
      body: JSON.stringify({ session_id: sid, peer, ...(maxId > 0 ? { lastReadLogId: maxId } : {}) }),
    });
    loadInboxUnreadSummary({ force: true });
  } catch {}
}

function buildThreadQueryString(sid, { limit = 40, beforeId = null } = {}) {
  const params = new URLSearchParams({
    session_id: sid,
    limit: String(limit),
  });
  if (beforeId) params.set('beforeId', String(beforeId));
  const qVal = byId('inboxThreadSearchInput')?.value.trim() || '';
  if (qVal) params.set('q', qVal);
  if (state.inboxStarredOnly) params.set('starredOnly', 'true');
  return params.toString();
}

async function reloadInboxThreadFromServer({ scrollMode = 'keep' } = {}) {
  const conv = state.inboxActiveConv;
  if (!conv) return;
  const token = inboxThreadTracker.next();
  try {
    const qs = buildThreadQueryString(conv.session_id, { limit: 60 });
    const res = await apiFetch(`/api/messages/conversations/${encodeURIComponent(conv.peer)}?${qs}`, {
      signal: inboxThreadTracker.signal(),
    });
    if (!inboxThreadTracker.isLatest(token)) return;
    state.inboxThread = res.data || [];
    state.inboxThreadMeta = {
      hasMore: Boolean(res.pagination?.hasMore),
      oldestId: res.pagination?.oldestId || state.inboxThread[0]?.id || null,
      loadingOlder: false,
    };
    renderInboxThread({ scrollMode });
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !inboxThreadTracker.isLatest(token)) return;
    showToast(`Gagal mencari pesan: ${err.message}`, 'error');
  }
}

async function refreshActiveInboxTail(sid, peer) {
  const qs = buildThreadQueryString(sid, { limit: 40 });
  const res = await apiFetch(`/api/messages/conversations/${encodeURIComponent(peer)}?${qs}`);
  const incoming = res.data || [];
  const byIdMap = new Map(state.inboxThread.map((m) => [m.id, m]));
  for (const row of incoming) {
    byIdMap.set(row.id, row);
  }
  state.inboxThread = Array.from(byIdMap.values()).sort((a, b) => Number(a.id || 0) - Number(b.id || 0));
  if (state.inboxThread.length > 0 && !state.inboxThreadMeta.oldestId) {
    state.inboxThreadMeta.oldestId = state.inboxThread[0].id;
  }
  renderInboxThread({ scrollMode: 'bottom' });
}

export async function openInboxThread(peer) {
  const sid = byId('inboxSessionSelect').value;
  if (!sid || !peer) return;
  if (state.inboxActiveConv && (state.inboxActiveConv.session_id !== sid || state.inboxActiveConv.peer !== peer)) {
    emitInboxViewing(state.inboxActiveConv.session_id, state.inboxActiveConv.peer, false);
  }
  const unreadKey = getUnreadKey(sid, peer);
  const clearedCount = Number(state.inboxUnreadMap.get(unreadKey) || 0);
  state.inboxUnreadMap.delete(unreadKey);
  if (clearedCount > 0 && state.inboxSessionUnreadTotals instanceof Map && state.inboxSessionUnreadTotals.has(sid)) {
    const prevSess = Number(state.inboxSessionUnreadTotals.get(sid) || 0);
    state.inboxSessionUnreadTotals.set(sid, Math.max(0, prevSess - clearedCount));
  }
  updateInboxUnreadBadge();

  const conv = state.inboxConversations.find((c) => c.peer === peer) || { peer, session_id: sid };
  state.inboxActiveConv = { ...conv, session_id: sid };
  state.inboxNotes = [];
  inboxNotesForceOpen = false;
  state.inboxMobileThreadOpen = true;
  state.inboxThreadMeta = { hasMore: false, oldestId: null, loadingOlder: false };
  clearInboxQuoteTarget();
  state.inboxStarredOnly = false;
  const starFilterBtn = byId('btnToggleInboxStarred');
  if (starFilterBtn) {
    starFilterBtn.setAttribute('aria-pressed', 'false');
    starFilterBtn.classList.remove('is-active');
  }
  if (byId('inboxThreadSearchInput')) byId('inboxThreadSearchInput').value = '';
  syncInboxMobilePane();
  renderInboxConversations();
  renderInboxPresenceBanner();

  await ensureInboxAgents(sid);
  renderInboxPeerHeader(state.inboxActiveConv);
  setInboxReplyEnabled(true);
  const replyEl = byId('inboxReplyInput');
  if (replyEl) replyEl.value = loadInboxDraft(sid, peer);
  if (byId('inboxTemplateSelect')) byId('inboxTemplateSelect').value = '';
  emitInboxViewing(sid, peer, true);

  const threadEl = byId('inboxThreadContainer');
  threadEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Memuat percakapan...</p>';
  const token = inboxThreadTracker.next();

  try {
    const [res, notesRes] = await Promise.all([
      apiFetch(
        `/api/messages/conversations/${encodeURIComponent(peer)}?session_id=${encodeURIComponent(sid)}&limit=40`,
        { signal: inboxThreadTracker.signal() }
      ),
      apiFetch(
        `/api/messages/conversations/${encodeURIComponent(peer)}/notes?session_id=${encodeURIComponent(sid)}`,
        { signal: inboxThreadTracker.signal() }
      ).catch(() => ({ data: [] })),
    ]);
    if (!inboxThreadTracker.isLatest(token)) return;
    state.inboxThread = res.data || [];
    state.inboxNotes = Array.isArray(notesRes?.data) ? notesRes.data : [];
    if (res.meta) {
      state.inboxActiveConv = {
        ...state.inboxActiveConv,
        assignedUserId: res.meta.assigned_user_id ?? null,
        assignedUsername: res.meta.assigned_username || null,
        assignedFullName: res.meta.assigned_full_name || null,
        ticketStatus: res.meta.ticket_status || 'open',
        isArchived: Boolean(res.meta.is_archived),
        isMuted: Boolean(res.meta.is_muted),
      };
    }
    state.inboxThreadMeta = {
      hasMore: Boolean(res.pagination?.hasMore),
      oldestId: res.pagination?.oldestId || state.inboxThread[0]?.id || null,
      loadingOlder: false,
    };
    renderInboxPeerHeader(state.inboxActiveConv);
    renderInboxNotesPanel();
    renderInboxThread({ scrollMode: 'bottom' });
    markActivePeerReadOnServer(sid, peer);
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !inboxThreadTracker.isLatest(token)) return;
    threadEl.innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

async function loadOlderInboxMessages() {
  const conv = state.inboxActiveConv;
  if (!conv || !state.inboxThreadMeta.hasMore || !state.inboxThreadMeta.oldestId || state.inboxThreadMeta.loadingOlder) {
    return;
  }
  state.inboxThreadMeta.loadingOlder = true;
  renderInboxThread({ scrollMode: 'keep' });

  const token = inboxThreadTracker.next();
  try {
    const qs = buildThreadQueryString(conv.session_id, {
      limit: 40,
      beforeId: state.inboxThreadMeta.oldestId,
    });
    const res = await apiFetch(
      `/api/messages/conversations/${encodeURIComponent(conv.peer)}?${qs}`
    );
    if (!inboxThreadTracker.isLatest(token)) return;

    const olderRows = res.data || [];
    const existingIds = new Set(state.inboxThread.map((m) => m.id));
    const prepended = olderRows.filter((m) => !existingIds.has(m.id));
    state.inboxThread = [...prepended, ...state.inboxThread];
    state.inboxThreadMeta = {
      hasMore: Boolean(res.pagination?.hasMore),
      oldestId: res.pagination?.oldestId || state.inboxThread[0]?.id || null,
      loadingOlder: false,
    };
    renderInboxThread({ scrollMode: 'preserve' });
  } catch (err) {
    state.inboxThreadMeta.loadingOlder = false;
    renderInboxThread({ scrollMode: 'keep' });
    showToast(`Gagal memuat pesan lama: ${err.message}`, 'error');
  }
}

const scheduleInboxListRefresh = debounce(() => {
  if (state.authType && state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
    loadInboxConversations(1);
  }
}, 900);

export function handlePollVoteEvent(payload) {
  if (!payload || !payload.session_id) return;
  const opts = Array.isArray(payload.selectedOptions)
    ? payload.selectedOptions.map((o) => o?.name || String(o || '')).filter(Boolean).join(', ')
    : '';
  const viewingSameSession =
    state.activeView === 'riwayat' &&
    state.activeRiwayatSubtab === 'inbox' &&
    state.inboxActiveConv?.session_id === payload.session_id;
  if (viewingSameSession) {
    showToast(`Suara poll baru${opts ? `: ${opts}` : ''}`, 'info');
    if (
      payload.parentMessageId &&
      state.inboxThread.some((m) => m.wa_message_id === payload.parentMessageId)
    ) {
      refreshActiveInboxTail(state.inboxActiveConv.session_id, state.inboxActiveConv.peer);
    }
  }
}

export function handleLiveMessageForInbox(logRow, isNewMessage) {
  if (!logRow) return;
  const incomingPeer = canonicalPeerKeyClient(logRow.target_number);
  const viewingInbox = state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox';
  const activeMatches =
    viewingInbox &&
    state.inboxActiveConv?.session_id === logRow.session_id &&
    state.inboxActiveConv?.peer === incomingPeer;

  if (isNewMessage && logRow.direction === 'inbound') {
    if (!activeMatches) {
      const key = getUnreadKey(logRow.session_id, incomingPeer);
      state.inboxUnreadMap.set(key, (state.inboxUnreadMap.get(key) || 0) + 1);
      if (state.inboxSessionUnreadTotals instanceof Map) {
        state.inboxSessionUnreadTotals.set(
          logRow.session_id,
          Number(state.inboxSessionUnreadTotals.get(logRow.session_id) || 0) + 1
        );
      }
      updateInboxUnreadBadge();
    }
    if (state.inboxNotifyEnabled && (!activeMatches || document.hidden)) {
      try {
        if (typeof window.Notification === 'function' && window.Notification.permission === 'granted') {
          new window.Notification(`Pesan WA baru (${logRow.session_id})`, {
            body: `${incomingPeer}: ${String(logRow.content || '[Media]').slice(0, 80)}`,
            tag: `wa-inbox-${logRow.session_id}-${incomingPeer}`,
          });
        }
      } catch {}
    }
    if (state.inboxChimeEnabled && (!activeMatches || document.hidden)) {
      playInboxChime();
    }
  }

  if (!viewingInbox) return;
  if (byId('inboxSessionSelect')?.value !== logRow.session_id) return;

  const activePeer = state.inboxActiveConv?.peer;

  if (activePeer && incomingPeer === activePeer) {
    const container = byId('inboxThreadContainer');
    const nearBottom = container
      ? container.scrollHeight - container.scrollTop - container.clientHeight < 90
      : true;
    const threadSearchQ = byId('inboxThreadSearchInput')?.value.trim() || '';
    const idx = state.inboxThread.findIndex((m) => m.id === logRow.id);
    if (idx !== -1) {
      const updatedMsg = { ...state.inboxThread[idx], ...logRow };
      state.inboxThread[idx] = updatedMsg;
      const existingNode =
        !threadSearchQ && container && updatedMsg.id != null
          ? container.querySelector(`[data-msg-row-id="${CSS?.escape ? CSS.escape(String(updatedMsg.id)) : String(updatedMsg.id)}"]`)
          : null;
      if (existingNode) {
        const prevScrollTop = container.scrollTop;
        const tpl = document.createElement('template');
        tpl.innerHTML = renderSingleInboxBubbleHtml(updatedMsg).trim();
        const nextNode = tpl.content.firstElementChild;
        if (nextNode) {
          existingNode.replaceWith(nextNode);
          hydrateLocalMediaElements(nextNode);
          refreshIcons(nextNode);
          if (nearBottom) container.scrollTop = container.scrollHeight;
          else container.scrollTop = prevScrollTop;
        }
      } else {
        renderInboxThread({ scrollMode: nearBottom ? 'bottom' : 'keep' });
      }
    } else if (isNewMessage || logRow.direction === 'outbound') {
      state.inboxThread.push(logRow);
      pendingBubbleAnimateId = logRow.id ?? null;
      if (!threadSearchQ && container && container.querySelector('[data-msg-row-id]')) {
        const prevScrollTop = container.scrollTop;
        const bubbleHtml = renderSingleInboxBubbleHtml(logRow).trim();
        pendingBubbleAnimateId = null;
        container.insertAdjacentHTML('beforeend', bubbleHtml);
        const insertedNode = container.lastElementChild;
        if (insertedNode) {
          hydrateLocalMediaElements(insertedNode);
          refreshIcons(insertedNode);
        }
        if (nearBottom) container.scrollTop = container.scrollHeight;
        else container.scrollTop = prevScrollTop;
      } else {
        renderInboxThread({ scrollMode: nearBottom ? 'bottom' : 'keep' });
      }
    }
    if (isNewMessage && logRow.direction === 'inbound') {
      markActivePeerReadOnServer(logRow.session_id, incomingPeer);
    }
  }

  // Update cached conversation card in place while honoring active filters
  const convIdx = state.inboxConversations.findIndex(
    (c) => c.session_id === logRow.session_id && (canonicalPeerKeyClient(c.peer) || c.peer) === incomingPeer
  );
  if (convIdx !== -1) {
    if (!isNewMessage) {
      return;
    }
    const existing = state.inboxConversations[convIdx];
    const nextTimestamp = logRow.created_at || new Date().toISOString();
    const updated = {
      ...existing,
      lastDirection: logRow.direction,
      lastMessage: logRow.content || `[${logRow.message_type || 'media'}]`,
      lastAt: nextTimestamp,
      lastTime: nextTimestamp,
      messageCount: Number(existing.messageCount || 0) + 1,
    };
    const searchQ = byId('inboxSearchInput')?.value.trim().toLowerCase() || '';
    const matchesSearch =
      !searchQ ||
      `${updated.peer || ''} ${updated.name || ''} ${updated.lastMessage || ''}`.toLowerCase().includes(searchQ);
    state.inboxConversations.splice(convIdx, 1);
    if (matchesSearch) {
      state.inboxConversations.unshift(updated);
    }
    renderInboxConversations();
  } else if (isNewMessage) {
    scheduleInboxListRefresh();
  }
}

async function fireInboxSwal(options = {}) {
  if (!window.Swal || typeof window.Swal.fire !== 'function') return null;
  const extraInputCls =
    options.input === 'select'
      ? 'app-swal-select'
      : options.input === 'textarea'
        ? 'app-textarea text-xs'
        : 'app-swal-input';
  return window.Swal.fire({
    showCancelButton: true,
    cancelButtonText: 'Batal',
    confirmButtonText: 'Kirim',
    buttonsStyling: false,
    ...options,
    customClass: {
      popup: 'app-swal-popup',
      title: 'app-swal-title',
      htmlContainer: 'app-swal-text',
      input: extraInputCls,
      inputLabel: 'app-swal-input-label',
      actions: 'app-swal-actions',
      confirmButton: 'app-btn app-btn-primary text-xs',
      cancelButton: 'app-btn app-btn-secondary text-xs',
      ...(options.customClass || {}),
    },
  });
}

export function bindHistoryEvents() {
  initPaginationBar(byId('historyPaginationBar'), {
    idPrefix: 'hist',
    defaultLimit: state.historyGroupedPagination.limit || state.historyPagination.limit,
    ariaLabel: 'Navigasi halaman riwayat pesan',
    onPageChange: (page) => loadHistoryTable(page),
    onLimitChange: (limit) => {
      state.historyPagination.limit = limit;
      state.historyGroupedPagination.limit = limit;
      loadHistoryTable(1);
    },
  });

  byId('btnRefreshQueueControls')?.addEventListener('click', loadQueueControls);

  let activeQueueInspectSid = '';
  const loadQueueJobsIntoModal = async (sessionId) => {
    if (!sessionId) return;
    activeQueueInspectSid = sessionId;
    if (byId('queueJobsSubtitle')) byId('queueJobsSubtitle').textContent = `Sesi: ${sessionId}`;
    const listEl = byId('queueJobsListContainer');
    if (listEl) listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Memuat daftar antrean...</p>';
    try {
      const res = await apiFetch(`/api/messages/queues/${encodeURIComponent(sessionId)}/jobs?limit=50`);
      const rows = res.data || [];
      if (!listEl) return;
      if (rows.length === 0) {
        listEl.innerHTML = '<p class="text-xs app-text-muted py-5 text-center">Antrean sesi ini saat ini kosong.</p>';
        return;
      }
      listEl.innerHTML = rows
        .map((j) => {
          const logId = j.logId || j.id;
          const statusVal = j.state || j.status || 'queued';
          const canCancel = Boolean(logId) && ['waiting', 'delayed', 'queued'].includes(statusVal);
          const previewTxt = j.preview || j.content || '';
          return `
            <div class="app-subcard p-3 flex items-center justify-between gap-2 text-xs">
              <div class="min-w-0 space-y-0.5">
                <p class="font-semibold app-text-primary truncate">${escapeHtml(j.to || j.target_number || '-')} <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(statusVal)}</span></p>
                <p class="font-mono text-[11px] app-text-muted">Job: ${escapeHtml(j.job_id || j.jobId || '-')} ${logId ? `| Log #${logId}` : ''}</p>
                ${previewTxt ? `<p class="app-text-secondary truncate">${escapeHtml(previewTxt)}</p>` : ''}
              </div>
              ${
                canCancel
                  ? `<button type="button" data-cancel-queue-log="${logId}" class="app-btn app-btn-xs app-btn-amber shrink-0">Batalkan</button>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
    } catch (err) {
      if (listEl) listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">${escapeHtml(err.message)}</p>`;
    }
  };

  byId('btnRefreshQueueJobsModal')?.addEventListener('click', () => {
    if (activeQueueInspectSid) loadQueueJobsIntoModal(activeQueueInspectSid);
  });

  byId('queueJobsListContainer')?.addEventListener('click', (e) => {
    const cancelBtn = e.target.closest('button[data-cancel-queue-log]');
    if (!cancelBtn) return;
    const logId = cancelBtn.dataset.cancelQueueLog;
    openConfirmModal('Batalkan Pekerjaan Antrean', `Batalkan pengiriman pesan Log #${logId} sebelum dikirim?`, async () => {
      try {
        await apiFetch(`/api/messages/logs/${encodeURIComponent(logId)}/cancel`, { method: 'POST' });
        showToast(`Pesan #${logId} dibatalkan dari antrean`, 'success');
        await loadQueueJobsIntoModal(activeQueueInspectSid);
        await loadQueueControls();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  byId('queueControlsGrid')?.addEventListener('click', async (e) => {
    const inspectBtn = e.target.closest('button[data-queue-inspect]');
    if (inspectBtn) {
      openModal('queueJobsModal');
      await loadQueueJobsIntoModal(inspectBtn.dataset.queueInspect);
      return;
    }
    const btn = e.target.closest('button[data-queue-action]');
    if (!btn) return;
    const action = btn.dataset.queueAction;
    const sid = btn.dataset.id;
    const exec = async () => {
      try {
        await apiFetch(`/api/messages/queues/${encodeURIComponent(sid)}/${action}`, { method: 'POST' });
        showToast(`Antrean ${sid}: ${action} berhasil`, 'success');
        await loadSessions({ silent: true });
        renderQueueControls();
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
    if (action === 'drain') {
      openConfirmModal(
        'Kosongkan Antrean Sesi',
        `Semua pesan berstatus queued di antrean "${sid}" akan dibatalkan.`,
        exec
      );
    } else {
      await exec();
    }
  });

  const reloadCurrentHistoryState = async ({ reloadThread = true } = {}) => {
    const activePage =
      state.historyViewMode === 'flat'
        ? state.historyPagination.page
        : state.historyGroupedPagination.page;
    const tasks = [loadHistoryTable(activePage)];
    if (reloadThread && state.historyViewMode === 'grouped' && state.historyActiveGroup) {
      tasks.push(
        openHistoryPeerThread(state.historyActiveGroup.peer_key, state.historyActiveGroup.session_id, {
          keepApplyFilters: true,
          scrollMode: 'keep',
        })
      );
    }
    await Promise.all(tasks);
  };

  byId('btnHistoryModeGrouped')?.addEventListener('click', () => {
    if (state.historyViewMode === 'grouped') return;
    state.historyViewMode = 'grouped';
    syncHistoryLayoutMode();
    loadHistoryTable(1);
  });

  byId('btnHistoryModeFlat')?.addEventListener('click', () => {
    if (state.historyViewMode === 'flat') return;
    state.historyViewMode = 'flat';
    state.historyMobileThreadOpen = false;
    syncHistoryLayoutMode();
    loadHistoryTable(1);
  });

  byId('histGroupScopeSelect')?.addEventListener('change', (e) => {
    state.historyGroupScope = e.target.value === 'peer' ? 'peer' : 'session_peer';
    state.historyActiveGroup = null;
    state.historyThread = [];
    state.historyMobileThreadOpen = false;
    loadHistoryTable(1);
  });

  byId('btnHistoryThreadBack')?.addEventListener('click', () => {
    state.historyMobileThreadOpen = false;
    syncHistoryLayoutMode();
  });

  byId('historyFilterForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await loadHistoryTable(1);
    if (state.historyViewMode === 'grouped' && state.historyActiveGroup) {
      await openHistoryPeerThread(state.historyActiveGroup.peer_key, state.historyActiveGroup.session_id, {
        keepApplyFilters: true,
        scrollMode: 'bottom',
      });
    }
  });

  const debouncedHistorySearch = debounce(async () => {
    await loadHistoryTable(1);
    if (state.historyViewMode === 'grouped' && state.historyActiveGroup) {
      await openHistoryPeerThread(state.historyActiveGroup.peer_key, state.historyActiveGroup.session_id, {
        keepApplyFilters: true,
        scrollMode: 'bottom',
      });
    }
  }, 300);
  byId('histQueryInput')?.addEventListener('input', debouncedHistorySearch);
  ['histSessionSelect', 'histSourceSelect', 'histStatusSelect', 'histDirectionSelect', 'histDateFrom', 'histDateTo'].forEach((id) => {
    byId(id)?.addEventListener('change', async () => {
      await loadHistoryTable(1);
      if (state.historyViewMode === 'grouped' && state.historyActiveGroup) {
        await openHistoryPeerThread(state.historyActiveGroup.peer_key, state.historyActiveGroup.session_id, {
          keepApplyFilters: true,
          scrollMode: 'bottom',
        });
      }
    });
  });

  byId('btnResetHistoryFilter')?.addEventListener('click', async () => {
    byId('histQueryInput').value = '';
    byId('histSessionSelect').value = '';
    if (byId('histSourceSelect')) byId('histSourceSelect').value = '';
    byId('histStatusSelect').value = '';
    if (byId('histDirectionSelect')) byId('histDirectionSelect').value = 'outbound';
    byId('histDateFrom').value = '';
    byId('histDateTo').value = '';
    await loadHistoryTable(1);
    if (state.historyViewMode === 'grouped' && state.historyActiveGroup) {
      await openHistoryPeerThread(state.historyActiveGroup.peer_key, state.historyActiveGroup.session_id, {
        keepApplyFilters: false,
        scrollMode: 'bottom',
      });
    }
  });

  const executeRetry = async (logId) => {
    try {
      await apiFetch(`/api/messages/retry/${logId}`, { method: 'POST' });
      showToast('Pesan dimasukkan kembali ke antrean', 'success');
      await reloadCurrentHistoryState({ reloadThread: true });
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  const executeCancelLog = async (logId) => {
    openConfirmModal('Batalkan Pengiriman Terantre', `Batalkan pesan berstatus queued (#${logId})?`, async () => {
      try {
        await apiFetch(`/api/messages/logs/${encodeURIComponent(logId)}/cancel`, { method: 'POST' });
        showToast(`Pesan #${logId} dibatalkan`, 'success');
        await Promise.all([reloadCurrentHistoryState({ reloadThread: true }), loadQueueControls()]);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  };

  const refreshAfterHistoryDelete = async ({
    deletedPeer = null,
    deletedPeers = null,
    deletedSessionId = null,
    skippedQueuedCount = 0,
  } = {}) => {
    if (state.historySelectedIds instanceof Set) state.historySelectedIds.clear();
    if (state.historySelectedFailedIds instanceof Set) state.historySelectedFailedIds.clear();
    const targetPeerKeys = new Set(
      [deletedPeer, ...(Array.isArray(deletedPeers) ? deletedPeers : [])]
        .filter(Boolean)
        .map((p) => canonicalPeerKeyClient(p) || p)
    );
    if (targetPeerKeys.size > 0 && state.inboxSelectedPeers instanceof Set) {
      for (const selectedPeer of Array.from(state.inboxSelectedPeers)) {
        const key = canonicalPeerKeyClient(selectedPeer) || selectedPeer;
        if (targetPeerKeys.has(key)) state.inboxSelectedPeers.delete(selectedPeer);
      }
      syncInboxBulkBarUi();
    }
    if (targetPeerKeys.size > 0 && state.historyActiveGroup) {
      const activePeer = canonicalPeerKeyClient(state.historyActiveGroup.peer_key) || state.historyActiveGroup.peer_key;
      if (
        targetPeerKeys.has(activePeer) &&
        (state.historyGroupScope === 'peer' || !deletedSessionId || state.historyActiveGroup.session_id === deletedSessionId)
      ) {
        state.historyActiveGroup = null;
        state.historyThread = [];
        state.historyMobileThreadOpen = false;
      }
    }
    let inboxCleared = false;
    if (targetPeerKeys.size > 0 && state.inboxActiveConv) {
      const activeInboxPeer = canonicalPeerKeyClient(state.inboxActiveConv.peer) || state.inboxActiveConv.peer;
      if (
        targetPeerKeys.has(activeInboxPeer) &&
        (!deletedSessionId || state.inboxActiveConv.session_id === deletedSessionId) &&
        skippedQueuedCount === 0
      ) {
        resetActiveInboxThreadUi('Riwayat percakapan dihapus. Pilih salah satu percakapan lain.');
        inboxCleared = true;
      }
    }
    await reloadCurrentHistoryState({ reloadThread: true });
    if (
      state.historyViewMode === 'grouped' &&
      state.historyActiveGroup &&
      Array.isArray(state.historyThread) &&
      state.historyThread.length === 0 &&
      !(state.historyThreadMeta?.applyFilters && Number(state.historyThreadMeta?.summary?.totalCount || 0) > 0)
    ) {
      state.historyActiveGroup = null;
      state.historyMobileThreadOpen = false;
      renderHistoryThreadHeader();
      renderHistoryThread();
      syncHistoryLayoutMode();
    }
    syncHistoryFailedSelectionToolbar();
    await loadInboxUnreadSummary({ force: true });
    if (!inboxCleared && state.inboxActiveConv) {
      await reloadInboxThreadFromServer({ scrollMode: 'keep' });
      if (
        Array.isArray(state.inboxThread) &&
        state.inboxThread.length === 0 &&
        !byId('inboxThreadSearchInput')?.value.trim() &&
        !state.inboxStarredOnly
      ) {
        resetActiveInboxThreadUi('Seluruh pesan pada percakapan ini telah dihapus.');
      }
    }
    const shouldReloadInboxConvs =
      (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') ||
      (Array.isArray(state.inboxConversations) && state.inboxConversations.length > 0);
    if (shouldReloadInboxConvs) {
      await loadInboxConversations(1);
    }
  };

  const executeDeleteSingleLog = (logId) => {
    openConfirmModal(
      'Hapus Catatan Pesan',
      `Hapus permanen catatan pesan #${logId} dari riwayat aplikasi? Log Kirim API dan kuota kirim harian tetap terjaga.`,
      async () => {
        try {
          const res = await apiFetch(`/api/messages/logs/${encodeURIComponent(logId)}`, { method: 'DELETE' });
          const d = res.data || {};
          showToast(
            `Catatan #${logId} dihapus${d.deletedMediaCount ? ` (${d.deletedMediaCount} media yatim dibersihkan)` : ''}.`,
            'success'
          );
          await refreshAfterHistoryDelete();
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  };

  const executeDeletePeerHistory = ({ peer, sessionId = '', displayName = '', forceScope = null }) => {
    const scope =
      forceScope === 'session_peer'
        ? 'session_peer'
        : forceScope === 'peer'
          ? 'peer'
          : state.historyGroupScope === 'peer'
            ? 'peer'
            : 'session_peer';
    const label = displayName && displayName !== peer ? `${displayName} (${peer})` : peer;
    const scopeText =
      scope === 'peer'
        ? 'di seluruh sesi yang Anda kelola'
        : `pada sesi ${sessionId || '-'}`;
    openConfirmModal(
      'Hapus Riwayat Percakapan',
      `Hapus permanen seluruh riwayat chat keluar untuk ${label} ${scopeText}? Pesan yang masih dalam antrean (queued/processing) akan dilewati.`,
      async () => {
        try {
          const res = await apiFetch('/api/messages/logs/delete-peer', {
            method: 'POST',
            body: JSON.stringify({
              peer,
              session_id: scope === 'session_peer' ? sessionId : byId('histSessionSelect')?.value || undefined,
              groupScope: scope,
              applyFilters: false,
            }),
          });
          const d = res.data || {};
          const skipSuffix = d.skippedQueuedCount ? ` (${d.skippedQueuedCount} pesan antre dilewati)` : '';
          showToast(
            `${d.deletedCount || 0} pesan riwayat ${label} dihapus${skipSuffix}.`,
            (d.deletedCount || 0) > 0 ? 'success' : 'warn'
          );
          await refreshAfterHistoryDelete({
            deletedPeer: peer,
            deletedSessionId: sessionId || null,
            skippedQueuedCount: d.skippedQueuedCount || 0,
          });
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  };

  byId('historyTableContainer')?.addEventListener('change', (e) => {
    const selectAll = e.target.closest('#checkSelectAllHistoryFailed');
    if (selectAll) {
      const checked = selectAll.checked;
      state.historyRows
        .filter((r) => !['queued', 'processing'].includes(String(r.status || '').toLowerCase()))
        .forEach((r) => {
          if (checked) state.historySelectedIds.add(Number(r.id));
          else state.historySelectedIds.delete(Number(r.id));
        });
      document.querySelectorAll('.history-failed-check').forEach((cb) => {
        cb.checked = checked;
      });
      syncHistoryFailedSelectionToolbar();
      return;
    }
    const rowCb = e.target.closest('input[data-history-check]');
    if (rowCb) {
      const id = Number(rowCb.dataset.historyCheck);
      if (rowCb.checked) state.historySelectedIds.add(id);
      else state.historySelectedIds.delete(id);
      syncHistoryFailedSelectionToolbar();
    }
  });

  byId('btnBulkRetryHistory')?.addEventListener('click', async () => {
    const logIds = getSelectedFailedIdsFromHistory();
    if (logIds.length === 0) return;
    const btn = byId('btnBulkRetryHistory');
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/messages/retry-bulk', {
        method: 'POST',
        body: JSON.stringify({ logIds }),
      });
      const okCount = res.data?.queuedCount || 0;
      const skipCount = res.data?.skippedCount || 0;
      state.historySelectedIds.clear();
      state.historySelectedFailedIds.clear();
      showToast(
        `${okCount} pesan gagal masuk kembali ke antrean${skipCount > 0 ? ` (${skipCount} dilewati)` : ''}`,
        okCount > 0 ? 'success' : 'warn'
      );
      await loadHistoryTable(state.historyPagination.page);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      syncHistoryFailedSelectionToolbar();
    }
  });

  byId('btnBulkDeleteHistory')?.addEventListener('click', () => {
    const logIds = Array.from(state.historySelectedIds || []);
    if (logIds.length === 0) return;
    openConfirmModal(
      'Hapus Riwayat Terpilih',
      `Hapus permanen ${logIds.length} catatan pesan terpilih dari riwayat? Pesan antrean (queued/processing) dilewati, sementara Log Kirim API & kuota harian tetap terjaga.`,
      async () => {
        const btn = byId('btnBulkDeleteHistory');
        if (btn) btn.disabled = true;
        try {
          const res = await apiFetch('/api/messages/logs/delete-bulk', {
            method: 'POST',
            body: JSON.stringify({ logIds }),
          });
          const d = res.data || {};
          const skipSuffix = d.skippedQueuedCount ? ` (${d.skippedQueuedCount} antre dilewati)` : '';
          showToast(
            `${d.deletedCount || 0} catatan riwayat dihapus${skipSuffix}.`,
            (d.deletedCount || 0) > 0 ? 'success' : 'warn'
          );
          await refreshAfterHistoryDelete();
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          if (btn) btn.disabled = false;
        }
      }
    );
  });

  byId('btnDeleteFilteredHistory')?.addEventListener('click', () => {
    const filters = getHistoryFilterParams();
    const scopeLabel = filters.session_id ? `sesi ${filters.session_id}` : 'semua sesi yang dapat Anda kelola';
    const hasFilter = Boolean(filters.q || filters.source || filters.status || filters.dateFrom || filters.dateTo);
    openConfirmModal(
      'Hapus Riwayat Sesuai Filter',
      `Hapus permanen ${hasFilter ? 'seluruh riwayat yang cocok dengan filter aktif' : 'SELURUH riwayat pesan keluar'} pada ${scopeLabel}? Pesan yang masih antre dilewati; Log Kirim API dan kuota harian tetap aman.`,
      async () => {
        const btn = byId('btnDeleteFilteredHistory');
        if (btn) btn.disabled = true;
        try {
          const res = await apiFetch('/api/messages/logs/delete-filtered', {
            method: 'POST',
            body: JSON.stringify({
              session_id: filters.session_id || undefined,
              source: filters.source || undefined,
              status: filters.status || undefined,
              q: filters.q || undefined,
              dateFrom: filters.dateFrom || undefined,
              dateTo: filters.dateTo || undefined,
            }),
          });
          const d = res.data || {};
          const skipSuffix = d.skippedQueuedCount ? ` (${d.skippedQueuedCount} antre dilewati)` : '';
          showToast(
            `${d.deletedCount || 0} catatan riwayat dihapus${skipSuffix}.`,
            (d.deletedCount || 0) > 0 ? 'success' : 'warn'
          );
          state.historyActiveGroup = null;
          state.historyThread = [];
          state.historyMobileThreadOpen = false;
          await refreshAfterHistoryDelete();
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          if (btn) btn.disabled = false;
        }
      }
    );
  });

  byId('btnRetryFilteredHistory')?.addEventListener('click', () => {
    const session_id = byId('histSessionSelect')?.value || undefined;
    const source = byId('histSourceSelect')?.value || undefined;
    const q = byId('histQueryInput')?.value.trim() || undefined;
    const dateFrom = byId('histDateFrom')?.value || undefined;
    const dateTo = byId('histDateTo')?.value || undefined;
    const scopeLabel = session_id ? `sesi ${session_id}` : 'semua sesi sesuai filter';
    openConfirmModal(
      'Kirim Ulang Semua Pesan Gagal',
      `Kirim ulang hingga 200 pesan keluar berstatus gagal pada ${scopeLabel}?`,
      async () => {
        const btn = byId('btnRetryFilteredHistory');
        if (btn) btn.disabled = true;
        try {
          const res = await apiFetch('/api/messages/retry-filtered', {
            method: 'POST',
            body: JSON.stringify({ session_id, source, q, dateFrom, dateTo, limit: 200 }),
          });
          const d = res.data || {};
          showToast(
            `Ditemukan ${d.matchedCount || 0}, masuk antrean ${d.queuedCount || 0}${d.skippedCount ? ` (${d.skippedCount} dilewati)` : ''}`,
            (d.queuedCount || 0) > 0 ? 'success' : 'warn'
          );
          await reloadCurrentHistoryState({ reloadThread: true });
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          if (btn) btn.disabled = false;
        }
      }
    );
  });

  byId('historyTableContainer')?.addEventListener('click', async (e) => {
    const deleteGroupBtn = e.target.closest('button[data-delete-group-peer]');
    if (deleteGroupBtn) {
      executeDeletePeerHistory({
        peer: deleteGroupBtn.dataset.deleteGroupPeer,
        sessionId: deleteGroupBtn.dataset.deleteGroupSession || '',
        displayName: deleteGroupBtn.dataset.deleteGroupName || '',
      });
      return;
    }
    const groupRow = e.target.closest('[data-history-group-peer]');
    if (groupRow) {
      await openHistoryPeerThread(
        groupRow.dataset.historyGroupPeer,
        groupRow.dataset.historyGroupSession || ''
      );
      return;
    }
    const detailBtn = e.target.closest('button[data-detail-log]');
    if (detailBtn) {
      openMessageDetailModal(detailBtn.dataset.detailLog);
      return;
    }
    const cancelBtn = e.target.closest('button[data-cancel-log]');
    if (cancelBtn) {
      await executeCancelLog(cancelBtn.dataset.cancelLog);
      return;
    }
    const retryBtn = e.target.closest('button[data-retry-log]');
    if (retryBtn) {
      await executeRetry(retryBtn.dataset.retryLog);
      return;
    }
    const deleteBtn = e.target.closest('button[data-delete-log]');
    if (deleteBtn) {
      executeDeleteSingleLog(deleteBtn.dataset.deleteLog);
    }
  });

  byId('historyThreadHeader')?.addEventListener('click', async (e) => {
    const deletePeerBtn = e.target.closest('#btnHistoryDeletePeer');
    if (deletePeerBtn && state.historyActiveGroup) {
      const targetSid =
        state.historyThreadMeta?.peerInfo?.session_id || state.historyActiveGroup.session_id || '';
      const displayName =
        state.historyThreadMeta?.peerInfo?.display_name || state.historyActiveGroup.display_name || '';
      executeDeletePeerHistory({
        peer: state.historyActiveGroup.peer_key,
        sessionId: targetSid,
        displayName,
      });
      return;
    }
    const toggleFilterBtn = e.target.closest('#btnHistoryThreadToggleFilter');
    if (toggleFilterBtn && state.historyActiveGroup) {
      state.historyThreadMeta.applyFilters = !state.historyThreadMeta.applyFilters;
      await openHistoryPeerThread(
        state.historyActiveGroup.peer_key,
        state.historyActiveGroup.session_id,
        { keepApplyFilters: true, scrollMode: 'bottom' }
      );
      return;
    }
    const openInboxBtn = e.target.closest('#btnHistoryOpenInbox');
    if (openInboxBtn && state.historyActiveGroup) {
      const targetSid =
        state.historyThreadMeta?.peerInfo?.session_id || state.historyActiveGroup.session_id || '';
      const targetPeer = state.historyActiveGroup.peer_key;
      const inboxSel = byId('inboxSessionSelect');
      if (inboxSel && targetSid && Array.from(inboxSel.options).some((opt) => opt.value === targetSid)) {
        inboxSel.value = targetSid;
        updateInboxSessionSelectUnread();
      }
      switchRiwayatSubtab('inbox', { skipInboxLoad: true });
      if (byId('inboxSessionSelect')?.value || targetSid) {
        await loadInboxConversations(1);
        if (targetPeer) {
          await openInboxThread(targetPeer);
        }
      }
    }
  });

  byId('historyThreadContainer')?.addEventListener('click', async (e) => {
    const olderBtn = e.target.closest('#btnHistoryLoadOlder');
    if (olderBtn) {
      await loadOlderHistoryThread();
      return;
    }
    const showAllBtn = e.target.closest('#btnHistoryShowUnfiltered');
    if (showAllBtn && state.historyActiveGroup) {
      state.historyThreadMeta.applyFilters = false;
      await openHistoryPeerThread(
        state.historyActiveGroup.peer_key,
        state.historyActiveGroup.session_id,
        { keepApplyFilters: true, scrollMode: 'bottom' }
      );
      return;
    }
    const detailBtn = e.target.closest('button[data-detail-log]');
    if (detailBtn) {
      openMessageDetailModal(detailBtn.dataset.detailLog);
      return;
    }
    const cancelBtn = e.target.closest('button[data-cancel-log]');
    if (cancelBtn) {
      await executeCancelLog(cancelBtn.dataset.cancelLog);
      return;
    }
    const retryBtn = e.target.closest('button[data-retry-log]');
    if (retryBtn) {
      await executeRetry(retryBtn.dataset.retryLog);
      return;
    }
    const deleteBtn = e.target.closest('button[data-delete-log]');
    if (deleteBtn) {
      executeDeleteSingleLog(deleteBtn.dataset.deleteLog);
      return;
    }
    const previewPdfBtn = e.target.closest('button[data-preview-pdf]');
    if (previewPdfBtn) {
      openPdfPreviewTab(previewPdfBtn.dataset.previewPdf, previewPdfBtn.dataset.mediaIndex || '0');
      return;
    }
    const dlBtn = e.target.closest('button[data-download-media]');
    if (dlBtn) {
      downloadLogMediaAttachment(
        dlBtn.dataset.downloadMedia,
        dlBtn.dataset.mediaIndex || '0',
        dlBtn.dataset.mediaFilename || 'lampiran'
      );
    }
  });

  byId('historyThreadContainer')?.addEventListener('scroll', syncHistoryScrollBottomBtn);

  byId('btnHistoryScrollBottom')?.addEventListener('click', () => {
    const container = byId('historyThreadContainer');
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    byId('btnHistoryScrollBottom')?.classList.add('hidden');
  });

  byId('btnModalCancelMessage')?.addEventListener('click', async (e) => {
    const logId = e.currentTarget.dataset.cancelLog;
    if (!logId) return;
    closeModal('messageDetailModal');
    await executeCancelLog(logId);
  });

  byId('btnModalRetryMessage')?.addEventListener('click', async (e) => {
    const logId = e.currentTarget.dataset.retryLog;
    if (!logId) return;
    closeModal('messageDetailModal');
    await executeRetry(logId);
  });

  byId('btnModalDeleteMessage')?.addEventListener('click', (e) => {
    const logId = e.currentTarget.dataset.deleteLog;
    if (!logId) return;
    closeModal('messageDetailModal');
    executeDeleteSingleLog(logId);
  });

  byId('btnExportCsv')?.addEventListener('click', () => {
    const params = new URLSearchParams();
    const qVal = byId('histQueryInput').value.trim();
    const sVal = byId('histSessionSelect').value;
    const srcVal = byId('histSourceSelect')?.value || '';
    const stVal = byId('histStatusSelect').value;
    const dirVal = byId('histDirectionSelect')?.value || 'outbound';
    const dfVal = byId('histDateFrom').value;
    const dtVal = byId('histDateTo').value;
    if (qVal) params.set('q', qVal);
    if (sVal) params.set('session_id', sVal);
    if (srcVal) params.set('source', srcVal);
    if (stVal) params.set('status', stVal);
    if (dirVal) params.set('direction', dirVal);
    if (dfVal) params.set('dateFrom', dfVal);
    if (dtVal) params.set('dateTo', dtVal);
    downloadAuthorizedFile(`/api/messages/logs/export?${params.toString()}`, 'message-logs.csv');
  });

  byId('tabRiwayatMain')?.addEventListener('click', () => switchRiwayatSubtab('main'));
  byId('tabRiwayatInbox')?.addEventListener('click', () =>
    switchRiwayatSubtab('inbox', {
      skipInboxLoad: Boolean(state.socket?.connected && state.loadedFlags?.inbox && !state.dirty?.inbox),
    })
  );
  byId('tabRiwayatApiLogs')?.addEventListener('click', () =>
    switchRiwayatSubtab('api-logs', {
      skipApiLogsLoad: Boolean(state.socket?.connected && state.loadedFlags?.apiLogs && !state.dirty?.apiLogs),
    })
  );

  initPaginationBar(byId('apiSendLogsPaginationBar'), {
    idPrefix: 'apiLogs',
    defaultLimit: state.apiLogsPagination?.limit || 25,
    ariaLabel: 'Navigasi halaman log pengiriman API',
    onPageChange: (page) => loadApiSendLogs(page),
    onLimitChange: (limit) => {
      state.apiLogsPagination.limit = limit;
      loadApiSendLogs(1);
    },
  });

  byId('apiLogFilterForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    loadApiSendLogs(1);
  });

  const debouncedApiLogsSearch = debounce(() => loadApiSendLogs(1), 300);
  byId('apiLogQueryInput')?.addEventListener('input', debouncedApiLogsSearch);
  ['apiLogSessionSelect', 'apiLogKeyTypeSelect', 'apiLogOutcomeSelect', 'apiLogWaStatusSelect', 'apiLogDateFrom', 'apiLogDateTo'].forEach((id) => {
    byId(id)?.addEventListener('change', () => loadApiSendLogs(1));
  });

  byId('btnResetApiLogFilter')?.addEventListener('click', () => {
    if (byId('apiLogQueryInput')) byId('apiLogQueryInput').value = '';
    if (byId('apiLogSessionSelect')) byId('apiLogSessionSelect').value = '';
    if (byId('apiLogKeyTypeSelect')) byId('apiLogKeyTypeSelect').value = '';
    if (byId('apiLogOutcomeSelect')) byId('apiLogOutcomeSelect').value = '';
    if (byId('apiLogWaStatusSelect')) byId('apiLogWaStatusSelect').value = '';
    if (byId('apiLogDateFrom')) byId('apiLogDateFrom').value = '';
    if (byId('apiLogDateTo')) byId('apiLogDateTo').value = '';
    loadApiSendLogs(1);
  });

  byId('btnRefreshApiLogs')?.addEventListener('click', () => loadApiSendLogs(state.apiLogsPagination?.page || 1));

  byId('btnExportApiLogsCsv')?.addEventListener('click', () => {
    const f = getApiLogFilterParams();
    const params = new URLSearchParams();
    if (f.q) params.set('q', f.q);
    if (f.session_id) params.set('session_id', f.session_id);
    if (f.key_type) params.set('key_type', f.key_type);
    if (f.outcome) params.set('outcome', f.outcome);
    if (f.wa_status) params.set('wa_status', f.wa_status);
    if (f.dateFrom) params.set('dateFrom', f.dateFrom);
    if (f.dateTo) params.set('dateTo', f.dateTo);
    downloadAuthorizedFile(`/api/messages/api-logs/export?${params.toString()}`, 'api-send-logs.csv');
  });

  byId('apiSendLogsContainer')?.addEventListener('click', (e) => {
    const detailBtn = e.target.closest('button[data-detail-api-log]');
    if (detailBtn) {
      openApiLogDetailModal(detailBtn.dataset.detailApiLog);
    }
  });

  byId('btnInboxMobileBack')?.addEventListener('click', () => {
    state.inboxMobileThreadOpen = false;
    syncInboxMobilePane();
  });

  byId('inboxSessionSelect')?.addEventListener('change', () => {
    resetActiveInboxThreadUi('Pilih salah satu percakapan untuk membuka riwayat obrolan.');
    loadInboxConversations(1);
  });

  byId('inboxAssignedFilter')?.addEventListener('change', (e) => {
    state.inboxFilter.assigned = e.target.value || 'all';
    loadInboxConversations(1);
  });
  byId('inboxTicketStatusFilter')?.addEventListener('change', (e) => {
    state.inboxFilter.ticketStatus = e.target.value || '';
    loadInboxConversations(1);
  });
  byId('inboxArchiveFilter')?.addEventListener('change', (e) => {
    state.inboxFilter.archived = e.target.value || 'exclude';
    loadInboxConversations(1);
  });
  byId('inboxSlaFilter')?.addEventListener('change', (e) => {
    state.inboxFilter.slaFilter = e.target.value || 'all';
    loadInboxConversations(1);
  });

  byId('btnRefreshInbox')?.addEventListener('click', () => loadInboxConversations(1));

  const syncNotifyBtnLabel = () => {
    const notifyBtn = byId('btnToggleInboxNotify');
    if (!notifyBtn) return;
    const on = Boolean(state.inboxNotifyEnabled);
    notifyBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const iconName = on ? 'bell' : 'bell-off';
    const labelText = on ? 'Notifikasi: Aktif' : 'Notifikasi: Mati';
    const labelSpan = byId('inboxNotifyLabel');
    if (labelSpan) {
      labelSpan.textContent = labelText;
      const svgOrI = notifyBtn.querySelector('i[data-lucide], svg[data-lucide]');
      if (svgOrI) {
        svgOrI.outerHTML = `<i data-lucide="${iconName}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>`;
        refreshIcons(notifyBtn);
      }
    } else {
      notifyBtn.innerHTML = `<i data-lucide="${iconName}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span id="inboxNotifyLabel">${labelText}</span>`;
      refreshIcons(notifyBtn);
    }
    notifyBtn.classList.toggle('is-active', on);
  };
  syncNotifyBtnLabel();

  byId('btnToggleUnreadFilter')?.addEventListener('click', (e) => {
    state.inboxFilter.unreadOnly = !Boolean(state.inboxFilter.unreadOnly);
    const btn = e.currentTarget;
    btn.setAttribute('aria-pressed', state.inboxFilter.unreadOnly ? 'true' : 'false');
    btn.classList.toggle('is-active', state.inboxFilter.unreadOnly);
    loadInboxConversations(1);
  });

  byId('btnMarkAllInboxRead')?.addEventListener('click', async () => {
    const sid = byId('inboxSessionSelect')?.value;
    if (!sid) return showToast('Pilih akun terlebih dahulu', 'warn');
    try {
      await apiFetch('/api/messages/inbox/read', {
        method: 'POST',
        body: JSON.stringify({ session_id: sid, all: true }),
      });
      for (const k of Array.from(state.inboxUnreadMap.keys())) {
        if (k.startsWith(`${sid}::`)) state.inboxUnreadMap.delete(k);
      }
      state.inboxSessionUnreadTotals?.set(sid, 0);
      updateInboxUnreadBadge();
      renderInboxConversations();
      showToast(`Semua percakapan sesi ${sid} ditandai dibaca`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnToggleInboxNotify')?.addEventListener('click', async () => {
    const next = !Boolean(state.inboxNotifyEnabled);
    if (next && typeof window.Notification === 'function' && window.Notification.permission === 'default') {
      try {
        await window.Notification.requestPermission();
      } catch {}
    }
    state.inboxNotifyEnabled = next;
    try {
      localStorage.setItem('wa_gateway_inbox_notify', next ? 'true' : 'false');
    } catch {}
    syncNotifyBtnLabel();
    showToast(next ? 'Notifikasi desktop pesan masuk diaktifkan' : 'Notifikasi desktop dimatikan', 'info');
  });

  const syncChimeBtnLabel = () => {
    const chimeBtn = byId('btnToggleInboxChime');
    if (!chimeBtn) return;
    const on = Boolean(state.inboxChimeEnabled);
    chimeBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    const iconName = on ? 'volume-2' : 'volume-x';
    const labelText = on ? 'Suara: Aktif' : 'Suara: Mati';
    const labelSpan = byId('inboxChimeLabel');
    if (labelSpan) {
      labelSpan.textContent = labelText;
      const svgOrI = chimeBtn.querySelector('i[data-lucide], svg[data-lucide]');
      if (svgOrI) {
        svgOrI.outerHTML = `<i data-lucide="${iconName}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>`;
        refreshIcons(chimeBtn);
      }
    }
    chimeBtn.classList.toggle('is-active', on);
  };
  syncChimeBtnLabel();

  byId('btnToggleInboxChime')?.addEventListener('click', () => {
    const next = !Boolean(state.inboxChimeEnabled);
    state.inboxChimeEnabled = next;
    try {
      localStorage.setItem('wa_gateway_inbox_chime', next ? 'true' : 'false');
    } catch {}
    syncChimeBtnLabel();
    if (next) playInboxChime();
    showToast(next ? 'Nada suara pesan masuk diaktifkan' : 'Nada suara pesan masuk dimatikan', 'info');
  });

  byId('btnToggleInboxBulk')?.addEventListener('click', () => {
    state.inboxBulkMode = !Boolean(state.inboxBulkMode);
    if (!state.inboxBulkMode && state.inboxSelectedPeers instanceof Set) {
      state.inboxSelectedPeers.clear();
    }
    renderInboxConversations();
  });

  byId('btnCancelInboxBulk')?.addEventListener('click', () => {
    state.inboxBulkMode = false;
    state.inboxSelectedPeers?.clear();
    renderInboxConversations();
  });

  byId('inboxBulkBar')?.addEventListener('click', async (e) => {
    const actBtn = e.target.closest('button[data-inbox-bulk-act]');
    if (!actBtn) return;
    const sid = byId('inboxSessionSelect')?.value;
    const peers = Array.from(state.inboxSelectedPeers || []);
    if (!sid || peers.length === 0) return showToast('Pilih minimal satu percakapan', 'warn');
    const action = actBtn.dataset.inboxBulkAct;
    if (action === 'delete') {
      if (!canDeleteSessionHistory(sid)) {
        return showToast('Peran Anda tidak diizinkan menghapus riwayat percakapan.', 'error');
      }
      openConfirmModal(
        'Hapus Riwayat Percakapan Terpilih',
        `Hapus permanen seluruh riwayat chat keluar untuk ${peers.length} percakapan terpilih pada sesi ${sid}? Pesan yang masih dalam antrean (queued/processing) akan dilewati.`,
        async () => {
          actBtn.disabled = true;
          try {
            const results = await Promise.allSettled(
              peers.map((peer) =>
                apiFetch('/api/messages/logs/delete-peer', {
                  method: 'POST',
                  body: JSON.stringify({
                    peer,
                    session_id: sid,
                    groupScope: 'session_peer',
                    applyFilters: false,
                  }),
                })
              )
            );
            let okPeers = [];
            let deletedTotal = 0;
            let skippedTotal = 0;
            results.forEach((r, idx) => {
              if (r.status === 'fulfilled') {
                okPeers.push(peers[idx]);
                deletedTotal += Number(r.value?.data?.deletedCount || 0);
                skippedTotal += Number(r.value?.data?.skippedQueuedCount || 0);
              }
            });
            state.inboxSelectedPeers.clear();
            state.inboxBulkMode = false;
            syncInboxBulkBarUi();
            const skipSuffix = skippedTotal > 0 ? ` (${skippedTotal} pesan antre dilewati)` : '';
            showToast(
              `${deletedTotal} pesan dari ${okPeers.length}/${peers.length} percakapan dihapus${skipSuffix}.`,
              deletedTotal > 0 ? 'success' : 'warn'
            );
            await refreshAfterHistoryDelete({
              deletedPeers: okPeers,
              deletedSessionId: sid,
              skippedQueuedCount: skippedTotal,
            });
          } catch (err) {
            showToast(err.message, 'error');
          } finally {
            actBtn.disabled = false;
          }
        }
      );
      return;
    }
    actBtn.disabled = true;
    try {
      const results = await Promise.allSettled(
        peers.map((peer) => {
          if (action === 'archive') {
            return apiFetch(`/api/messages/conversations/${encodeURIComponent(peer)}/archive?session_id=${encodeURIComponent(sid)}`, {
              method: 'POST',
              body: JSON.stringify({ session_id: sid, archived: true }),
            });
          }
          if (action === 'mute') {
            return apiFetch(`/api/messages/conversations/${encodeURIComponent(peer)}/mute?session_id=${encodeURIComponent(sid)}`, {
              method: 'POST',
              body: JSON.stringify({ session_id: sid, muted: true }),
            });
          }
          if (action === 'claim') {
            return apiFetch(`/api/messages/conversations/${encodeURIComponent(peer)}/meta?session_id=${encodeURIComponent(sid)}`, {
              method: 'PATCH',
              body: JSON.stringify({ claim: true }),
            });
          }
          return apiFetch(`/api/messages/conversations/${encodeURIComponent(peer)}/meta?session_id=${encodeURIComponent(sid)}`, {
            method: 'PATCH',
            body: JSON.stringify({ ticket_status: 'resolved' }),
          });
        })
      );
      const okCount = results.filter((r) => r.status === 'fulfilled').length;
      state.inboxSelectedPeers.clear();
      state.inboxBulkMode = false;
      await loadInboxConversations(1);
      showToast(`Aksi massal (${action}) diterapkan ke ${okCount}/${peers.length} obrolan`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      actBtn.disabled = false;
    }
  });

  const debouncedThreadSearch = debounce(() => reloadInboxThreadFromServer({ scrollMode: 'bottom' }), 260);
  byId('inboxThreadSearchInput')?.addEventListener('input', () => {
    renderInboxThread({ scrollMode: 'keep' });
    debouncedThreadSearch();
  });

  byId('btnToggleInboxStarred')?.addEventListener('click', (e) => {
    state.inboxStarredOnly = !Boolean(state.inboxStarredOnly);
    const btn = e.currentTarget;
    btn.setAttribute('aria-pressed', state.inboxStarredOnly ? 'true' : 'false');
    btn.classList.toggle('is-active', state.inboxStarredOnly);
    reloadInboxThreadFromServer({ scrollMode: 'bottom' });
  });
  byId('btnCancelInboxQuote')?.addEventListener('click', clearInboxQuoteTarget);

  byId('btnNewInboxChat')?.addEventListener('click', async () => {
    const sid = byId('inboxSessionSelect')?.value;
    if (!sid) return showToast('Pilih akun WhatsApp terlebih dahulu', 'warn');
    const promptedPeer = await promptDialogValue({
      title: 'Mulai Obrolan Baru',
      inputLabel: 'Nomor WhatsApp (mis. 62812... / 0812...) atau ID Grup (@g.us)',
      inputPlaceholder: '6281234567890',
      confirmButtonText: 'Buka Obrolan',
    });
    if (!promptedPeer) return;
    const rawPeer = promptedPeer.trim();
    const peer = canonicalPeerKeyClient(rawPeer);
    if (!peer || peer.length < 6) return showToast('Nomor tujuan tidak valid', 'warn');
    if (!state.inboxConversations.some((c) => c.peer === peer)) {
      state.inboxConversations.unshift({
        peer,
        session_id: sid,
        name: peer,
        lastDirection: 'outbound',
        lastMessage: 'Obrolan baru dimulai',
        messageCount: 0,
        isOptedOut: false,
      });
    }
    await openInboxThread(peer);
    byId('inboxReplyInput')?.focus();
  });

  async function openInboxContactProfileModal(conv) {
    if (!conv || !conv.session_id || !conv.peer) return;
    openModal('inboxContactModal');
    const titleEl = byId('inboxProfileTitle');
    const subEl = byId('inboxProfileSubtitle');
    const aboutEl = byId('inboxProfileAbout');
    const imgEl = byId('inboxProfileAvatar');
    const initEl = byId('inboxProfileInitial');
    const nameInput = byId('inboxProfileName');
    const notesInput = byId('inboxProfileNotes');
    const optOutChk = byId('inboxProfileOptOut');
    const tagsWrap = byId('inboxProfileTagsWrap');
    const customFieldsInput = byId('inboxProfileCustomFields');
    const blockBtn = byId('btnInboxWaBlock');

    if (titleEl) titleEl.textContent = conv.name || conv.peer;
    if (subEl) subEl.textContent = conv.peer;
    if (aboutEl) aboutEl.textContent = 'Memuat info WhatsApp...';
    if (tagsWrap) tagsWrap.innerHTML = '<span class="app-text-muted">Memuat tag...</span>';
    if (customFieldsInput) customFieldsInput.value = '';
    if (imgEl) {
      imgEl.classList.add('hidden');
      imgEl.removeAttribute('src');
    }
    if (initEl) {
      initEl.classList.remove('hidden');
      initEl.textContent = String(conv.name || conv.peer || '?').trim().charAt(0).toUpperCase() || '?';
    }
    try {
      const [res, tagsRes] = await Promise.all([
        apiFetch(
          `/api/sessions/${encodeURIComponent(conv.session_id)}/contacts/profile?peer=${encodeURIComponent(conv.peer)}`
        ),
        apiFetch(`/api/sessions/${encodeURIComponent(conv.session_id)}/tags`).catch(() => ({ data: [] })),
      ]);
      const p = res.data || {};
      inboxActiveProfileWaBlocked = Boolean(p.isWaBlocked);
      if (titleEl) titleEl.textContent = p.contact?.name || p.waName || conv.name || conv.peer;
      if (subEl) subEl.textContent = `${p.phone || conv.peer}${p.isGloballyBlocked ? ' | Global Blocklist' : ''}`;
      if (aboutEl) aboutEl.textContent = p.waAbout || (p.isGroup ? 'Grup WhatsApp' : 'Tidak ada bio WhatsApp');
      const avatarSrc = p.avatarDataUrl || (!p.avatarFetchFailed ? p.avatarUrl : '') || '';
      if (avatarSrc && imgEl) {
        imgEl.onerror = () => {
          imgEl.classList.add('hidden');
          imgEl.removeAttribute('src');
          if (initEl) initEl.classList.remove('hidden');
        };
        imgEl.src = avatarSrc;
        imgEl.classList.remove('hidden');
        if (initEl) initEl.classList.add('hidden');
      }
      if (nameInput) nameInput.value = p.contact?.name || conv.name || '';
      if (notesInput) notesInput.value = p.contact?.notes || '';
      if (optOutChk) optOutChk.checked = Boolean(p.contact?.is_opted_out ?? conv.isOptedOut);
      if (customFieldsInput) {
        const cfObj = p.contact?.custom_fields && typeof p.contact.custom_fields === 'object' ? p.contact.custom_fields : {};
        customFieldsInput.value = Object.entries(cfObj)
          .map(([k, v]) => `${k}=${v}`)
          .join('\n');
      }
      if (tagsWrap) {
        const sessionTags = Array.isArray(tagsRes?.data) ? tagsRes.data : [];
        const assignedTagIds = new Set((p.contact?.tags || []).map((t) => Number(t.id)));
        tagsWrap.innerHTML =
          sessionTags.length === 0
            ? '<span class="app-text-muted">Belum ada tag di sesi ini.</span>'
            : sessionTags
                .map(
                  (t) => `<label class="inline-flex items-center gap-1.5 px-2 py-1 rounded-full border border-[var(--border-subtle)] cursor-pointer">
                    <input type="checkbox" class="inbox-profile-tag-chk app-checkbox" value="${Number(t.id)}" ${assignedTagIds.has(Number(t.id)) ? 'checked' : ''} />
                    <span>${escapeHtml(t.name)}</span>
                  </label>`
                )
                .join('');
      }
      if (blockBtn) {
        blockBtn.disabled = Boolean(p.isGroup);
        blockBtn.textContent = inboxActiveProfileWaBlocked ? 'Buka Blokir WA' : 'Blokir di WhatsApp';
      }
    } catch (err) {
      if (aboutEl) aboutEl.textContent = err.message;
    }
  }

  byId('inboxActivePeerHeader')?.addEventListener('change', async (e) => {
    const conv = state.inboxActiveConv;
    if (!conv) return;
    const assignSel = e.target.closest('select[data-inbox-assign]');
    if (assignSel) {
      const val = assignSel.value ? Number(assignSel.value) : null;
      try {
        const res = await apiFetch(
          `/api/messages/conversations/${encodeURIComponent(conv.peer)}/meta?session_id=${encodeURIComponent(conv.session_id)}`,
          { method: 'PATCH', body: JSON.stringify({ assigned_user_id: val }) }
        );
        handleInboxMetaUpdatedEvent(res.data);
        showToast(val ? 'Operator ditugaskan ke percakapan ini' : 'Penugasan dilepas', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        renderInboxPeerHeader(conv);
      }
      return;
    }
    const statusSel = e.target.closest('select[data-inbox-ticket-status]');
    if (statusSel) {
      const nextStatus = statusSel.value;
      try {
        const res = await apiFetch(
          `/api/messages/conversations/${encodeURIComponent(conv.peer)}/meta?session_id=${encodeURIComponent(conv.session_id)}`,
          { method: 'PATCH', body: JSON.stringify({ ticket_status: nextStatus }) }
        );
        handleInboxMetaUpdatedEvent(res.data);
        showToast(`Status tiket diubah ke ${nextStatus}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        renderInboxPeerHeader(conv);
      }
    }
  });

  byId('inboxActivePeerHeader')?.addEventListener('click', async (e) => {
    const conv = state.inboxActiveConv;
    if (!conv) return;
    if (e.target.closest('#btnInboxDeletePeer')) {
      executeDeletePeerHistory({
        peer: conv.peer,
        sessionId: conv.session_id,
        displayName: conv.name || conv.peer,
        forceScope: 'session_peer',
      });
      return;
    }
    if (e.target.closest('[data-inbox-claim]')) {
      try {
        const res = await apiFetch(
          `/api/messages/conversations/${encodeURIComponent(conv.peer)}/meta?session_id=${encodeURIComponent(conv.session_id)}`,
          { method: 'PATCH', body: JSON.stringify({ claim: true }) }
        );
        handleInboxMetaUpdatedEvent(res.data);
        showToast('Percakapan berhasil Anda klaim', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    if (e.target.closest('[data-inbox-toggle-notes]')) {
      inboxNotesForceOpen = !inboxNotesForceOpen || byId('inboxNotesPanel')?.classList.contains('hidden');
      renderInboxNotesPanel();
      if (inboxNotesForceOpen) byId('inboxNoteInput')?.focus();
      return;
    }
    if (e.target.closest('[data-inbox-open-profile]')) {
      openInboxContactProfileModal(conv);
      return;
    }
    if (e.target.closest('[data-inbox-toggle-mute]')) {
      const nextMuted = !Boolean(conv.isMuted);
      try {
        const res = await apiFetch(
          `/api/messages/conversations/${encodeURIComponent(conv.peer)}/mute?session_id=${encodeURIComponent(conv.session_id)}`,
          { method: 'POST', body: JSON.stringify({ muted: nextMuted }) }
        );
        if (res.data?.meta) handleInboxMetaUpdatedEvent(res.data.meta);
        showToast(nextMuted ? 'Percakapan dibisukan' : 'Notifikasi obrolan diaktifkan kembali', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    if (e.target.closest('[data-inbox-toggle-archive]')) {
      const nextArch = !Boolean(conv.isArchived);
      try {
        const res = await apiFetch(
          `/api/messages/conversations/${encodeURIComponent(conv.peer)}/archive?session_id=${encodeURIComponent(conv.session_id)}`,
          { method: 'POST', body: JSON.stringify({ archived: nextArch }) }
        );
        if (res.data?.meta) handleInboxMetaUpdatedEvent(res.data.meta);
        showToast(nextArch ? 'Percakapan diarsipkan' : 'Percakapan dikeluarkan dari arsip', 'info');
        loadInboxConversations(1);
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const handoffToggleBtn = e.target.closest('[data-inbox-toggle-handoff]');
    if (handoffToggleBtn) {
      const enableHandoff = handoffToggleBtn.dataset.inboxToggleHandoff === '1';
      try {
        const res = await apiFetch(
          `/api/messages/conversations/${encodeURIComponent(conv.peer)}/handoff?session_id=${encodeURIComponent(conv.session_id)}`,
          { method: 'POST', body: JSON.stringify({ active: enableHandoff }) }
        );
        const until = res.data?.human_handled_until || null;
        conv.humanHandledUntil = until;
        const listTarget = state.inboxConversations.find((c) => c.peer === conv.peer);
        if (listTarget) listTarget.humanHandledUntil = until;
        renderInboxPeerHeader(conv);
        renderInboxConversations();
        showToast(enableHandoff ? 'Mode Petugas aktif (bot dijeda)' : 'Bot auto-reply diaktifkan kembali', 'info');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const optBtn = e.target.closest('#btnInboxToggleOptOut');
    if (!optBtn) return;
    if (!conv.session_id || !conv.peer || conv.peer.endsWith('@g.us')) return;
    const nextOptOut = !Boolean(conv.isOptedOut);
    optBtn.disabled = true;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(conv.session_id)}/contacts`, {
        method: 'POST',
        body: JSON.stringify({
          phone_number: conv.peer,
          name: conv.name && conv.name !== conv.peer ? conv.name : undefined,
          is_opted_out: nextOptOut,
        }),
      });
      conv.isOptedOut = nextOptOut;
      const listConv = state.inboxConversations.find((c) => c.peer === conv.peer);
      if (listConv) listConv.isOptedOut = nextOptOut;
      renderInboxPeerHeader(conv);
      renderInboxConversations();
      showToast(nextOptOut ? 'Kontak ditandai Opt-Out' : 'Kontak diaktifkan kembali (Opt-In)', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      optBtn.disabled = false;
    }
  });

  byId('btnCloseInboxNotes')?.addEventListener('click', () => {
    inboxNotesForceOpen = false;
    byId('inboxNotesPanel')?.classList.add('hidden');
  });

  function getNoteMentionContext(el) {
    if (!el) return null;
    const val = String(el.value || '');
    const caret = Number.isFinite(el.selectionStart) ? el.selectionStart : val.length;
    const before = val.slice(0, caret);
    const match = before.match(/(?:^|\s)@([a-zA-Z0-9._-]*)$/);
    if (!match) return null;
    const term = match[1].toLowerCase();
    const startIdx = before.length - match[1].length - 1;
    const candidates = (state.inboxAgents || []).filter((a) => {
      if (!term) return true;
      return `${a.username || ''} ${a.full_name || ''}`.toLowerCase().includes(term);
    });
    return { term, startIdx, caret, candidates: candidates.slice(0, 6) };
  }

  function hideNoteMentionBox() {
    const box = byId('inboxNoteMentionBox');
    if (box) {
      box.classList.add('hidden');
      box.innerHTML = '';
    }
    inboxMentionIndex = 0;
  }

  function renderNoteMentionBox() {
    const inputEl = byId('inboxNoteInput');
    const box = byId('inboxNoteMentionBox');
    const ctx = getNoteMentionContext(inputEl);
    if (!ctx || ctx.candidates.length === 0 || !box) {
      hideNoteMentionBox();
      return;
    }
    if (inboxMentionIndex >= ctx.candidates.length) inboxMentionIndex = 0;
    box.innerHTML = ctx.candidates
      .map(
        (a, idx) => `
          <button type="button" data-note-mention-idx="${idx}" class="w-full text-left rounded-lg px-2.5 py-1.5 text-xs ${
            idx === inboxMentionIndex ? 'bg-[var(--brand-surface)] text-[var(--brand-surface-text)]' : 'hover:bg-[var(--bg-subtle)]'
          }">
            <span class="font-bold">@${escapeHtml(a.username)}</span>
            <span class="app-text-muted ml-1">${escapeHtml(a.full_name || '')}</span>
          </button>`
      )
      .join('');
    box.classList.remove('hidden');
  }

  function applyNoteMention(idx) {
    const inputEl = byId('inboxNoteInput');
    const ctx = getNoteMentionContext(inputEl);
    const chosen = ctx?.candidates?.[idx];
    if (!inputEl || !chosen) return false;
    const val = String(inputEl.value || '');
    const insertText = `@${chosen.username} `;
    inputEl.value = val.slice(0, ctx.startIdx) + insertText + val.slice(ctx.caret);
    const nextPos = ctx.startIdx + insertText.length;
    inputEl.setSelectionRange(nextPos, nextPos);
    hideNoteMentionBox();
    inputEl.focus();
    return true;
  }

  byId('inboxNoteMentionBox')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-note-mention-idx]');
    if (btn) applyNoteMention(Number(btn.dataset.noteMentionIdx || 0));
  });

  byId('inboxNoteInput')?.addEventListener('input', renderNoteMentionBox);
  byId('inboxNoteInput')?.addEventListener('keydown', (e) => {
    const box = byId('inboxNoteMentionBox');
    if (!box || box.classList.contains('hidden')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      hideNoteMentionBox();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      inboxMentionIndex += 1;
      renderNoteMentionBox();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      inboxMentionIndex = Math.max(0, inboxMentionIndex - 1);
      renderNoteMentionBox();
    } else if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      applyNoteMention(inboxMentionIndex);
    }
  });

  byId('inboxNoteForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideNoteMentionBox();
    const conv = state.inboxActiveConv;
    const inputEl = byId('inboxNoteInput');
    const content = inputEl?.value.trim() || '';
    if (!conv || !content) return;
    try {
      const res = await apiFetch(
        `/api/messages/conversations/${encodeURIComponent(conv.peer)}/notes?session_id=${encodeURIComponent(conv.session_id)}`,
        { method: 'POST', body: JSON.stringify({ content }) }
      );
      if (inputEl) inputEl.value = '';
      if (res.data) handleInboxNoteEvent('added', res.data);
      showToast('Catatan internal disimpan', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('inboxNotesList')?.addEventListener('click', async (e) => {
    const delBtn = e.target.closest('button[data-delete-note]');
    if (!delBtn) return;
    const noteId = delBtn.dataset.deleteNote;
    delBtn.disabled = true;
    try {
      await apiFetch(`/api/messages/notes/${encodeURIComponent(noteId)}`, { method: 'DELETE' });
      handleInboxNoteEvent('deleted', {
        id: noteId,
        session_id: state.inboxActiveConv?.session_id,
        peer_key: canonicalPeerKeyClient(state.inboxActiveConv?.peer || '') || state.inboxActiveConv?.peer,
      });
    } catch (err) {
      showToast(err.message, 'error');
      delBtn.disabled = false;
    }
  });

  byId('inboxProfileForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const conv = state.inboxActiveConv;
    if (!conv || conv.peer.endsWith('@g.us')) return showToast('Hanya dapat menyimpan kontak nomor personal', 'warn');
    const saveBtn = byId('btnSaveInboxProfile');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const nextOpt = Boolean(byId('inboxProfileOptOut')?.checked);
      const nextName = byId('inboxProfileName')?.value.trim() || '';
      const tagIds = Array.from(document.querySelectorAll('.inbox-profile-tag-chk:checked')).map((cb) => Number(cb.value));
      const custom_fields = {};
      String(byId('inboxProfileCustomFields')?.value || '')
        .split(/\r?\n/)
        .forEach((line) => {
          const clean = line.trim();
          if (!clean) return;
          const eqIdx = clean.indexOf('=');
          if (eqIdx > 0) {
            const k = clean.slice(0, eqIdx).trim().toLowerCase();
            const v = clean.slice(eqIdx + 1).trim();
            if (k && v) custom_fields[k] = v;
          }
        });
      await apiFetch(`/api/sessions/${encodeURIComponent(conv.session_id)}/contacts`, {
        method: 'POST',
        body: JSON.stringify({
          phone_number: conv.peer,
          name: nextName,
          notes: byId('inboxProfileNotes')?.value.trim() || '',
          custom_fields,
          tagIds,
          is_opted_out: nextOpt,
        }),
      });
      conv.name = nextName || conv.peer;
      conv.isOptedOut = nextOpt;
      const listConv = state.inboxConversations.find((c) => c.peer === conv.peer);
      if (listConv) {
        listConv.name = conv.name;
        listConv.isOptedOut = nextOpt;
      }
      renderInboxPeerHeader(conv);
      renderInboxConversations();
      closeModal('inboxContactModal');
      showToast('Profil kontak CRM diperbarui', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  byId('btnInboxWaBlock')?.addEventListener('click', async () => {
    const conv = state.inboxActiveConv;
    if (!conv || conv.peer.endsWith('@g.us')) return;
    const nextBlock = !inboxActiveProfileWaBlocked;
    const addToGlobal = Boolean(byId('inboxProfileGlobalBlock')?.checked);
    const btn = byId('btnInboxWaBlock');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(conv.session_id)}/contacts/block`, {
        method: 'POST',
        body: JSON.stringify({ peer: conv.peer, block: nextBlock, addToGlobalBlocklist: addToGlobal }),
      });
      inboxActiveProfileWaBlocked = Boolean(res.data?.blocked);
      if (btn) btn.textContent = inboxActiveProfileWaBlocked ? 'Buka Blokir WA' : 'Blokir di WhatsApp';
      showToast(nextBlock ? 'Kontak diblokir di WhatsApp' : 'Blokir kontak dibuka', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const debouncedInboxSearch = debounce(() => loadInboxConversations(1), 280);
  byId('inboxSearchInput')?.addEventListener('input', debouncedInboxSearch);

  byId('inboxConversationsList')?.addEventListener('click', (e) => {
    const bulkChk = e.target.closest('input[data-inbox-bulk-check]');
    if (bulkChk) {
      const peer = bulkChk.dataset.inboxBulkCheck;
      if (bulkChk.checked) state.inboxSelectedPeers.add(peer);
      else state.inboxSelectedPeers.delete(peer);
      syncInboxBulkBarUi();
      return;
    }
    if (e.target.closest('[data-inbox-check-wrap]')) return;
    const loadMoreBtn = e.target.closest('#btnInboxLoadMoreConvs');
    if (loadMoreBtn) {
      if (state.inboxConvPagination.page < state.inboxConvPagination.totalPages) {
        loadInboxConversations(state.inboxConvPagination.page + 1, { append: true });
      }
      return;
    }
    const deleteInboxBtn = e.target.closest('button[data-delete-inbox-peer]');
    if (deleteInboxBtn) {
      executeDeletePeerHistory({
        peer: deleteInboxBtn.dataset.deleteInboxPeer,
        sessionId: byId('inboxSessionSelect')?.value || '',
        displayName: deleteInboxBtn.dataset.deleteInboxName || '',
        forceScope: 'session_peer',
      });
      return;
    }
    const btn = e.target.closest('button[data-inbox-peer]');
    if (btn) openInboxThread(btn.dataset.inboxPeer);
  });

  byId('inboxThreadContainer')?.addEventListener('click', async (e) => {
    const olderBtn = e.target.closest('#btnInboxLoadOlder');
    if (olderBtn) {
      loadOlderInboxMessages();
      return;
    }
    const deleteLogBtn = e.target.closest('button[data-delete-log]');
    if (deleteLogBtn) {
      executeDeleteSingleLog(deleteLogBtn.dataset.deleteLog);
      return;
    }
    const retryBtn = e.target.closest('button[data-retry-log]');
    if (retryBtn) {
      await executeRetry(retryBtn.dataset.retryLog);
      if (state.inboxActiveConv) {
        await refreshActiveInboxTail(state.inboxActiveConv.session_id, state.inboxActiveConv.peer);
      }
      return;
    }
    const previewPdfBtn = e.target.closest('button[data-preview-pdf]');
    if (previewPdfBtn) {
      openPdfPreviewTab(previewPdfBtn.dataset.previewPdf, previewPdfBtn.dataset.mediaIndex || '0');
      return;
    }
    const starBtn = e.target.closest('button[data-star-msg]');
    if (starBtn && state.inboxActiveConv) {
      const conv = state.inboxActiveConv;
      const logId = starBtn.dataset.starMsg ? Number(starBtn.dataset.starMsg) : null;
      const waMessageId = starBtn.dataset.starWa || null;
      const starred = starBtn.dataset.starNext === '1';
      starBtn.disabled = true;
      try {
        const res = await apiFetch('/api/messages/star', {
          method: 'POST',
          body: JSON.stringify({
            session_id: conv.session_id,
            ...(logId ? { logId } : {}),
            ...(waMessageId ? { waMessageId } : {}),
            starred,
          }),
        });
        const updatedLog = res.data?.log;
        if (updatedLog) {
          const idx = state.inboxThread.findIndex((m) => Number(m.id) === Number(updatedLog.id));
          if (idx !== -1) state.inboxThread[idx] = { ...state.inboxThread[idx], ...updatedLog };
          renderInboxThread({ scrollMode: 'keep' });
        }
        showToast(starred ? 'Pesan ditandai berbintang' : 'Bintang pesan dilepas', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        starBtn.disabled = false;
      }
      return;
    }
    const quoteBtn = e.target.closest('button[data-quote-msg]');
    if (quoteBtn) {
      setInboxQuoteTarget(quoteBtn.dataset.quoteMsg, quoteBtn.dataset.quoteText || '');
      return;
    }
    const reactBtn = e.target.closest('button[data-react-msg]');
    if (reactBtn && state.inboxActiveConv) {
      const waMessageId = reactBtn.dataset.reactMsg;
      const conv = state.inboxActiveConv;
      let emoji = '👍';
      const swalRes = await fireInboxSwal({
        title: 'Kirim Reaksi Emoji',
        input: 'select',
        inputOptions: {
          '👍': '👍 Jempol',
          '❤️': '❤️ Hati',
          '🙏': '🙏 Terima kasih',
          '😂': '😂 Tertawa',
          '😢': '😢 Sedih',
          '': 'Hapus Reaksi',
        },
        inputValue: '👍',
      });
      if (swalRes) {
        if (!swalRes.isConfirmed) return;
        emoji = String(swalRes.value ?? '');
      }
      try {
        await apiFetch('/api/messages/react', {
          method: 'POST',
          body: JSON.stringify({ session_id: conv.session_id, waMessageId, emoji }),
        });
        showToast(emoji ? `Reaksi ${emoji} dikirim` : 'Reaksi dihapus', 'success');
        await refreshActiveInboxTail(conv.session_id, conv.peer);
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const editBtn = e.target.closest('button[data-edit-msg]');
    if (editBtn && state.inboxActiveConv) {
      const waMessageId = editBtn.dataset.editMsg;
      const prevText = editBtn.dataset.editText || '';
      const conv = state.inboxActiveConv;
      const promptedEdit = await promptDialogValue({
        title: 'Ubah Teks Pesan Terkirim',
        inputType: 'textarea',
        richEditor: true,
        inputValue: prevText,
        inputLabel: 'Catatan: WhatsApp hanya mengizinkan edit dalam jendela waktu singkat.',
        confirmButtonText: 'Simpan Perubahan',
      });
      if (promptedEdit === null) return;
      const nextContent = promptedEdit.trim();
      if (!nextContent) return showToast('Teks pesan baru tidak boleh kosong', 'warn');
      try {
        await apiFetch('/api/messages/edit', {
          method: 'POST',
          body: JSON.stringify({ session_id: conv.session_id, waMessageId, content: nextContent }),
        });
        showToast('Pesan berhasil diubah', 'success');
        await refreshActiveInboxTail(conv.session_id, conv.peer);
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const forwardBtn = e.target.closest('button[data-forward-msg]');
    if (forwardBtn && state.inboxActiveConv) {
      const waMessageId = forwardBtn.dataset.forwardMsg;
      const conv = state.inboxActiveConv;
      const promptedFwd = await promptDialogValue({
        title: 'Teruskan Pesan WhatsApp',
        inputLabel: 'Masukkan nomor WA (08.../628...) atau ID Grup (@g.us) tujuan:',
        inputPlaceholder: '6281234567890',
        confirmButtonText: 'Teruskan',
      });
      if (promptedFwd === null) return;
      const targetTo = promptedFwd.trim();
      if (!targetTo) return showToast('Tujuan penerusan wajib diisi', 'warn');
      try {
        await apiFetch('/api/messages/forward', {
          method: 'POST',
          body: JSON.stringify({ session_id: conv.session_id, waMessageId, to: targetTo }),
        });
        showToast('Pesan diteruskan ke tujuan', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const revokeBtn = e.target.closest('button[data-revoke-msg]');
    if (revokeBtn && state.inboxActiveConv) {
      const waMessageId = revokeBtn.dataset.revokeMsg;
      const conv = state.inboxActiveConv;
      if (window.Swal && typeof window.Swal.fire === 'function') {
        const res = await fireInboxSwal({
          title: 'Tarik Pesan WhatsApp',
          html: '<p class="mb-2">Pilih cakupan penghapusan pesan ini:</p><label class="min-h-[36px] inline-flex items-center gap-2 text-xs app-text-primary cursor-pointer"><input id="swalRevokeEveryone" type="checkbox" checked class="app-checkbox" /><span>Hapus untuk semua penerima (delete for everyone)</span></label>',
          confirmButtonText: 'Hapus Pesan',
          preConfirm: () => Boolean(document.getElementById('swalRevokeEveryone')?.checked),
        });
        if (!res || !res.isConfirmed) return;
        try {
          await apiFetch('/api/messages/revoke', {
            method: 'POST',
            body: JSON.stringify({ session_id: conv.session_id, waMessageId, everyone: Boolean(res.value) }),
          });
          showToast(res.value ? 'Pesan ditarik untuk semua penerima' : 'Pesan dihapus di sisi pengirim', 'success');
          await refreshActiveInboxTail(conv.session_id, conv.peer);
        } catch (err) {
          showToast(err.message, 'error');
        }
        return;
      }
      openConfirmModal('Tarik Pesan WhatsApp', 'Pesan akan ditarik untuk semua penerima (delete for everyone).', async () => {
        try {
          await apiFetch('/api/messages/revoke', {
            method: 'POST',
            body: JSON.stringify({ session_id: conv.session_id, waMessageId, everyone: true }),
          });
          showToast('Pesan berhasil ditarik', 'success');
          await refreshActiveInboxTail(conv.session_id, conv.peer);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      return;
    }
    const dlBtn = e.target.closest('button[data-download-media]');
    if (dlBtn) {
      downloadLogMediaAttachment(
        dlBtn.dataset.downloadMedia,
        dlBtn.dataset.mediaIndex || '0',
        dlBtn.dataset.mediaFilename || 'lampiran'
      );
    }
  });

  byId('inboxThreadContainer')?.addEventListener('scroll', syncInboxScrollBottomBtn);

  byId('btnInboxScrollBottom')?.addEventListener('click', () => {
    const container = byId('inboxThreadContainer');
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
    byId('btnInboxScrollBottom')?.classList.add('hidden');
  });

  byId('inboxTemplateSelect')?.addEventListener('change', (e) => {
    const source = state.templateOptions.length > 0 ? state.templateOptions : state.templates;
    const tpl = source.find((t) => String(t.id) === e.target.value);
    if (tpl) {
      const replyInput = byId('inboxReplyInput');
      const body = String(tpl.body || '');
      if (replyInput.__richEditor) {
        const ctx = replyInput.__richEditor.getCaretContext();
        if (ctx.value) {
          replyInput.__richEditor.replaceRange(ctx.caret, ctx.selectionEnd, body);
        } else {
          replyInput.value = body;
          replyInput.focus();
        }
      } else {
        const val = String(replyInput.value || '');
        if (val && Number.isFinite(replyInput.selectionStart)) {
          const start = replyInput.selectionStart;
          const end = replyInput.selectionEnd ?? start;
          replyInput.value = val.slice(0, start) + body + val.slice(end);
          const caret = start + body.length;
          replyInput.setSelectionRange(caret, caret);
        } else {
          replyInput.value = body;
        }
        replyInput.focus();
      }
      const conv = state.inboxActiveConv;
      if (conv) saveInboxDraft(conv.session_id, conv.peer, replyInput.value);
    }
  });

  function getSlashContext(replyInput) {
    if (!replyInput) return null;
    let val;
    let caret;
    if (replyInput.__richEditor) {
      const ctx = replyInput.__richEditor.getCaretContext();
      val = String(ctx.value || '');
      caret = Number.isFinite(ctx.caret) ? ctx.caret : val.length;
    } else {
      val = String(replyInput.value || '');
      caret = Number.isFinite(replyInput.selectionStart) ? replyInput.selectionStart : val.length;
    }
    const before = val.slice(0, caret);
    const match = before.match(/(?:^|\s)\/([^\s\n/]*)$/);
    if (!match) return null;
    const term = match[1].trim().toLowerCase();
    const slashStart = before.length - match[1].length - 1;
    const source = state.templateOptions.length > 0 ? state.templateOptions : state.templates;
    const matches = (source || [])
      .filter((t) => {
        if (!term) return true;
        return `${t.title || t.name || ''} ${t.body || ''}`.toLowerCase().includes(term);
      })
      .slice(0, 6);
    return { slashStart, caret, term, matches };
  }

  function hideSlashSuggestions() {
    const box = byId('inboxSlashSuggestions');
    if (box) {
      box.classList.add('hidden');
      box.innerHTML = '';
    }
    inboxSlashIndex = 0;
  }

  function renderSlashSuggestions() {
    const replyInput = byId('inboxReplyInput');
    const box = byId('inboxSlashSuggestions');
    if (!replyInput || !box) return;
    const ctx = getSlashContext(replyInput);
    const matches = ctx?.matches || [];
    if (matches.length === 0) {
      hideSlashSuggestions();
      return;
    }
    if (inboxSlashIndex >= matches.length) inboxSlashIndex = 0;
    box.innerHTML = matches
      .map(
        (t, idx) => `
        <button type="button" data-slash-idx="${idx}" class="w-full text-left rounded-lg px-2.5 py-1.5 transition-colors ${
          idx === inboxSlashIndex ? 'bg-[var(--brand-surface)] text-[var(--brand-surface-text)]' : 'hover:bg-[var(--bg-subtle)]'
        }">
          <p class="font-bold truncate">/${escapeHtml(t.title || t.name || `Template ${t.id}`)}</p>
          <p class="text-[11px] app-text-muted truncate">${escapeHtml(String(t.body || '').slice(0, 90))}</p>
        </button>`
      )
      .join('');
    box.classList.remove('hidden');
  }

  function applySlashSelection(idx) {
    const replyInput = byId('inboxReplyInput');
    const tplSelect = byId('inboxTemplateSelect');
    if (!replyInput) return false;
    const ctx = getSlashContext(replyInput);
    const chosen = ctx?.matches?.[idx];
    if (!chosen) return false;
    const insertBody = String(chosen.body || '');
    if (replyInput.__richEditor) {
      replyInput.__richEditor.replaceRange(ctx.slashStart, ctx.caret, insertBody);
    } else {
      const val = String(replyInput.value || '');
      replyInput.value = val.slice(0, ctx.slashStart) + insertBody + val.slice(ctx.caret);
      const nextCaret = ctx.slashStart + insertBody.length;
      replyInput.setSelectionRange(nextCaret, nextCaret);
    }
    if (tplSelect && chosen.id != null) {
      tplSelect.value = String(chosen.id);
    }
    const conv = state.inboxActiveConv;
    if (conv) saveInboxDraft(conv.session_id, conv.peer, replyInput.value);
    hideSlashSuggestions();
    replyInput.focus();
    return true;
  }

  byId('inboxSlashSuggestions')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-slash-idx]');
    if (btn) applySlashSelection(Number(btn.dataset.slashIdx || 0));
  });

  byId('inboxReplyInput')?.addEventListener('input', () => {
    renderSlashSuggestions();
    const conv = state.inboxActiveConv;
    const replyInput = byId('inboxReplyInput');
    if (replyInput && !replyInput.value.trim() && byId('inboxTemplateSelect')) {
      byId('inboxTemplateSelect').value = '';
    }
    if (!conv) return;
    if (replyInput) saveInboxDraft(conv.session_id, conv.peer, replyInput.value);
    const now = Date.now();
    if (now - lastInboxTypingEmitAt > 1800) {
      lastInboxTypingEmitAt = now;
      emitInboxTyping(conv.session_id, conv.peer, true);
    }
    if (inboxTypingStopTimer) clearTimeout(inboxTypingStopTimer);
    inboxTypingStopTimer = setTimeout(() => {
      if (state.inboxActiveConv) {
        emitInboxTyping(state.inboxActiveConv.session_id, state.inboxActiveConv.peer, false);
      }
    }, 2800);
  });

  byId('inboxReplyInput')?.addEventListener('paste', async (e) => {
    const conv = state.inboxActiveConv;
    if (!conv) return;
    const cbData = e.clipboardData || e.detail?.clipboardData;
    const itemFiles = Array.from(cbData?.items || [])
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    const files = cbData?.files?.length ? Array.from(cbData.files) : itemFiles;
    if (files.length === 0) return;
    e.preventDefault();
    await readFilesIntoMediaSlot(files, 'inbox', { maxMb: 10, maxItems: 10 });
    renderInboxMediaAttachmentUi();
    showToast(`${files.length} file ditempel dari clipboard`, 'success');
  });

  const inboxFormDropEl = byId('inboxReplyForm');
  inboxFormDropEl?.addEventListener('dragover', (e) => {
    if (!state.inboxActiveConv) return;
    e.preventDefault();
    inboxFormDropEl.classList.add('ring-2', 'ring-[var(--brand-primary)]', 'bg-[var(--brand-surface)]');
  });
  inboxFormDropEl?.addEventListener('dragleave', () => {
    inboxFormDropEl.classList.remove('ring-2', 'ring-[var(--brand-primary)]', 'bg-[var(--brand-surface)]');
  });
  inboxFormDropEl?.addEventListener('drop', async (e) => {
    inboxFormDropEl.classList.remove('ring-2', 'ring-[var(--brand-primary)]', 'bg-[var(--brand-surface)]');
    if (!state.inboxActiveConv) return;
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    e.preventDefault();
    await readFilesIntoMediaSlot(files, 'inbox', { maxMb: 10, maxItems: 10 });
    renderInboxMediaAttachmentUi();
    showToast(`${files.length} lampiran ditambahkan`, 'success');
  });

  byId('inboxReplyInput')?.addEventListener('keydown', (e) => {
    const slashBox = byId('inboxSlashSuggestions');
    const slashVisible = slashBox && !slashBox.classList.contains('hidden');
    if (slashVisible) {
      if (e.key === 'Escape') {
        e.preventDefault();
        hideSlashSuggestions();
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        inboxSlashIndex += 1;
        renderSlashSuggestions();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        inboxSlashIndex = Math.max(0, inboxSlashIndex - 1);
        renderSlashSuggestions();
        return;
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        applySlashSelection(inboxSlashIndex);
        return;
      }
    }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const list = state.inboxConversations || [];
      if (list.length > 0) {
        e.preventDefault();
        const curIdx = list.findIndex((c) => c.peer === state.inboxActiveConv?.peer);
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = curIdx === -1 ? 0 : (curIdx + delta + list.length) % list.length;
        openInboxThread(list[nextIdx].peer);
      }
      return;
    }
    if ((e.key === 'Enter' && (e.ctrlKey || (!e.shiftKey && !e.altKey))) && !e.isComposing) {
      e.preventDefault();
      byId('inboxReplyForm')?.requestSubmit();
    }
  });

  byId('inboxSendAsDocument')?.addEventListener('change', (e) => {
    if (e.target.checked && byId('inboxSendAsSticker')) byId('inboxSendAsSticker').checked = false;
  });
  byId('inboxSendAsSticker')?.addEventListener('change', (e) => {
    if (e.target.checked && byId('inboxSendAsDocument')) byId('inboxSendAsDocument').checked = false;
  });

  function stopVoiceRecorderUi() {
    if (activeVoiceTimer) {
      clearInterval(activeVoiceTimer);
      activeVoiceTimer = null;
    }
    if (activeVoiceStream) {
      activeVoiceStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
      activeVoiceStream = null;
    }
    const btn = byId('btnInboxVoiceRecord');
    if (btn) {
      btn.classList.remove('app-btn-danger');
      btn.classList.add('app-btn-secondary');
      const sp = btn.querySelector('span');
      if (sp) sp.textContent = 'Rekam Suara';
    }
    byId('inboxVoiceStatus')?.classList.add('hidden');
  }

  byId('btnCancelInboxVoice')?.addEventListener('click', () => {
    activeVoiceCancelled = true;
    if (activeVoiceRecorder && activeVoiceRecorder.state !== 'inactive') {
      try {
        activeVoiceRecorder.stop();
      } catch {}
    } else {
      stopVoiceRecorderUi();
    }
  });

  byId('btnInboxVoiceRecord')?.addEventListener('click', async () => {
    const conv = state.inboxActiveConv;
    if (!conv) return;
    if (activeVoiceRecorder && activeVoiceRecorder.state === 'recording') {
      activeVoiceCancelled = false;
      activeVoiceRecorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof window.MediaRecorder !== 'function') {
      return showToast('Browser ini tidak mendukung perekam suara mikrofon', 'warn');
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      activeVoiceStream = stream;
      activeVoiceCancelled = false;
      const mimeType = MediaRecorder.isTypeSupported('audio/ogg; codecs=opus')
        ? 'audio/ogg; codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm; codecs=opus')
          ? 'audio/webm; codecs=opus'
          : 'audio/webm';
      const chunks = [];
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      activeVoiceRecorder = rec;
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = async () => {
        stopVoiceRecorderUi();
        activeVoiceRecorder = null;
        if (activeVoiceCancelled || chunks.length === 0) return;
        const blob = new Blob(chunks, { type: rec.mimeType || mimeType });
        const reader = new FileReader();
        reader.onload = async () => {
          const dataUrl = String(reader.result || '');
          const b64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
          const cleanMime = String(blob.type || 'audio/ogg').split(';')[0];
          const ext = cleanMime.includes('ogg') ? 'ogg' : 'webm';
          try {
            await apiFetch('/api/messages/send', {
              method: 'POST',
              body: JSON.stringify({
                session_id: conv.session_id,
                to: conv.peer,
                mediaBase64: b64,
                mimetype: cleanMime,
                filename: `voice-note.${ext}`,
                ptt: true,
                sendAudioAsVoice: true,
              }),
            });
            showToast('Pesan suara (PTT) masuk ke antrean kirim', 'success');
            await refreshActiveInboxTail(conv.session_id, conv.peer);
          } catch (err) {
            showToast(err.message, 'error');
          }
        };
        reader.readAsDataURL(blob);
      };

      const startTs = Date.now();
      const timerEl = byId('inboxVoiceTimer');
      if (timerEl) timerEl.textContent = '00:00';
      byId('inboxVoiceStatus')?.classList.remove('hidden');
      const btn = byId('btnInboxVoiceRecord');
      if (btn) {
        btn.classList.remove('app-btn-secondary');
        btn.classList.add('app-btn-danger');
        const sp = btn.querySelector('span');
        if (sp) sp.textContent = 'Selesai & Kirim';
      }
      activeVoiceTimer = setInterval(() => {
        const secs = Math.floor((Date.now() - startTs) / 1000);
        const mm = String(Math.floor(secs / 60)).padStart(2, '0');
        const ss = String(secs % 60).padStart(2, '0');
        if (timerEl) timerEl.textContent = `${mm}:${ss}`;
      }, 500);
      rec.start();
    } catch (err) {
      stopVoiceRecorderUi();
      showToast(`Akses mikrofon ditolak/gagal: ${err.message}`, 'error');
    }
  });

  byId('btnInboxAttachMedia')?.addEventListener('click', () => {
    const inputEl = byId('inboxMediaFile');
    if (inputEl && !inputEl.disabled) inputEl.click();
  });

  byId('inboxMediaFile')?.addEventListener('change', async (e) => {
    const items = await readFilesIntoMediaSlot(e.target.files, 'inbox', {
      maxMb: 10,
      maxItems: 10,
      autoCompress: true,
    });
    e.target.value = '';
    if (!items || items.length === 0) {
      clearInboxMediaAttachment();
      return;
    }
    renderInboxMediaAttachmentUi();
  });

  byId('inboxMediaBadge')?.addEventListener('click', (e) => {
    const rmBtn = e.target.closest('button[data-inbox-remove-media]');
    if (!rmBtn) return;
    const idx = Number(rmBtn.dataset.inboxRemoveMedia);
    if (Array.isArray(state.uploadedMedia.inbox) && Number.isFinite(idx)) {
      state.uploadedMedia.inbox.splice(idx, 1);
      renderInboxMediaAttachmentUi();
    }
  });

  byId('btnClearInboxMedia')?.addEventListener('click', clearInboxMediaAttachment);

  byId('inboxReplyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const conv = state.inboxActiveConv;
    const replyInput = byId('inboxReplyInput');
    const sendBtn = byId('btnInboxSend');
    const tplSelect = byId('inboxTemplateSelect');
    const msg = replyInput.value.trim();
    const mediaList = Array.isArray(state.uploadedMedia.inbox) ? state.uploadedMedia.inbox : [];
    if (!conv || (!msg && mediaList.length === 0)) return;

    sendBtn.disabled = true;
    try {
      await apiFetch('/api/messages/send', {
        method: 'POST',
        body: JSON.stringify({
          session_id: conv.session_id,
          to: conv.peer,
          message: msg,
          ...(tplSelect.value ? { template_id: Number(tplSelect.value) } : {}),
          ...(state.inboxQuoteTarget?.waMessageId ? { quotedMessageId: state.inboxQuoteTarget.waMessageId } : {}),
          ...(byId('inboxSendAsDocument')?.checked ? { sendMediaAsDocument: true } : {}),
          ...(byId('inboxSendAsSticker')?.checked ? { sendMediaAsSticker: true } : {}),
          compose: Boolean(msg),
          ...(mediaList.length > 0
            ? {
                mediaBase64: mediaList[0].base64,
                mimetype: mediaList[0].mimetype,
                filename: mediaList[0].filename,
                mediaItems: mediaList.map((f) => ({
                  mediaBase64: f.base64,
                  mimetype: f.mimetype,
                  filename: f.filename,
                })),
                caption: msg,
              }
            : {}),
        }),
      });
      replyInput.value = '';
      tplSelect.value = '';
      clearInboxDraft(conv.session_id, conv.peer);
      clearInboxQuoteTarget();
      clearInboxMediaAttachment();
      showToast('Balasan dimasukkan ke antrean', 'success');
      await refreshActiveInboxTail(conv.session_id, conv.peer);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      sendBtn.disabled = false;
    }
  });

  const inboxLocCtrl = bindLocationPickerGroup({
    latEl: byId('inboxLocLat'),
    lngEl: byId('inboxLocLng'),
    nameEl: byId('inboxLocName'),
    addrEl: byId('inboxLocAddress'),
    pasteInputEl: byId('inboxLocPasteInput'),
    pasteBtnEl: byId('btnInboxParseLocPaste'),
    gpsBtnEl: byId('btnInboxUseGps'),
    mapBtnEl: byId('btnInboxOpenMap'),
    gpsStatusEl: byId('inboxGpsStatus'),
    presetTrayEl: byId('inboxLocPresetsTray'),
    savePresetBtnEl: byId('btnInboxSaveLocPreset'),
    openMapsLinkEl: byId('linkInboxOpenMaps'),
    onOpenMap: (mapOpts) => openInteractiveMapPicker(mapOpts),
  });
  const inboxPollCtrl = bindPollBuilder({
    textareaEl: byId('inboxPollOptions'),
    builderEl: byId('inboxPollBuilder'),
  });

  const switchInboxRichTab = (kind = 'location') => {
    const cleanKind = ['location', 'contact', 'poll'].includes(kind) ? kind : 'location';
    if (byId('inboxRichKindInput')) byId('inboxRichKindInput').value = cleanKind;
    const tabs = document.querySelectorAll('[data-inbox-rich-tab]');
    setTabActive(tabs, (b) => b.dataset.inboxRichTab === cleanKind);
    byId('inboxRichLocationBox')?.classList.toggle('hidden', cleanKind !== 'location');
    byId('inboxRichContactBox')?.classList.toggle('hidden', cleanKind !== 'contact');
    byId('inboxRichPollBox')?.classList.toggle('hidden', cleanKind !== 'poll');
  };

  const openInboxRichModal = (kind = 'location') => {
    const conv = state.inboxActiveConv;
    if (!conv) return showToast('Pilih utas percakapan terlebih dahulu.', 'warn');
    const sess = (state.sessions || []).find((s) => s.session_id === conv.session_id);
    const isCloud = sess?.driver_type === 'cloud_api';
    const pollTab = byId('tabInboxRichPoll');
    if (pollTab) {
      pollTab.disabled = isCloud;
      pollTab.classList.toggle('opacity-50', isCloud);
    }
    const sub = byId('inboxRichModalSubtitle');
    if (sub) sub.textContent = `Tujuan: ${conv.name || conv.contactName || conv.peer} (${conv.session_id})`;
    switchInboxRichTab(isCloud && kind === 'poll' ? 'location' : kind);
    inboxLocCtrl.syncExternalLinks();
    openModal('inboxRichModal');
  };

  byId('btnInboxSendLocation')?.addEventListener('click', () => openInboxRichModal('location'));
  byId('btnInboxSendContact')?.addEventListener('click', () => openInboxRichModal('contact'));
  byId('btnInboxSendPoll')?.addEventListener('click', () => openInboxRichModal('poll'));
  document.querySelectorAll('[data-inbox-rich-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!btn.disabled) switchInboxRichTab(btn.dataset.inboxRichTab);
    });
  });

  byId('btnPickInboxVcardContact')?.addEventListener('click', () => {
    const sid = state.inboxActiveConv?.session_id || '';
    openVcardContactPicker({
      sessionId: sid,
      onSelect: (picked) => {
        if (byId('inboxVcardName')) byId('inboxVcardName').value = picked.name || '';
        if (byId('inboxVcardPhone')) byId('inboxVcardPhone').value = picked.phone || '';
        if (byId('inboxVcardOrg') && picked.org) byId('inboxVcardOrg').value = picked.org;
      },
    });
  });

  byId('inboxRichForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const conv = state.inboxActiveConv;
    if (!conv) return;
    const kind = byId('inboxRichKindInput')?.value || 'location';
    const payload = {
      session_id: conv.session_id,
      to: conv.peer,
      message: '',
      ...(state.inboxQuoteTarget?.waMessageId ? { quotedMessageId: state.inboxQuoteTarget.waMessageId } : {}),
    };

    if (kind === 'location') {
      const latRaw = byId('inboxLocLat')?.value.trim() || '';
      const lngRaw = byId('inboxLocLng')?.value.trim() || '';
      const lat = Number(latRaw);
      const lng = Number(lngRaw);
      if (latRaw === '' || lngRaw === '' || !Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return showToast('Isi koordinat Latitude (-90..90) dan Longitude (-180..180) atau ambil GPS.', 'warn');
      }
      const name = byId('inboxLocName')?.value.trim() || '';
      const address = byId('inboxLocAddress')?.value.trim() || '';
      payload.location = { latitude: lat, longitude: lng, ...(name ? { name } : {}), ...(address ? { address } : {}) };
    } else if (kind === 'contact') {
      const name = byId('inboxVcardName')?.value.trim() || '';
      const phone = byId('inboxVcardPhone')?.value.trim() || '';
      const org = byId('inboxVcardOrg')?.value.trim() || '';
      const email = byId('inboxVcardEmail')?.value.trim() || '';
      if (!name || phone.replace(/\D/g, '').length < 5) {
        return showToast('Isi nama tampilan dan nomor kontak vCard yang valid.', 'warn');
      }
      payload.contact = { name, phone, ...(org ? { org } : {}), ...(email ? { email } : {}) };
    } else if (kind === 'poll') {
      const title = byId('inboxPollTitle')?.value.trim() || '';
      const opts = Array.from(
        new Set(
          String(byId('inboxPollOptions')?.value || '')
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter(Boolean)
        )
      ).slice(0, 12);
      if (!title || opts.length < 2) {
        return showToast('Isi pertanyaan polling dan minimal 2 opsi unik.', 'warn');
      }
      payload.poll = {
        title,
        options: opts,
        allowMultipleAnswers: Boolean(byId('inboxPollMultiCheck')?.checked),
      };
    }

    const submitBtn = byId('btnInboxRichSubmit');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await apiFetch('/api/messages/send', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (kind === 'poll') {
        if (byId('inboxPollTitle')) byId('inboxPollTitle').value = '';
        if (byId('inboxPollOptions')) byId('inboxPollOptions').value = '';
        if (byId('inboxPollMultiCheck')) byId('inboxPollMultiCheck').checked = false;
        inboxPollCtrl.syncFromTextarea();
      } else if (kind === 'contact') {
        if (byId('inboxVcardName')) byId('inboxVcardName').value = '';
        if (byId('inboxVcardPhone')) byId('inboxVcardPhone').value = '';
        if (byId('inboxVcardOrg')) byId('inboxVcardOrg').value = '';
        if (byId('inboxVcardEmail')) byId('inboxVcardEmail').value = '';
      }
      clearInboxQuoteTarget();
      closeModal('inboxRichModal');
      showToast('Konten dimasukkan ke antrean pengiriman', 'success');
      await refreshActiveInboxTail(conv.session_id, conv.peer);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

const scheduleHistoryLocalRefresh = debounce(() => {
  if (!state.authType || state.activeView !== 'riwayat' || state.activeRiwayatSubtab !== 'main') return;
  const page =
    state.historyViewMode === 'grouped'
      ? state.historyGroupedPagination?.page || 1
      : state.historyPagination?.page || 1;
  loadHistoryTable(page);
}, 320);

export function handleLiveMessageDeleted(payload) {
  if (!payload || typeof payload !== 'object') return;
  const sid = payload.session_id ? String(payload.session_id) : '';
  const idSet = new Set(
    (Array.isArray(payload.logIds) ? payload.logIds : [])
      .map((x) => Number(x))
      .filter((x) => Number.isFinite(x) && x > 0)
  );
  const peerSet = new Set(
    (Array.isArray(payload.peers) ? payload.peers : [])
      .filter(Boolean)
      .map((p) => canonicalPeerKeyClient(p) || String(p))
  );
  if (idSet.size === 0 && peerSet.size === 0 && !sid) return;

  const rowMatches = (r) => {
    if (!r) return false;
    if (idSet.size > 0 && r.id != null) {
      return idSet.has(Number(r.id));
    }
    if (sid && r.session_id && r.session_id !== sid) return false;
    if (peerSet.size > 0) {
      const rp = canonicalPeerKeyClient(r.peer_key || r.target_number) || r.peer_key || r.target_number;
      return peerSet.has(rp);
    }
    return Boolean(sid && r.session_id === sid);
  };

  if (idSet.size > 0) {
    idSet.forEach((id) => {
      state.historySelectedIds?.delete?.(id);
      state.historySelectedFailedIds?.delete?.(id);
      document.querySelectorAll(`[data-msg-row-id="${id}"]`).forEach((el) => el.remove());
    });
  }

  let flatChanged = false;
  if (Array.isArray(state.historyRows) && state.historyRows.length > 0) {
    const beforeLen = state.historyRows.length;
    state.historyRows = state.historyRows.filter((r) => !rowMatches(r));
    const removed = beforeLen - state.historyRows.length;
    if (removed > 0) {
      flatChanged = true;
      if (state.historyPagination) {
        state.historyPagination.total = Math.max(0, Number(state.historyPagination.total || 0) - removed);
      }
    }
  }

  let threadChanged = false;
  if (Array.isArray(state.historyThread) && state.historyThread.length > 0) {
    const beforeThreadLen = state.historyThread.length;
    state.historyThread = state.historyThread.filter((r) => !rowMatches(r));
    if (state.historyThread.length !== beforeThreadLen) {
      threadChanged = true;
    }
  }

  if (state.historyActiveGroup) {
    const activePeer = canonicalPeerKeyClient(state.historyActiveGroup.peer_key) || state.historyActiveGroup.peer_key;
    const groupPeerMatches =
      peerSet.has(activePeer) &&
      (state.historyGroupScope === 'peer' || !sid || state.historyActiveGroup.session_id === sid);
    if ((idSet.size === 0 && groupPeerMatches) || (threadChanged && state.historyThread.length === 0)) {
      state.historyActiveGroup = null;
      state.historyThread = [];
      state.historyMobileThreadOpen = false;
      threadChanged = true;
    }
  }

  let groupedChanged = false;
  if (Array.isArray(state.historyGroupedRows) && state.historyGroupedRows.length > 0 && idSet.size === 0 && peerSet.size > 0) {
    const beforeGroupedLen = state.historyGroupedRows.length;
    state.historyGroupedRows = state.historyGroupedRows.filter((g) => {
      const gp = canonicalPeerKeyClient(g.peer_key) || g.peer_key;
      if (!peerSet.has(gp)) return true;
      if (state.historyGroupScope === 'peer') return false;
      return sid && g.session_id !== sid;
    });
    if (state.historyGroupedRows.length !== beforeGroupedLen) {
      groupedChanged = true;
    }
  }

  let inboxThreadChanged = false;
  if (Array.isArray(state.inboxThread) && state.inboxThread.length > 0) {
    const beforeInboxLen = state.inboxThread.length;
    state.inboxThread = state.inboxThread.filter((r) => !rowMatches(r));
    if (state.inboxThread.length !== beforeInboxLen) {
      inboxThreadChanged = true;
    }
  }

  if (state.inboxActiveConv) {
    const activeInboxPeer = canonicalPeerKeyClient(state.inboxActiveConv.peer) || state.inboxActiveConv.peer;
    const inboxPeerMatches =
      peerSet.has(activeInboxPeer) && (!sid || state.inboxActiveConv.session_id === sid);
    if ((idSet.size === 0 && inboxPeerMatches) || (inboxThreadChanged && state.inboxThread.length === 0)) {
      resetActiveInboxThreadUi('Riwayat percakapan dihapus. Pilih salah satu percakapan lain.');
      inboxThreadChanged = false;
    }
  }

  const onRiwayatMain = state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'main';
  const onRiwayatInbox = state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox';

  if (onRiwayatMain) {
    if (state.historyViewMode === 'flat') {
      if (flatChanged || idSet.size > 0) renderHistoryTable();
    } else {
      if (groupedChanged) renderGroupedHistoryList();
      if (threadChanged) {
        renderHistoryThreadHeader();
        renderHistoryThread();
      }
      if (idSet.size > 0) scheduleHistoryLocalRefresh();
    }
    syncHistoryFailedSelectionToolbar();
  } else {
    state.dirty.history = true;
  }

  if (onRiwayatInbox) {
    if (inboxThreadChanged) {
      renderInboxThread({ scrollMode: 'keep' });
    }
    scheduleInboxListRefresh();
    loadInboxUnreadSummary({ force: true });
  } else {
    state.dirty.inbox = true;
    loadInboxUnreadSummary();
  }

  scheduleTotalMessageSync(250);
}

export function handleMessageBatchEvent(kind, payload) {
  scheduleTotalMessageSync(300);
  if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'main') {
    scheduleHistoryLocalRefresh();
  } else {
    state.dirty.history = true;
  }
  if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
    scheduleInboxListRefresh();
  } else {
    state.dirty.inbox = true;
  }
  if (kind === 'failed' && payload?.error && state.activeView === 'riwayat') {
    showToast(`Sebagian pengiriman antrean gagal: ${payload.error}`, 'warn');
  }
}

export function handleInboxReadUpdated(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (
    payload.userId != null &&
    state.currentUser?.id != null &&
    Number(payload.userId) !== Number(state.currentUser.id)
  ) {
    return;
  }
  const sid = payload.session_id ? String(payload.session_id) : '';
  if (!sid) return;

  if (payload.all) {
    const prefix = `${sid}::`;
    for (const key of Array.from(state.inboxUnreadMap.keys())) {
      if (key.startsWith(prefix)) {
        state.inboxUnreadMap.delete(key);
      }
    }
    if (state.inboxSessionUnreadTotals instanceof Map) {
      state.inboxSessionUnreadTotals.set(sid, 0);
    }
    if (Array.isArray(state.inboxConversations)) {
      state.inboxConversations = state.inboxConversations.map((c) =>
        c.session_id === sid ? { ...c, unreadCount: 0 } : c
      );
    }
  } else if (payload.peer) {
    const rawPeer = String(payload.peer);
    const normPeer = canonicalPeerKeyClient(rawPeer) || rawPeer;
    const key = getUnreadKey(sid, normPeer);
    const rawKey = `${sid}::${rawPeer}`;
    const prevCount = Number(state.inboxUnreadMap.get(key) ?? state.inboxUnreadMap.get(rawKey) ?? 0);
    state.inboxUnreadMap.delete(key);
    if (rawKey !== key) state.inboxUnreadMap.delete(rawKey);
    if (state.inboxSessionUnreadTotals instanceof Map && prevCount > 0) {
      const curTotal = Number(state.inboxSessionUnreadTotals.get(sid) || 0);
      state.inboxSessionUnreadTotals.set(sid, Math.max(0, curTotal - prevCount));
    }
    if (Array.isArray(state.inboxConversations)) {
      state.inboxConversations = state.inboxConversations.map((c) =>
        c.session_id === sid && (canonicalPeerKeyClient(c.peer) || c.peer) === normPeer
          ? { ...c, unreadCount: 0 }
          : c
      );
    }
  }

  updateInboxUnreadBadge();
  updateInboxSessionSelectUnread();
  updateAuthChrome();
  if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
    renderInboxConversations();
  }
}

export function handleInboxHandoffEvent(payload) {
  if (!payload || typeof payload !== 'object') return;
  const sid = payload.session_id ? String(payload.session_id) : '';
  const rawPeer = payload.peer || payload.peer_key || '';
  const normPeer = canonicalPeerKeyClient(rawPeer) || String(rawPeer);
  if (!sid || !normPeer) return;

  const untilVal =
    payload.humanHandledUntil !== undefined
      ? payload.humanHandledUntil
      : payload.human_handled_until !== undefined
        ? payload.human_handled_until
        : payload.active
          ? new Date(Date.now() + 30 * 60000).toISOString()
          : null;

  const patchConv = (c) => ({
    ...c,
    humanHandledUntil: untilVal,
    human_handled_until: untilVal,
  });

  if (Array.isArray(state.inboxConversations)) {
    state.inboxConversations = state.inboxConversations.map((c) =>
      c.session_id === sid && (canonicalPeerKeyClient(c.peer) || c.peer) === normPeer ? patchConv(c) : c
    );
  }
  if (
    state.inboxActiveConv &&
    state.inboxActiveConv.session_id === sid &&
    (canonicalPeerKeyClient(state.inboxActiveConv.peer) || state.inboxActiveConv.peer) === normPeer
  ) {
    state.inboxActiveConv = patchConv(state.inboxActiveConv);
    renderInboxPeerHeader(state.inboxActiveConv);
  }

  if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'inbox') {
    renderInboxConversations();
  } else {
    state.dirty.inbox = true;
  }
}
