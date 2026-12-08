import { state } from './state.js';
import {
  animatePanelEntrance,
  appendGroupJidToTextarea,
  applyMediaModeUi,
  attachMediaToPayload,
  bindMediaUploadControl,
  byId,
  closeModal,
  createRequestTracker,
  getMsgStatusBadgeClass,
  initPaginationBar,
  openConfirmModal,
  openModal,
  parseMediaUrlsInput,
  refreshIcons,
  renderMediaPreviewBox,
  resetMediaUploadSlot,
  setTabActive,
  showToast,
  syncPaginationBar,
  toDatetimeLocalValue,
} from './ui.js';
import { apiFetch, downloadAuthorizedFile } from './api.js';
import { switchView } from './router.js';
import { getTokenDefaultVarsMap, renderTokenChipBars, requestBackendVariations } from './automation.js';

const {
  canonicalPeerKeyClient,
  debounce,
  escapeHtml,
  formatStatusLabel,
  formatTime,
  parseFlexibleBulkCsv,
  renderLocalClientPreview,
} = window.GwUtils;
const GwPicker = window.GwTargetPicker;

const campaignsTracker = createRequestTracker();
const schedulesTracker = createRequestTracker();
const campaignRunsTracker = createRequestTracker();

const SINGLE_PICKER_LIMIT = 50;

export function applySinglePickedTarget(item) {
  if (!item || !item.target) return;
  const sp = state.singleTargetPicker;
  sp.pickedTarget = {
    kind: item.kind === 'group' ? 'group' : 'contact',
    target: item.target,
    name: item.name || '',
    meta: item.meta || '',
  };

  const inputEl = byId('singleTargetInput');
  if (inputEl) {
    inputEl.value = item.target;
  }

  const badgeEl = byId('singleSelectedTargetBadge');
  const textEl = byId('singleSelectedTargetText');
  if (badgeEl && textEl) {
    const prefix = sp.pickedTarget.kind === 'group' ? 'Grup WA' : 'Kontak';
    const label = sp.pickedTarget.name
      ? `${prefix}: ${sp.pickedTarget.name} (${sp.pickedTarget.target})`
      : `${prefix}: ${sp.pickedTarget.target}`;
    textEl.textContent = label;
    badgeEl.classList.remove('hidden');
  }
  hideSingleTargetSuggestions();
  renderSingleLivePreview();
}

function clearSinglePickedTarget({ clearInput = false } = {}) {
  state.singleTargetPicker.pickedTarget = null;
  byId('singleSelectedTargetBadge')?.classList.add('hidden');
  if (clearInput) {
    const inputEl = byId('singleTargetInput');
    if (inputEl) {
      inputEl.value = '';
      inputEl.focus();
    }
  }
  renderSingleLivePreview();
}

function hideSingleTargetSuggestions() {
  state.singleTargetPicker.suggestionsVisible = false;
  state.singleTargetPicker.suggestionHighlightIdx = -1;
  byId('singleTargetSuggestions')?.classList.add('hidden');
  byId('singleTargetInput')?.setAttribute('aria-expanded', 'false');
}

function filterSingleTargetItems(sp, queryText) {
  const tokens = String(queryText || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const matches = (text) => {
    if (tokens.length === 0) return true;
    const lower = String(text || '').toLowerCase();
    return tokens.every((t) => lower.includes(t));
  };

  const groups = (sp.groups || []).filter((g) => matches(`${g.name || ''} ${g.id}`));
  const contacts = (sp.contacts || []).filter((c) => {
    const tagsStr = (c.tags || []).map((t) => t.name).join(' ');
    return matches(`${c.name || ''} ${c.phone_number || ''} ${c.notes || ''} ${tagsStr}`);
  });
  return { groups, contacts };
}

function renderSingleTargetSuggestions() {
  const box = byId('singleTargetSuggestions');
  const inputEl = byId('singleTargetInput');
  if (!box || !inputEl) return;

  const sp = state.singleTargetPicker;
  const sid = byId('singleSessionSelect')?.value || '';
  if (!sid) {
    hideSingleTargetSuggestions();
    return;
  }

  const query = inputEl.value.trim();
  const { groups, contacts } = filterSingleTargetItems(sp, query);
  const combined = [
    ...groups.slice(0, 4).map((g) => ({
      kind: 'group',
      target: g.id,
      name: g.name || g.id,
      meta: `Grup WA (${g.participantCount ?? 0} anggota)`,
    })),
    ...contacts.slice(0, 6).map((c) => ({
      kind: 'contact',
      target: c.phone_number,
      name: c.name || c.phone_number,
      meta: (c.tags || []).map((t) => t.name).join(', '),
    })),
  ].slice(0, 8);

  sp.suggestionItems = combined;
  if (sp.suggestionHighlightIdx >= combined.length) {
    sp.suggestionHighlightIdx = combined.length - 1;
  }

  if (combined.length === 0) {
    if (sp.loading) {
      const wasHidden = box.classList.contains('hidden');
      box.innerHTML = '<p class="text-xs app-text-muted px-2.5 py-2">Mencari kontak &amp; grup...</p>';
      box.classList.remove('hidden');
      if (wasHidden) animatePanelEntrance(box, 'app-popover-enter');
      sp.suggestionsVisible = true;
      inputEl.setAttribute('aria-expanded', 'true');
      return;
    }
    hideSingleTargetSuggestions();
    return;
  }

  const wasHidden = box.classList.contains('hidden');
  box.innerHTML = combined
    .map((item, idx) => {
      const activeCls =
        idx === sp.suggestionHighlightIdx
          ? 'bg-[var(--brand-surface)] border-[var(--brand-primary)]'
          : 'border-transparent hover:bg-[var(--bg-subtle)]';
      const badgeHtml =
        item.kind === 'group'
          ? `<span class="app-badge app-badge-emerald text-[11px] shrink-0">${escapeHtml(item.meta)}</span>`
          : item.meta
            ? `<span class="app-badge app-badge-neutral text-[11px] shrink-0 truncate max-w-[140px]">${escapeHtml(item.meta)}</span>`
            : '<span class="app-badge app-badge-neutral text-[11px] shrink-0">Kontak</span>';
      return `
        <button
          type="button"
          role="option"
          aria-selected="${idx === sp.suggestionHighlightIdx ? 'true' : 'false'}"
          data-single-suggest-idx="${idx}"
          class="w-full min-h-[44px] text-left rounded-xl border px-2.5 py-2 text-xs flex items-center justify-between gap-2 transition-colors ${activeCls}"
        >
          <div class="min-w-0">
            <p class="font-semibold app-text-primary truncate">${escapeHtml(item.name || item.target)}</p>
            <p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(item.target)}</p>
          </div>
          ${badgeHtml}
        </button>
      `;
    })
    .join('');

  box.classList.remove('hidden');
  if (wasHidden) animatePanelEntrance(box, 'app-popover-enter');
  sp.suggestionsVisible = true;
  inputEl.setAttribute('aria-expanded', 'true');
}

function renderSingleTargetModalList() {
  const listEl = byId('singleTargetModalList');
  const noticeEl = byId('singleTargetModalGroupsNotice');
  if (!listEl) return;

  const sp = state.singleTargetPicker;
  if (noticeEl) {
    if (sp.groupsNote && sp.type !== 'contacts') {
      noticeEl.textContent = sp.groupsNote;
      noticeEl.classList.remove('hidden');
    } else {
      noticeEl.textContent = '';
      noticeEl.classList.add('hidden');
    }
  }

  if (!sp.sessionId) {
    listEl.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center">Pilih akun pengirim yang terhubung terlebih dahulu.</p>';
    return;
  }

  if (sp.loading && sp.contacts.length === 0 && sp.groups.length === 0) {
    listEl.innerHTML = '<p class="text-xs app-text-muted py-6 text-center">Memuat daftar kontak &amp; grup...</p>';
    return;
  }

  const query = byId('singleTargetModalSearch')?.value || sp.search || '';
  const { groups, contacts } = filterSingleTargetItems(sp, query);
  const visibleGroups = sp.type === 'contacts' ? [] : groups;
  const visibleContacts = sp.type === 'groups' ? [] : contacts;

  if (visibleGroups.length === 0 && visibleContacts.length === 0) {
    const emptyMsg = query || sp.tagId
      ? 'Tidak ada kontak atau grup yang cocok dengan filter.'
      : 'Belum ada kontak atau grup tersimpan untuk akun ini. Sinkronkan atau tambah di menu Kontak & Segmen.';
    listEl.innerHTML = `<p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">${escapeHtml(emptyMsg)}</p>`;
    return;
  }

  const blocks = [];
  if (visibleGroups.length > 0) {
    blocks.push(
      `<p class="text-xs font-bold text-[var(--brand-surface-text)] px-1 pt-0.5">Grup WhatsApp (${visibleGroups.length})</p>`
    );
    visibleGroups.forEach((g) => {
      const members = g.participantCount ?? g.participantsCount ?? 0;
      blocks.push(`
        <button
          type="button"
          data-single-pick-kind="group"
          data-single-pick-target="${escapeHtml(g.id)}"
          data-single-pick-name="${escapeHtml(g.name || g.id)}"
          class="w-full min-h-[44px] text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-control)] hover:bg-[var(--bg-subtle)] p-2.5 text-xs flex items-center justify-between gap-2 transition-colors"
        >
          <div class="min-w-0 flex-1 space-y-0.5">
            <p class="font-semibold app-text-primary truncate">${escapeHtml(g.name || g.id)}</p>
            <p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(g.id)}</p>
          </div>
          <span class="app-badge app-badge-emerald text-xs shrink-0">Grup (${members})</span>
        </button>
      `);
    });
  }

  if (visibleContacts.length > 0) {
    const countLabel =
      sp.totalContacts > visibleContacts.length
        ? `${visibleContacts.length} / ${sp.totalContacts}`
        : `${visibleContacts.length}`;
    blocks.push(`<p class="text-xs font-bold app-text-secondary px-1 pt-1">Kontak Akun (${escapeHtml(countLabel)})</p>`);
    visibleContacts.forEach((c) => {
      const tagsStr = (c.tags || []).map((t) => escapeHtml(t.name)).join(', ');
      blocks.push(`
        <button
          type="button"
          data-single-pick-kind="contact"
          data-single-pick-target="${escapeHtml(c.phone_number)}"
          data-single-pick-name="${escapeHtml(c.name || c.phone_number)}"
          class="w-full min-h-[44px] text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-control)] hover:bg-[var(--bg-subtle)] p-2.5 text-xs flex items-center justify-between gap-2 transition-colors"
        >
          <div class="min-w-0 flex-1 space-y-0.5">
            <p class="font-semibold app-text-primary truncate">${escapeHtml(c.name || c.phone_number)}</p>
            <p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(c.phone_number)}${tagsStr ? ` | Tag: ${tagsStr}` : ''}</p>
          </div>
          <span class="app-badge app-badge-neutral text-xs shrink-0">Pilih</span>
        </button>
      `);
    });

    const remaining = Math.max(0, sp.totalContacts - sp.contacts.length);
    if (remaining > 0 && sp.page < sp.totalPages) {
      blocks.push(
        `<button type="button" id="btnSingleModalLoadMore" ${sp.loadingMore ? 'disabled' : ''} class="app-btn app-btn-sm app-btn-secondary w-full mt-1">${
          sp.loadingMore
            ? 'Memuat kontak berikutnya...'
            : `Muat ${Math.min(remaining, SINGLE_PICKER_LIMIT)} kontak lagi (${remaining} tersisa)`
        }</button>`
      );
    }
  }

  listEl.innerHTML = blocks.join('');
}

async function loadSingleTargetPool({ page = 1, append = false, searchQuery = null, tagId = null } = {}) {
  const sp = state.singleTargetPicker;
  const sid = byId('singleSessionSelect')?.value || '';
  if (!sid) {
    sp.sessionId = '';
    sp.contacts = [];
    sp.groups = [];
    sp.tags = [];
    sp.totalContacts = 0;
    sp.totalPages = 1;
    renderSingleTargetModalList();
    return;
  }

  const sessionChanged = sp.sessionId !== sid;
  sp.sessionId = sid;
  if (searchQuery !== null) sp.search = String(searchQuery);
  if (tagId !== null) sp.tagId = String(tagId);

  const seq = ++sp.reqSeq;
  if (append) sp.loadingMore = true;
  else sp.loading = true;

  if (!byId('singleTargetModal')?.classList.contains('hidden')) {
    renderSingleTargetModalList();
  }

  try {
    const contactParams = new URLSearchParams({
      optedOut: 'false',
      page: String(page),
      limit: String(SINGLE_PICKER_LIMIT),
    });
    if (sp.search.trim()) contactParams.set('q', sp.search.trim());
    if (sp.tagId) contactParams.set('tagId', sp.tagId);

    const needMeta = !append && (sessionChanged || page === 1);
    const [contactsRes, tagsRes, groupsRes] = await Promise.all([
      apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts?${contactParams.toString()}`),
      needMeta ? apiFetch(`/api/sessions/${encodeURIComponent(sid)}/tags`) : Promise.resolve(null),
      needMeta
        ? apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups?limit=100`).catch(() => ({ data: [], failed: true }))
        : Promise.resolve(null),
    ]);

    if (seq !== sp.reqSeq) return;

    const rows = contactsRes.data || [];
    const pg = contactsRes.pagination || { page, limit: SINGLE_PICKER_LIMIT, total: rows.length, totalPages: 1 };
    sp.contacts = append ? [...sp.contacts, ...rows] : rows;
    sp.page = pg.page || page;
    sp.totalContacts = pg.total ?? sp.contacts.length;
    sp.totalPages = pg.totalPages || 1;

    if (tagsRes) {
      sp.tags = tagsRes.data || [];
      const tagSel = byId('singleTargetModalTagFilter');
      if (tagSel) {
        const prevTag = sp.tagId;
        tagSel.innerHTML =
          '<option value="">Semua Tag</option>' +
          sp.tags
            .map((t) => `<option value="${t.id}">${escapeHtml(t.name)} (${t.contact_count || 0})</option>`)
            .join('');
        tagSel.value = sp.tags.some((t) => String(t.id) === String(prevTag)) ? prevTag : '';
      }
    }

    if (groupsRes) {
      if (groupsRes.failed) {
        sp.groups = [];
        sp.groupsNote = 'Gagal mengambil daftar grup WA dari sesi.';
      } else {
        sp.groups = groupsRes.data || [];
        sp.groupsNote =
          sp.groups.length === 0
            ? 'Belum ada grup WA tersinkron untuk sesi ini. Sinkronkan di menu Kontak & Segmen atau Dasbor.'
            : '';
      }
    }
  } catch {
    if (seq === sp.reqSeq && !append) {
      sp.contacts = [];
      sp.totalContacts = 0;
      sp.totalPages = 1;
    }
  } finally {
    if (seq === sp.reqSeq) {
      sp.loading = false;
      sp.loadingMore = false;
      if (!byId('singleTargetModal')?.classList.contains('hidden')) {
        renderSingleTargetModalList();
      }
      if (document.activeElement === byId('singleTargetInput')) {
        renderSingleTargetSuggestions();
      }
    }
  }
}

export async function loadSingleTargetMeta() {
  const sid = byId('singleSessionSelect')?.value || '';
  if (!sid) return;
  await loadSingleTargetPool({ page: 1, append: false, searchQuery: '', tagId: '' });
}

function getTemplateByIdAny(id) {
  const targetId = String(id);
  return (
    state.templateOptions.find((t) => String(t.id) === targetId) ||
    state.templates.find((t) => String(t.id) === targetId) ||
    null
  );
}

export function syncBulkTargetModeUi() {
  const mode = byId('bulkTargetMode')?.value || 'contacts';
  byId('bulkContactsPickerBox')?.classList.toggle('hidden', mode !== 'contacts');
  byId('bulkPickerInfoBox')?.classList.toggle('hidden', mode !== 'contacts');
  byId('bulkCsvUploadBox')?.classList.toggle('hidden', mode !== 'csv');
  byId('bulkCsvTextBox')?.classList.toggle('hidden', mode !== 'csv');
  byId('bulkTagSelectBox')?.classList.toggle('hidden', mode !== 'tag');
  byId('bulkTagSummaryBox')?.classList.toggle('hidden', mode !== 'tag');
}

export function syncCampTargetModeUi() {
  const mode = byId('campTargetModeSelect')?.value || 'contacts';
  byId('campTagBox')?.classList.toggle('hidden', mode !== 'tag');
  byId('campCsvBox')?.classList.toggle('hidden', mode !== 'csv');
  byId('campContactsBox')?.classList.toggle('hidden', mode !== 'contacts');
}

export function getSelectedSampleVariables(scope) {
  return GwPicker.getSelectedSampleVariables(state.targetPickers[scope]);
}

export function renderTargetPickerList(scope) {
  return GwPicker.renderList(
    state.targetPickers[scope],
    scope === 'bulk' ? renderBulkPreview : null
  );
}

export function initTargetPickerPanel(scope, hostEl, onRefreshClick) {
  return GwPicker.initPanel({
    scope,
    picker: state.targetPickers[scope],
    hostEl,
    onRefreshClick,
    onCounterChange: scope === 'bulk' ? renderBulkPreview : null,
  });
}

export async function loadTargetPickerData(scope, sid, { keepSelection = false } = {}) {
  return GwPicker.loadData({
    picker: state.targetPickers[scope],
    sid,
    sessions: state.sessions,
    apiFetch,
    keepSelection,
    onCounterChange: scope === 'bulk' ? renderBulkPreview : null,
  });
}

function loadGroupsDropdownFromList(groups, sessionId, selectEl) {
  if (!selectEl) return;
  if (!sessionId || !Array.isArray(groups) || groups.length === 0) {
    const targetSession = state.sessions.find((s) => s.session_id === sessionId);
    const isConnected = targetSession && (targetSession.runtime_status || targetSession.status) === 'connected';
    selectEl.innerHTML = `<option value="">${
      !sessionId
        ? 'Pilih akun dahulu'
        : isConnected
          ? 'Belum ada grup tersinkron'
          : 'Grup WA (Belum ada data tersinkron)'
    }</option>`;
    return;
  }
  selectEl.innerHTML =
    '<option value="">+ Tambah Grup WA...</option>' +
    groups
      .map(
        (g) =>
          `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name || g.id)} (${g.participantCount ?? g.participantsCount ?? 0})</option>`
      )
      .join('');
}

function getEstimatedSecondsPerMsg() {
  const minMs = Number(state.systemSettings?.queue_min_delay_ms);
  const maxMs = Number(state.systemSettings?.queue_max_delay_ms);
  if (Number.isFinite(minMs) && Number.isFinite(maxMs) && maxMs >= minMs && maxMs > 0) {
    return Math.max(1, (minMs + maxMs) / 2000);
  }
  return 5;
}

function formatWhatsappPreviewHtml(rawText) {
  let html = escapeHtml(String(rawText || ''));
  html = html.replace(/`([^`\n]+)`/g, '<code class="px-1 py-0.5 rounded bg-black/15 font-mono text-xs">$1</code>');
  html = html.replace(/\*([^\*\n]+)\*/g, '<strong>$1</strong>');
  html = html.replace(/_([^_\n]+)_/g, '<em>$1</em>');
  html = html.replace(/~([^~\n]+)~/g, '<del>$1</del>');
  return html;
}

export function renderSingleLivePreview() {
  const bubbleEl = byId('singlePreviewBubbleText');
  const metaEl = byId('singlePreviewMeta');
  const mediaBadgeEl = byId('singlePreviewMediaBadge');
  const timeEl = byId('singlePreviewTime');
  if (!bubbleEl) return;

  const targetVal = byId('singleTargetInput')?.value.trim() || '';
  const picked = state.singleTargetPicker?.pickedTarget;
  const targetLabel = picked?.name ? picked.name : targetVal || 'Penerima';
  if (metaEl) metaEl.textContent = targetLabel;
  if (timeEl) {
    timeEl.textContent = `${new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date())} WIB`;
  }

  const mode = byId('singleMediaMode')?.value || 'text';
  if (mediaBadgeEl) {
    let badgeText = '';
    if (mode === 'url') {
      const urls = parseMediaUrlsInput(byId('singleMediaUrl')?.value);
      badgeText = urls.length > 0 ? `Lampiran URL (${urls.length})` : 'Lampiran URL';
    } else if (mode === 'file') {
      const files = state.uploadedMedia.single || [];
      badgeText = files.length > 0 ? `File: ${files[0].filename}${files.length > 1 ? ` (+${files.length - 1})` : ''}` : 'Lampiran File';
    } else if (mode === 'location') {
      const locName = byId('singleLocName')?.value.trim();
      const lat = byId('singleLocLat')?.value.trim();
      const lng = byId('singleLocLng')?.value.trim();
      badgeText = `Lokasi: ${locName || (lat && lng ? `${lat}, ${lng}` : 'Koordinat GPS')}`;
    } else if (mode === 'poll') {
      const title = byId('singlePollTitle')?.value.trim() || 'Jajak Pendapat';
      const optsCount = String(byId('singlePollOptions')?.value || '')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean).length;
      badgeText = `Poll: ${title} (${optsCount} opsi)`;
    } else if (mode === 'contact') {
      const vName = byId('singleVcardName')?.value.trim() || 'Kontak vCard';
      const vPhone = byId('singleVcardPhone')?.value.trim();
      badgeText = `vCard: ${vName}${vPhone ? ` (${vPhone})` : ''}`;
    } else if (mode === 'event') {
      const evName = byId('singleEventName')?.value.trim() || 'Acara WhatsApp';
      badgeText = `Acara: ${evName}`;
    }
    mediaBadgeEl.textContent = badgeText;
    mediaBadgeEl.classList.toggle('hidden', !badgeText);
  }

  const rawBody = byId('singleMessageBody')?.value || '';
  if (!rawBody.trim()) {
    bubbleEl.textContent = 'Tulis pesan di sebelah kiri untuk melihat simulasi tampilan di WhatsApp penerima.';
    bubbleEl.classList.add('opacity-75');
    return;
  }
  bubbleEl.classList.remove('opacity-75');
  const activeSid = byId('singleSessionSelect')?.value || '';
  const tokenDefaults = getTokenDefaultVarsMap(activeSid);
  const vars = {
    ...tokenDefaults,
    ...parseKeyValueVariables(byId('singleCustomVarsInput')?.value),
  };
  if (picked?.name && vars.nama === undefined) vars.nama = picked.name;
  const rendered = renderLocalClientPreview(rawBody, vars);
  bubbleEl.innerHTML = formatWhatsappPreviewHtml(rendered || rawBody);
}

function parseKeyValueVariables(rawText) {
  const out = {};
  for (const part of String(rawText || '').split(/[,;\n]+/)) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

const BUILTIN_TEMPLATE_VARS = new Set([
  'nama',
  'sapaan_waktu',
  'tanggal_hari_ini',
  'hari',
  'jam',
  'nama_akun',
  'session_id',
]);

function downloadCsvSampleFile(filename, csvContent) {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function analyzeCsvTemplateMatch(rawText, messageBody, sessionId) {
  const { rows, detectedVars, skippedCount = 0 } = parseFlexibleBulkCsv(rawText);
  const seenPeers = new Set();
  let duplicateCount = 0;
  for (const r of rows) {
    const canon = canonicalPeerKeyClient(r.to);
    if (!canon) continue;
    if (seenPeers.has(canon)) duplicateCount += 1;
    else seenPeers.add(canon);
  }
  const csvVarSet = new Set((detectedVars || []).map((v) => String(v).toLowerCase()));
  const tokenDefaults = getTokenDefaultVarsMap(sessionId);
  const missingVars = [];
  const seenMissing = new Set();
  const varRe = /\{\{\s*([^}|]+?)\s*\}\}/g;
  let m;
  while ((m = varRe.exec(String(messageBody || ''))) !== null) {
    const key = String(m[1] || '').trim().toLowerCase();
    if (!key || seenMissing.has(key)) continue;
    if (BUILTIN_TEMPLATE_VARS.has(key)) continue;
    if (csvVarSet.has(key)) continue;
    if (tokenDefaults[key]) continue;
    seenMissing.add(key);
    missingVars.push(key);
  }
  return {
    rows,
    detectedVars,
    skippedCount,
    duplicateCount,
    exceedsLimit: rows.length > 500,
    missingVars,
  };
}

function buildCsvDiagnosticsHtml(diag) {
  const warnings = [];
  if (diag.exceedsLimit) {
    warnings.push(`Jumlah target (${diag.rows.length}) melebihi batas maksimal 500 penerima per batch.`);
  }
  if (diag.skippedCount > 0) {
    warnings.push(`${diag.skippedCount} baris dilewati karena nomor kosong/terlalu pendek.`);
  }
  if (diag.duplicateCount > 0) {
    warnings.push(`${diag.duplicateCount} nomor duplikat terdeteksi pada daftar.`);
  }
  if (diag.missingVars.length > 0) {
    warnings.push(
      `Variabel tanpa kolom CSV/default: ${diag.missingVars.map((v) => `{{${escapeHtml(v)}}}`).join(', ')}`
    );
  }
  if (warnings.length === 0) return '';
  return `<p class="mt-1 text-[var(--amber-text)] font-medium">${warnings.join(' | ')}</p>`;
}

export function renderCampCsvPreview() {
  const box = byId('campCsvPreviewBox');
  if (!box) return;
  const rawCsv = byId('campCsvInput')?.value || '';
  if (!rawCsv.trim()) {
    box.textContent = 'Ketik atau unggah daftar CSV campaign untuk melihat pratinjau target dan validasi variabel.';
    return;
  }
  const diag = analyzeCsvTemplateMatch(
    rawCsv,
    byId('campMessageBody')?.value || '',
    byId('campSessionSelect')?.value || ''
  );
  if (diag.rows.length === 0) {
    box.innerHTML =
      '<p class="text-[var(--danger-text)] font-medium">0 penerima valid terdeteksi pada CSV campaign.</p>' +
      buildCsvDiagnosticsHtml(diag);
    return;
  }
  box.innerHTML =
    `<p class="font-semibold app-text-primary tabular-nums">${diag.rows.length} target valid terdeteksi` +
    (diag.detectedVars.length > 0
      ? ` <span class="font-mono text-[11px] font-normal app-text-muted">(Kolom: ${diag.detectedVars.map((v) => `{{${escapeHtml(v)}}}`).join(', ')})</span>`
      : '') +
    '</p>' +
    buildCsvDiagnosticsHtml(diag);
}

export function renderBulkPreview() {
  const mode = byId('bulkTargetMode')?.value || 'contacts';
  const body = byId('bulkMessageBody')?.value.trim() || '';
  const previewBox = byId('bulkPreviewBox');
  if (!previewBox) return;
  const secPerMsg = getEstimatedSecondsPerMsg();

  if (mode === 'contacts') {
    const picker = state.targetPickers.bulk;
    const cCount = picker.selectedContactIds.size;
    const gCount = picker.selectedGroupJids.size;
    const total = cCount + gCount;
    if (total === 0) {
      previewBox.textContent = 'Pilih minimal 1 kontak atau grup WA di sebelah kiri.';
      return;
    }
    const sample = getSelectedSampleVariables('bulk');
    const previewMsg = renderLocalClientPreview(body, sample?.variables || {});
    const estMinSec = Math.round(total * secPerMsg);
    previewBox.innerHTML =
      `<p class="font-semibold app-text-primary tabular-nums">${total} target dipilih (${cCount} kontak, ${gCount} grup WA, estimasi ~${estMinSec} dtk)</p>` +
      `<p class="mt-1 break-words app-text-secondary">Contoh ke ${escapeHtml(sample?.targetLabel || '-')}: ${escapeHtml(previewMsg || '(pesan kosong)')}</p>`;
    return;
  }

  if (mode === 'tag') {
    const tagSel = byId('bulkTagSelect');
    const tag = state.bulkTags.find((t) => String(t.id) === tagSel?.value);
    const count = tag ? Number(tag.contact_count || 0) : 0;
    const estMinSec = Math.round(count * secPerMsg);
    const sampleMsg = renderLocalClientPreview(body, {
      nama: 'Nama Penerima',
      poli: 'Poli Umum',
      keterangan: 'Poli',
    });
    previewBox.innerHTML = `<p class="font-semibold app-text-primary tabular-nums">Target Tag: ${tag ? escapeHtml(tag.name) : '-'} (${count} kontak tersimpan${count > 0 ? `, estimasi ~${estMinSec} dtk` : ''})</p><p class="mt-1 break-words app-text-secondary">Pratinjau: ${escapeHtml(sampleMsg || '(pesan kosong)')}</p>`;
    return;
  }

  const diag = analyzeCsvTemplateMatch(
    byId('bulkRecipientsInput')?.value || '',
    body,
    byId('bulkSessionSelect')?.value || ''
  );
  const { rows, detectedVars } = diag;
  if (rows.length === 0) {
    previewBox.innerHTML =
      '<p class="app-text-secondary">0 penerima valid terdeteksi.</p>' + buildCsvDiagnosticsHtml(diag);
    return;
  }
  const sample = rows[0];
  const previewMsg = renderLocalClientPreview(body, sample.variables);
  const estMinSec = Math.round(rows.length * secPerMsg);
  previewBox.innerHTML =
    `<p class="font-semibold app-text-primary tabular-nums">${rows.length} penerima valid (estimasi ~${estMinSec} dtk)</p>` +
    (detectedVars.length > 0
      ? `<p class="font-mono text-[11px] app-text-muted mt-0.5">Kolom CSV: ${detectedVars.map((v) => `{{${escapeHtml(v)}}}`).join(', ')}</p>`
      : '') +
    buildCsvDiagnosticsHtml(diag) +
    `<p class="mt-1 break-words app-text-secondary">Contoh ke ${escapeHtml(sample.to)}: ${escapeHtml(previewMsg || '(pesan kosong)')}</p>`;
}

export async function loadBulkTagsForSession(opts = {}) {
  const sid = byId('bulkSessionSelect')?.value || '';
  await loadTargetPickerData('bulk', sid, opts);
  const picker = state.targetPickers.bulk;
  state.bulkTags = picker.tags || [];
  const bulkTagEl = byId('bulkTagSelect');
  if (bulkTagEl) {
    bulkTagEl.innerHTML =
      state.bulkTags.length === 0
        ? '<option value="">Belum ada tag pada akun ini</option>'
        : state.bulkTags
            .map((t) => `<option value="${t.id}">${escapeHtml(t.name)} (${t.contact_count || 0} kontak)</option>`)
            .join('');
  }
  loadGroupsDropdownFromList(picker.groups, sid, byId('bulkGroupSelect'));
  renderBulkPreview();
}

export async function loadCampaignSessionTargets(opts = {}) {
  const sid = byId('campSessionSelect')?.value || '';
  await loadTargetPickerData('camp', sid, opts);
  const picker = state.targetPickers.camp;
  state.campTags = picker.tags || [];
  state.campContacts = picker.contacts || [];
  const campTagEl = byId('campTagSelect');
  if (campTagEl) {
    campTagEl.innerHTML =
      state.campTags.length === 0
        ? '<option value="">Belum ada tag (buat di menu Kontak)</option>'
        : state.campTags
            .map((t) => `<option value="${t.id}">${escapeHtml(t.name)} (${t.contact_count || 0} kontak)</option>`)
            .join('');
  }
  loadGroupsDropdownFromList(picker.groups, sid, byId('campGroupSelect'));
}

export function renderCampaigns() {
  syncPaginationBar(
    byId('campaignsPaginationBar'),
    state.campaignsPagination,
    state.campaigns.length,
    'campaign'
  );

  const container = byId('campaignsListContainer');
  if (!container) return;
  if (state.campaigns.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-5 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada campaign terjadwal sesuai filter.</p>';
    return;
  }

  const freqMap = { once: 'Sekali', daily: 'Harian', weekly: 'Mingguan', monthly: 'Bulanan' };
  const rowsHtml = state.campaigns
    .map((c) => {
      const badgeCls =
        c.status === 'completed'
          ? 'app-badge app-badge-emerald'
          : c.status === 'pending' || c.status === 'running'
            ? 'app-badge app-badge-amber'
            : 'app-badge app-badge-danger';
      const targetDesc =
        c.target_mode === 'tag'
          ? `Tag: ${c.tag_name || `#${c.tag_id}`}`
          : c.target_mode === 'contacts'
            ? `${c.total_targets} kontak/grup`
            : `${c.total_targets} penerima CSV`;
      const msgSnippet =
        String(c.message_body || '').length > 96
          ? `${String(c.message_body).slice(0, 93)}...`
          : String(c.message_body || '-');

      return `
        <tr>
          <td class="min-w-[180px]">
            <div class="font-bold app-text-primary break-words">${escapeHtml(c.title)}</div>
            <div class="mt-0.5 flex flex-wrap items-center gap-1.5">
              <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(c.session_id)}</span>
              <span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(freqMap[c.recurrence] || c.recurrence)}</span>
              ${c.has_media ? `<span class="app-badge app-badge-neutral text-[11px]">${c.media_items?.length > 1 ? `Media (${c.media_items.length})` : 'Media'}</span>` : ''}
            </div>
          </td>
          <td class="whitespace-nowrap">
            <div class="font-medium app-text-primary">${escapeHtml(targetDesc)}</div>
            <div class="font-mono text-[11px] app-text-muted tabular-nums">Antrean: ${c.dispatched_count || 0}</div>
          </td>
          <td class="min-w-[200px] max-w-sm">
            <p class="app-text-secondary break-words">${escapeHtml(msgSnippet)}</p>
            ${c.error_message ? `<p class="text-[11px] text-[var(--danger-text)] mt-0.5 break-words">${escapeHtml(c.error_message)}</p>` : ''}
          </td>
          <td class="font-mono whitespace-nowrap tabular-nums">
            <div><span class="${badgeCls}">${escapeHtml(formatStatusLabel(c.status))}</span></div>
            <div class="text-[11px] app-text-muted mt-1">${escapeHtml(c.next_run_at ? formatTime(c.next_run_at) : '-')}</div>
          </td>
          <td class="whitespace-nowrap">
            <div class="flex flex-wrap items-center gap-1.5">
              <button type="button" data-camp-runs="${c.id}" class="app-btn app-btn-xs app-btn-secondary">Detail</button>
              <button type="button" data-camp-clone="${c.id}" class="app-btn app-btn-xs app-btn-secondary">Duplikat</button>
              ${
                c.status !== 'running'
                  ? `<button type="button" data-camp-edit="${c.id}" class="app-btn app-btn-xs app-btn-secondary">Ubah</button>`
                  : ''
              }
              ${
                c.status === 'pending'
                  ? `<button type="button" data-camp-action="pause" data-id="${c.id}" class="app-btn app-btn-xs app-btn-amber">Jeda</button>`
                  : c.status === 'paused'
                    ? `<button type="button" data-camp-action="resume" data-id="${c.id}" class="app-btn app-btn-xs app-btn-primary">Lanjutkan</button>`
                    : ''
              }
              ${
                c.status === 'pending' || c.status === 'paused'
                  ? `<button type="button" data-camp-action="cancel" data-id="${c.id}" class="app-btn app-btn-xs app-btn-secondary">Batal</button>`
                  : ''
              }
              <button type="button" data-camp-del="${c.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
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
            <th>Campaign &amp; Akun</th>
            <th>Target</th>
            <th>Pesan</th>
            <th>Status &amp; Jadwal</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  refreshIcons(container);
}

export function renderSchedules() {
  const container = byId('schedulesListContainer');
  syncPaginationBar(
    byId('schedulesPaginationBar'),
    state.schedulesPagination,
    state.schedules.length,
    'jadwal API'
  );
  if (!container) return;

  if (state.schedules.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-4 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada pesan terjadwal tunggal via API.</p>';
    return;
  }

  const rowsHtml = state.schedules
    .map((item) => {
      const badgeCls =
        item.status === 'dispatched'
          ? 'app-badge app-badge-emerald'
          : item.status === 'failed' || item.status === 'cancelled'
            ? 'app-badge app-badge-danger'
            : 'app-badge app-badge-amber';
      const snippet = String(item.content || '').slice(0, 120) + (String(item.content || '').length > 120 ? '...' : '');
      return `
        <tr>
          <td class="font-mono whitespace-nowrap">
            <div class="font-bold app-text-primary">#${item.id}</div>
            <div class="text-[11px] app-text-muted">${escapeHtml(item.session_id)}</div>
          </td>
          <td class="font-mono break-all min-w-[140px]">${escapeHtml(item.target_number || '-')}</td>
          <td class="min-w-[200px] max-w-sm">
            <p class="app-text-secondary break-words">${escapeHtml(snippet || '[Media]')}</p>
            ${item.error_message ? `<p class="text-[11px] text-[var(--danger-text)] mt-0.5 break-words">${escapeHtml(item.error_message)}</p>` : ''}
          </td>
          <td class="font-mono whitespace-nowrap tabular-nums">
            <div><span class="${badgeCls}">${escapeHtml(formatStatusLabel(item.status))}</span></div>
            <div class="text-[11px] app-text-muted mt-1">${escapeHtml(formatTime(item.scheduled_at))}</div>
          </td>
          <td class="whitespace-nowrap">
            <div class="flex flex-wrap items-center gap-1.5">
              ${
                item.status !== 'dispatched'
                  ? `<button type="button" data-sched-edit="${item.id}" class="app-btn app-btn-xs app-btn-secondary">Ubah</button>`
                  : ''
              }
              ${
                item.status === 'pending'
                  ? `<button type="button" data-sched-cancel="${item.id}" class="app-btn app-btn-xs app-btn-amber">Batalkan</button>`
                  : ''
              }
              <button type="button" data-sched-del="${item.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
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
            <th>ID &amp; Akun</th>
            <th>Tujuan</th>
            <th>Isi Pesan</th>
            <th>Status &amp; Jadwal</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  refreshIcons(container);
}

export async function loadSchedules(page = 1) {
  const token = schedulesTracker.next();
  const container = byId('schedulesListContainer');
  if (container && state.schedules.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat jadwal pesan API...</p>';
  }

  const limit = Number(state.schedulesPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const statusVal = byId('schedStatusFilter')?.value || '';
  const sessionVal = byId('schedSessionFilter')?.value || '';
  if (statusVal) params.set('status', statusVal);
  if (sessionVal) params.set('session_id', sessionVal);

  try {
    const res = await apiFetch(`/api/schedules?${params.toString()}`, {
      signal: schedulesTracker.signal(),
    });
    if (!schedulesTracker.isLatest(token)) return;
    state.schedules = res.data || [];
    state.schedulesPagination = res.pagination || {
      page,
      limit,
      total: state.schedules.length,
      totalPages: 1,
    };
    renderSchedules();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !schedulesTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)]">Gagal memuat jadwal: ${escapeHtml(err.message)}</p>`;
    }
  }
}

export async function loadCampaigns(page = 1) {
  const token = campaignsTracker.next();
  const container = byId('campaignsListContainer');
  if (container && state.campaigns.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat daftar campaign...</p>';
  }

  const limit = Number(state.campaignsPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('campSearchInput')?.value.trim() || '';
  const statusVal = byId('campStatusFilter')?.value || '';
  if (qVal) params.set('q', qVal);
  if (statusVal) params.set('status', statusVal);

  try {
    const res = await apiFetch(`/api/campaigns?${params.toString()}`, {
      signal: campaignsTracker.signal(),
    });
    if (!campaignsTracker.isLatest(token)) return;
    state.campaigns = res.data || [];
    state.campaignsPagination = res.pagination || {
      page,
      limit,
      total: state.campaigns.length,
      totalPages: 1,
    };
    renderCampaigns();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !campaignsTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)]">Gagal memuat campaign: ${escapeHtml(err.message)}</p>`;
    }
  }
}

function resetScheduleForm() {
  if (byId('schedFormId')) byId('schedFormId').value = '';
  if (byId('scheduleForm')) delete byId('scheduleForm').dataset.preservedMediaUrl;
  if (byId('schedFormTitle')) byId('schedFormTitle').textContent = 'Buat Jadwal Pesan Tunggal';
  byId('btnCancelEditSchedule')?.classList.add('hidden');
  const keepNote = byId('schedMediaKeepNote');
  if (keepNote) {
    keepNote.textContent = '';
    keepNote.classList.add('hidden');
  }
  byId('schedClearMediaWrap')?.classList.add('hidden');
  if (byId('schedClearMediaCheck')) byId('schedClearMediaCheck').checked = false;
  if (byId('btnSchedSubmit')) byId('btnSchedSubmit').textContent = 'Jadwalkan Pesan';
  const sessEl = byId('schedSessionSelect');
  if (sessEl) {
    sessEl.disabled = false;
    window.LiveSelect?.syncSelect(sessEl);
  }
  if (byId('schedTemplateSelect')) {
    byId('schedTemplateSelect').value = '';
    window.LiveSelect?.syncSelect(byId('schedTemplateSelect'));
  }
  if (byId('schedTargetInput')) byId('schedTargetInput').value = '';
  if (byId('schedDateInput')) byId('schedDateInput').value = '';
  if (byId('schedMessageBody')) byId('schedMessageBody').value = '';
  resetMediaUploadSlot(
    'sched',
    byId('schedMediaMode'),
    byId('schedMediaUrl'),
    byId('schedMediaFile'),
    byId('schedMediaUrlWrap'),
    byId('schedMediaFileWrap'),
    byId('schedMediaPreview')
  );
}

function startEditSchedule(schedId) {
  const item = state.schedules.find((s) => String(s.id) === String(schedId));
  if (!item) return;
  byId('schedFormId').value = String(item.id);
  byId('schedFormTitle').textContent = `Ubah Jadwal #${item.id}`;
  byId('btnCancelEditSchedule')?.classList.remove('hidden');
  byId('btnSchedSubmit').textContent = 'Simpan Perubahan Jadwal';
  const sessEl = byId('schedSessionSelect');
  if (sessEl) {
    sessEl.value = item.session_id || '';
    sessEl.disabled = true;
    window.LiveSelect?.syncSelect(sessEl);
  }
  byId('schedTargetInput').value = item.target_number || '';
  byId('schedDateInput').value = toDatetimeLocalValue(item.scheduled_at);
  byId('schedMessageBody').value = item.content || '';
  const modeEl = byId('schedMediaMode');
  const urlEl = byId('schedMediaUrl');
  const schedFormEl = byId('scheduleForm');
  const keepNote = byId('schedMediaKeepNote');
  state.uploadedMedia.sched = [];
  if (schedFormEl) {
    schedFormEl.dataset.preservedMediaUrl = item.media_url ? String(item.media_url) : '';
  }
  if (modeEl && item.media_url && !String(item.media_url).startsWith('local://')) {
    modeEl.value = 'url';
    if (urlEl) urlEl.value = item.media_url;
  } else if (modeEl) {
    modeEl.value = 'none';
    if (urlEl) urlEl.value = '';
  }
  if (modeEl) window.LiveSelect?.syncSelect(modeEl);
  applyMediaModeUi(modeEl, byId('schedMediaUrlWrap'), byId('schedMediaFileWrap'));
  const previewEl = byId('schedMediaPreview');
  renderMediaPreviewBox(previewEl, []);
  if (byId('schedClearMediaCheck')) byId('schedClearMediaCheck').checked = false;
  if (item.media_url && String(item.media_url).startsWith('local://')) {
    if (keepNote) {
      keepNote.textContent = `Lampiran file tersimpan (${item.filename || 'attachment'}) akan dipertahankan kecuali diganti file/URL baru.`;
      keepNote.classList.remove('hidden');
    }
    byId('schedClearMediaWrap')?.classList.remove('hidden');
  } else {
    if (keepNote) {
      keepNote.textContent = '';
      keepNote.classList.add('hidden');
    }
    byId('schedClearMediaWrap')?.classList.add('hidden');
  }
  byId('scheduleForm')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function resetCampaignForm() {
  byId('campFormId').value = '';
  byId('campEditBanner').classList.add('hidden');
  const keepNote = byId('campMediaKeepNote');
  keepNote.textContent = '';
  keepNote.classList.add('hidden');
  byId('campClearMediaWrap')?.classList.add('hidden');
  if (byId('campClearMediaCheck')) byId('campClearMediaCheck').checked = false;
  byId('btnCreateCampaignSubmit').textContent = 'Jadwalkan Campaign Massal';
  const sessEl = byId('campSessionSelect');
  if (sessEl) {
    sessEl.disabled = false;
    window.LiveSelect?.syncSelect(sessEl);
  }
  if (byId('campDateInput')) byId('campDateInput').value = '';
  if (byId('campRecurrenceSelect')) byId('campRecurrenceSelect').value = 'once';
  if (byId('campCronInput')) byId('campCronInput').value = '';
  byId('campCronWrap')?.classList.add('hidden');
  if (byId('campTemplateSelect')) byId('campTemplateSelect').value = '';
  byId('campTitleInput').value = '';
  byId('campMessageBody').value = '';
  byId('campCsvInput').value = '';
  if (byId('campCsvFile')) byId('campCsvFile').value = '';
  renderCampCsvPreview();
  byId('campVariationsPreview')?.classList.add('hidden');
  const modeEl = byId('campMediaMode');
  modeEl.value = 'none';
  byId('campMediaUrl').value = '';
  byId('campMediaFile').value = '';
  state.uploadedMedia.camp = [];
  renderMediaPreviewBox(byId('campMediaPreview'), []);
  state.targetPickers.camp.selectedContactIds.clear();
  state.targetPickers.camp.selectedContactsMap.clear();
  state.targetPickers.camp.selectedGroupJids.clear();
  state.targetPickers.camp.selectedGroupsMap.clear();
  renderTargetPickerList('camp');
  syncCampTargetModeUi();
  applyMediaModeUi(modeEl, byId('campMediaUrlWrap'), byId('campMediaFileWrap'));
}

async function startEditCampaign(campaignId) {
  const camp = state.campaigns.find((c) => String(c.id) === String(campaignId));
  if (!camp) return;
  byId('campFormId').value = String(camp.id);
  byId('campEditBanner').classList.remove('hidden');
  byId('btnCreateCampaignSubmit').textContent = 'Simpan Perubahan Campaign';
  const sessEl = byId('campSessionSelect');
  if (sessEl) {
    sessEl.value = camp.session_id;
    sessEl.disabled = true;
    window.LiveSelect?.syncSelect(sessEl);
  }
  await loadCampaignSessionTargets();

  byId('campTitleInput').value = camp.title || '';
  byId('campDateInput').value = toDatetimeLocalValue(camp.next_run_at || camp.scheduled_at);
  byId('campRecurrenceSelect').value = camp.recurrence || 'once';
  if (byId('campCronInput')) byId('campCronInput').value = camp.cron_expression || '';
  byId('campCronWrap')?.classList.toggle('hidden', (camp.recurrence || 'once') !== 'cron');
  byId('campTargetModeSelect').value = camp.target_mode || 'csv';
  if (byId('campTemplateSelect')) {
    byId('campTemplateSelect').value = camp.template_id ? String(camp.template_id) : '';
  }
  if (byId('campCsvFile')) byId('campCsvFile').value = '';
  syncCampTargetModeUi();

  const campPicker = state.targetPickers.camp;
  campPicker.selectedContactIds.clear();
  campPicker.selectedContactsMap.clear();
  campPicker.selectedGroupJids.clear();
  campPicker.selectedGroupsMap.clear();

  if (camp.target_mode === 'tag' && camp.tag_id) {
    byId('campTagSelect').value = String(camp.tag_id);
  } else if (camp.target_mode === 'contacts' && Array.isArray(camp.static_targets)) {
    const missingIds = [];
    for (const item of camp.static_targets) {
      if (typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item.trim()))) {
        const cid = Number(item);
        campPicker.selectedContactIds.add(cid);
        const match = campPicker.contacts.find((c) => Number(c.id) === cid);
        if (match) campPicker.selectedContactsMap.set(cid, match);
        else missingIds.push(cid);
      } else {
        const jid = typeof item === 'string' ? item.trim() : String(item?.to || item?.id || '').trim();
        if (jid) {
          campPicker.selectedGroupJids.add(jid);
          const matchG = campPicker.groups.find((g) => g.id === jid);
          if (matchG) campPicker.selectedGroupsMap.set(jid, matchG);
        }
      }
    }
    if (missingIds.length > 0 && camp.session_id) {
      try {
        const extraRes = await apiFetch(`/api/sessions/${encodeURIComponent(camp.session_id)}/contacts?optedOut=false&limit=200`);
        (extraRes.data || []).forEach((c) => {
          const cid = Number(c.id);
          if (campPicker.selectedContactIds.has(cid)) campPicker.selectedContactsMap.set(cid, c);
        });
      } catch {}
    }
    renderTargetPickerList('camp');
  } else if (Array.isArray(camp.static_targets)) {
    const objItems = camp.static_targets.filter((it) => it && typeof it === 'object');
    const csvEl = byId('campCsvInput');
    if (objItems.length > 0) {
      const extraKeys = [];
      for (const it of objItems) {
        for (const k of Object.keys(it)) {
          if (!['to', 'phone_number', 'phone', 'nomor', 'nama', 'name'].includes(k) && !extraKeys.includes(k)) {
            extraKeys.push(k);
          }
        }
      }
      const headers = ['nomor', 'nama', ...extraKeys];
      const escapeCsvCell = (v) => {
        const s = String(v ?? '');
        return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = objItems.map((it) => {
        const vals = [
          it.to || it.phone_number || it.phone || it.nomor || '',
          it.nama || it.name || '',
          ...extraKeys.map((k) => it[k] ?? ''),
        ];
        return vals.map(escapeCsvCell).join(',');
      });
      csvEl.value = `${headers.join(',')}\n${lines.join('\n')}`;
    } else {
      const lines = camp.static_targets.map((item) => String(item));
      csvEl.value = lines.length > 0 ? `nomor\n${lines.join('\n')}` : '';
    }
  }

  byId('campMessageBody').value = camp.message_body || '';
  byId('campQuietHoursCheck').checked = Boolean(camp.quiet_hours_respect);
  const modeEl = byId('campMediaMode');
  const urlEl = byId('campMediaUrl');
  const keepNote = byId('campMediaKeepNote');
  const existingItems = Array.isArray(camp.media_items) ? camp.media_items : [];
  const httpItems = existingItems.filter((it) => it?.url && /^https?:\/\//i.test(it.url));
  const localItems = existingItems.filter((it) => it?.url && String(it.url).startsWith('local://'));
  if (httpItems.length > 0 || (camp.media_url && /^https?:\/\//i.test(camp.media_url))) {
    modeEl.value = 'url';
    urlEl.value = httpItems.length > 0 ? httpItems.map((it) => it.url).join('\n') : camp.media_url;
    keepNote.textContent = '';
    keepNote.classList.add('hidden');
    byId('campClearMediaWrap')?.classList.add('hidden');
  } else if (camp.has_media || localItems.length > 0 || (camp.media_url && camp.media_url.startsWith('local://'))) {
    modeEl.value = 'none';
    urlEl.value = '';
    const countLabel = localItems.length > 1 ? `${localItems.length} lampiran file tersimpan` : `Lampiran file tersimpan (${camp.filename || 'attachment'})`;
    keepNote.textContent = `${countLabel} tetap dipakai kecuali Anda memilih URL/file baru.`;
    keepNote.classList.remove('hidden');
    byId('campClearMediaWrap')?.classList.remove('hidden');
  } else {
    modeEl.value = 'none';
    urlEl.value = '';
    keepNote.textContent = '';
    keepNote.classList.add('hidden');
    byId('campClearMediaWrap')?.classList.add('hidden');
  }
  if (byId('campClearMediaCheck')) byId('campClearMediaCheck').checked = false;
  state.uploadedMedia.camp = [];
  renderMediaPreviewBox(byId('campMediaPreview'), []);
  applyMediaModeUi(modeEl, byId('campMediaUrlWrap'), byId('campMediaFileWrap'));
  byId('campaignForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderCampaignRunsList() {
  const rs = state.campaignRunsState;
  const subEl = byId('campaignRunsSubtitle');
  const sumEl = byId('campaignRunsSummary');
  const listEl = byId('campaignRunsList');
  const c = rs.campaign;

  syncPaginationBar(
    byId('campaignRunsPaginationBar'),
    rs.pagination,
    rs.rows.length,
    'eksekusi'
  );

  if (c) {
    if (subEl) subEl.textContent = `${c.title || 'Campaign'} (${c.session_id || '-'})`;
    if (sumEl) {
      sumEl.innerHTML = `<p class="tabular-nums"><span class="font-semibold">Status:</span> ${escapeHtml(c.status)} | <span class="font-semibold">Total Target:</span> ${c.total_targets ?? 0} | <span class="font-semibold">Terkirim ke Antrean:</span> ${c.dispatched_count ?? 0}</p>`;
    }
  }

  if (!listEl) return;
  if (rs.rows.length === 0) {
    listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Belum ada catatan eksekusi yang sesuai filter.</p>';
    return;
  }

  listEl.innerHTML = rs.rows
    .map((r) => {
      const statusText = r.delivery_status || r.status || '-';
      const badgeCls = getMsgStatusBadgeClass(statusText);
      return `
        <div class="app-subcard p-3 text-xs space-y-1">
          <div class="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
            <span class="font-semibold app-text-primary">${escapeHtml(r.target_number)}${r.contact_name ? ` (${escapeHtml(r.contact_name)})` : ''}</span>
            <div class="flex items-center gap-2">
              <span class="${badgeCls} text-[11px]">${escapeHtml(statusText)}</span>
              <span class="app-text-muted">${escapeHtml(formatTime(r.run_at))}</span>
            </div>
          </div>
          <p class="app-text-secondary break-words">${escapeHtml(r.rendered_message || '-')}</p>
        </div>
      `;
    })
    .join('');
}

async function fetchCampaignRunsPage(page = 1) {
  const rs = state.campaignRunsState;
  const campaignId = rs.campaignId;
  if (!campaignId) return;

  const listEl = byId('campaignRunsList');
  if (listEl) listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Memuat catatan eksekusi...</p>';

  const token = campaignRunsTracker.next();
  const limit = Number(rs.pagination.limit) || 25;
  const statusFilter = byId('campaignRunsStatusFilter')?.value || '';
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  if (statusFilter) params.set('status', statusFilter);

  try {
    const res = await apiFetch(`/api/campaigns/${campaignId}/runs?${params.toString()}`, {
      signal: campaignRunsTracker.signal(),
    });
    if (!campaignRunsTracker.isLatest(token)) return;
    rs.campaign = res.data?.campaign || rs.campaign;
    rs.rows = res.data?.runs || [];
    rs.pagination = res.pagination || {
      page,
      limit,
      total: rs.rows.length,
      totalPages: 1,
    };
    renderCampaignRunsList();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !campaignRunsTracker.isLatest(token)) return;
    if (listEl) listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

async function openCampaignRunsModal(campaignId) {
  state.campaignRunsState = {
    campaignId: Number(campaignId),
    campaign: null,
    rows: [],
    pagination: { page: 1, limit: state.campaignRunsState.pagination?.limit || 25, total: 0, totalPages: 1 },
  };
  const statusEl = byId('campaignRunsStatusFilter');
  if (statusEl) statusEl.value = '';
  const subEl = byId('campaignRunsSubtitle');
  const sumEl = byId('campaignRunsSummary');
  if (subEl) subEl.textContent = `Campaign #${campaignId}`;
  if (sumEl) sumEl.textContent = 'Memuat data eksekusi...';
  openModal('campaignRunsModal');
  await fetchCampaignRunsPage(1);
}

export function bindMessagingEvents() {
  initPaginationBar(byId('campaignsPaginationBar'), {
    idPrefix: 'camp',
    defaultLimit: state.campaignsPagination.limit,
    ariaLabel: 'Navigasi halaman campaign terjadwal',
    onPageChange: (page) => loadCampaigns(page),
    onLimitChange: (limit) => {
      state.campaignsPagination.limit = limit;
      loadCampaigns(1);
    },
  });

  initPaginationBar(byId('schedulesPaginationBar'), {
    idPrefix: 'sched',
    defaultLimit: state.schedulesPagination.limit,
    ariaLabel: 'Navigasi halaman jadwal pesan API',
    onPageChange: (page) => loadSchedules(page),
    onLimitChange: (limit) => {
      state.schedulesPagination.limit = limit;
      loadSchedules(1);
    },
  });

  byId('schedStatusFilter')?.addEventListener('change', () => loadSchedules(1));
  byId('schedSessionFilter')?.addEventListener('change', () => loadSchedules(1));
  byId('btnRefreshSchedules')?.addEventListener('click', () => loadSchedules(state.schedulesPagination.page));
  byId('btnCancelEditSchedule')?.addEventListener('click', resetScheduleForm);

  byId('scheduleForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = byId('schedFormId')?.value.trim() || '';
    const session_id = byId('schedSessionSelect')?.value || '';
    const to = byId('schedTargetInput')?.value.trim() || '';
    const scheduled_at = byId('schedDateInput')?.value || '';
    const message = byId('schedMessageBody')?.value.trim() || '';
    const mediaMode = byId('schedMediaMode')?.value || 'none';
    const mediaUrlText = byId('schedMediaUrl')?.value.trim() || '';
    const btn = byId('btnSchedSubmit');

    const hasPreservedLocal =
      Boolean(editId) && String(byId('scheduleForm')?.dataset.preservedMediaUrl || '').startsWith('local://');
    const clearMediaChecked = Boolean(editId && byId('schedClearMediaCheck')?.checked && mediaMode === 'none');
    if (mediaMode === 'url' && parseMediaUrlsInput(mediaUrlText).length === 0) {
      return showToast('Isi minimal 1 URL media atau pilih Tanpa Lampiran.', 'warn');
    }
    if (mediaMode === 'file' && (!Array.isArray(state.uploadedMedia.sched) || state.uploadedMedia.sched.length === 0)) {
      return showToast('Unggah minimal 1 file media atau ubah mode lampiran.', 'warn');
    }
    if (
      !session_id ||
      !to ||
      !scheduled_at ||
      (!message && mediaMode === 'none' && (!hasPreservedLocal || clearMediaChecked))
    ) {
      return showToast('Lengkapi akun, tujuan, waktu kirim WIB, dan isi pesan atau media jadwal.', 'warn');
    }

    const payload = editId
      ? { to, scheduled_at, message }
      : { session_id, to, scheduled_at, message };
    if (clearMediaChecked) {
      payload.clearMedia = true;
    } else if (mediaMode !== 'none' || !hasPreservedLocal) {
      attachMediaToPayload(payload, mediaMode, mediaUrlText, state.uploadedMedia.sched, message);
    }

    btn.disabled = true;
    try {
      if (editId) {
        await apiFetch(`/api/schedules/${encodeURIComponent(editId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('Perubahan jadwal pesan disimpan', 'success');
      } else {
        await apiFetch('/api/schedules', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('Jadwal pesan tunggal ditambahkan', 'success');
      }
      resetScheduleForm();
      await loadSchedules(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('schedulesListContainer')?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('button[data-sched-edit]');
    if (editBtn) {
      startEditSchedule(editBtn.dataset.schedEdit);
      return;
    }
    const cancelBtn = e.target.closest('button[data-sched-cancel]');
    if (cancelBtn) {
      const schedId = cancelBtn.dataset.schedCancel;
      openConfirmModal(
        'Batalkan Jadwal Pesan',
        'Batalkan jadwal pengiriman pesan ini agar tidak dikirimkan?',
        async () => {
          try {
            await apiFetch(`/api/schedules/${encodeURIComponent(schedId)}/cancel`, {
              method: 'POST',
            });
            showToast('Jadwal pesan dibatalkan', 'success');
            await loadSchedules(state.schedulesPagination.page);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
      return;
    }

    const delBtn = e.target.closest('button[data-sched-del]');
    if (delBtn) {
      const schedId = delBtn.dataset.schedDel;
      openConfirmModal(
        'Hapus Jadwal Pesan',
        'Hapus catatan jadwal pesan ini dari daftar?',
        async () => {
          try {
            await apiFetch(`/api/schedules/${encodeURIComponent(schedId)}`, {
              method: 'DELETE',
            });
            showToast('Jadwal pesan dihapus', 'info');
            await loadSchedules(state.schedulesPagination.page);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  initPaginationBar(byId('campaignRunsPaginationBar'), {
    idPrefix: 'campRuns',
    defaultLimit: state.campaignRunsState.pagination.limit,
    ariaLabel: 'Navigasi halaman eksekusi campaign',
    onPageChange: (page) => fetchCampaignRunsPage(page),
    onLimitChange: (limit) => {
      state.campaignRunsState.pagination.limit = limit;
      fetchCampaignRunsPage(1);
    },
  });

  byId('campaignRunsStatusFilter')?.addEventListener('change', () => fetchCampaignRunsPage(1));
  byId('btnExportCampaignRunsCsv')?.addEventListener('click', () => {
    const cid = state.campaignRunsState?.campaignId;
    if (!cid) return;
    downloadAuthorizedFile(`/api/campaigns/${encodeURIComponent(cid)}/runs/export`, `campaign-${cid}-runs.csv`);
  });

  const sendTabs = document.querySelectorAll('[data-send-tab]');
  sendTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSendTab = btn.dataset.sendTab;
      setTabActive(sendTabs, (b) => b.dataset.sendTab === state.activeSendTab);
      document.querySelectorAll('[data-send-panel]').forEach((p) => {
        const show = p.dataset.sendPanel === state.activeSendTab;
        const wasHidden = p.classList.contains('hidden');
        p.classList.toggle('hidden', !show);
        if (show && wasHidden) animatePanelEntrance(p);
      });
    });
  });

  bindMediaUploadControl(
    byId('singleMediaMode'),
    byId('singleMediaUrlBox'),
    byId('singleMediaFileBox'),
    byId('singleMediaFile'),
    'single',
    5,
    byId('singleMediaPreview')
  );
  bindMediaUploadControl(
    byId('bulkMediaMode'),
    byId('bulkMediaUrlWrap'),
    byId('bulkMediaFileWrap'),
    byId('bulkMediaFile'),
    'bulk',
    12,
    byId('bulkMediaPreview')
  );
  bindMediaUploadControl(
    byId('campMediaMode'),
    byId('campMediaUrlWrap'),
    byId('campMediaFileWrap'),
    byId('campMediaFile'),
    'camp',
    12,
    byId('campMediaPreview')
  );
  bindMediaUploadControl(
    byId('schedMediaMode'),
    byId('schedMediaUrlWrap'),
    byId('schedMediaFileWrap'),
    byId('schedMediaFile'),
    'sched',
    12,
    byId('schedMediaPreview')
  );

  byId('schedTemplateSelect')?.addEventListener('change', (e) => {
    const tpl = getTemplateByIdAny(e.target.value);
    if (tpl && byId('schedMessageBody')) {
      byId('schedMessageBody').value = tpl.body;
    }
  });

  const applyRichContentModeUi = ({ mode, bodyEl, flagsEl, locationEl, pollEl, contactEl, eventEl, afterChange }) => {
    const nonTextMode = ['location', 'poll', 'contact', 'event'].includes(mode);
    if (bodyEl) {
      bodyEl.disabled = nonTextMode;
      bodyEl.classList.toggle('opacity-60', nonTextMode);
    }
    flagsEl?.classList.toggle('hidden', mode !== 'url' && mode !== 'file');
    locationEl?.classList.toggle('hidden', mode !== 'location');
    pollEl?.classList.toggle('hidden', mode !== 'poll');
    contactEl?.classList.toggle('hidden', mode !== 'contact');
    eventEl?.classList.toggle('hidden', mode !== 'event');
    if (typeof afterChange === 'function') afterChange();
  };

  const syncSingleContentModeUi = () => {
    applyRichContentModeUi({
      mode: byId('singleMediaMode')?.value || 'text',
      bodyEl: byId('singleMessageBody'),
      flagsEl: byId('singleMediaFlagsWrap'),
      locationEl: byId('singleLocationBox'),
      pollEl: byId('singlePollBox'),
      contactEl: byId('singleContactBox'),
      eventEl: byId('singleEventBox'),
      afterChange: renderSingleLivePreview,
    });
  };
  byId('singleMediaMode')?.addEventListener('change', syncSingleContentModeUi);
  syncSingleContentModeUi();

  const syncBulkContentModeUi = () => {
    applyRichContentModeUi({
      mode: byId('bulkMediaMode')?.value || 'none',
      bodyEl: byId('bulkMessageBody'),
      flagsEl: byId('bulkMediaFlagsWrap'),
      locationEl: byId('bulkLocationBox'),
      pollEl: byId('bulkPollBox'),
      contactEl: null,
      eventEl: byId('bulkEventBox'),
    });
  };
  byId('bulkMediaMode')?.addEventListener('change', syncBulkContentModeUi);
  syncBulkContentModeUi();

  [
    'singleMediaUrl',
    'singleLocLat',
    'singleLocLng',
    'singleLocName',
    'singlePollTitle',
    'singlePollOptions',
    'singleVcardName',
    'singleVcardPhone',
    'singleEventName',
    'singleEventStart',
    'singleEventLocation',
    'singleCustomVarsInput',
  ].forEach((id) => {
    byId(id)?.addEventListener('input', renderSingleLivePreview);
  });
  byId('singleMediaFile')?.addEventListener('change', () => setTimeout(renderSingleLivePreview, 80));

  const renderSingleDetectedVars = () => {
    const bodyEl = byId('singleMessageBody');
    const chipsBox = byId('singleVarChips');
    if (!bodyEl || !chipsBox) return;
    const matches = Array.from(String(bodyEl.value || '').matchAll(/\{\{\s*([a-zA-Z0-9_-]+)(?:\|[^}]*)?\s*\}\}/g));
    const reserved = new Set(['sapaan_waktu', 'tanggal_hari_ini', 'tanggal', 'hari', 'jam', 'nama_akun', 'session_id', 'waktu']);
    const names = Array.from(new Set(matches.map((m) => m[1]).filter((n) => !reserved.has(n))));
    if (names.length === 0) {
      chipsBox.innerHTML = '';
      chipsBox.classList.add('hidden');
      return;
    }
    chipsBox.classList.remove('hidden');
    chipsBox.innerHTML =
      '<span class="text-[11px] app-text-muted">Variabel terdeteksi:</span>' +
      names
        .map(
          (name) =>
            `<button type="button" data-fill-single-var="${escapeHtml(name)}" class="app-btn app-btn-xs app-btn-secondary font-mono">${escapeHtml(name)}=...</button>`
        )
        .join('');
  };

  let syncingSingleTpl = false;
  const syncSingleCharCounter = () => {
    const labelEl = byId('singleCharCountLabel');
    const bodyEl = byId('singleMessageBody');
    if (labelEl && bodyEl) {
      labelEl.textContent = `${bodyEl.value.length} karakter`;
    }
    if (!syncingSingleTpl) {
      const tplSel = byId('singleTemplateSelect');
      if (tplSel && tplSel.value) {
        tplSel.value = '';
        window.LiveSelect?.syncSelect(tplSel);
      }
    }
    renderSingleDetectedVars();
    renderSingleLivePreview();
  };
  byId('singleMessageBody')?.addEventListener('input', syncSingleCharCounter);

  byId('singleVarChips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-fill-single-var]');
    const varsInput = byId('singleCustomVarsInput');
    if (!btn || !varsInput) return;
    const varName = btn.dataset.fillSingleVar;
    const parsed = parseKeyValueVariables(varsInput.value);
    if (parsed[varName] === undefined) {
      const prefix = varsInput.value.trim();
      varsInput.value = `${prefix ? `${prefix}, ` : ''}${varName}=`;
      byId('singleAdvancedDetails')?.setAttribute('open', 'true');
      varsInput.focus();
    }
  });

  byId('btnPreviewSingleVars')?.addEventListener('click', () => {
    const tpl = getTemplateByIdAny(byId('singleTemplateSelect')?.value);
    requestBackendVariations(byId('singleVariationsPreview'), {
      body: byId('singleMessageBody')?.value || '',
      variants: tpl?.variants || [],
      variables: parseKeyValueVariables(byId('singleCustomVarsInput')?.value),
      session_id: byId('singleSessionSelect')?.value || '',
    });
  });

  byId('singleTemplateSelect')?.addEventListener('change', (e) => {
    const tpl = getTemplateByIdAny(e.target.value);
    if (tpl) {
      syncingSingleTpl = true;
      byId('singleMessageBody').value = tpl.body;
      syncSingleCharCounter();
      syncingSingleTpl = false;
    }
  });

  let syncingBulkTpl = false;
  byId('bulkTemplateSelect')?.addEventListener('change', (e) => {
    const tpl = getTemplateByIdAny(e.target.value);
    if (tpl) {
      syncingBulkTpl = true;
      byId('bulkMessageBody').value = tpl.body;
      renderBulkPreview();
      syncingBulkTpl = false;
    }
  });

  byId('btnCheckSingleWa')?.addEventListener('click', async () => {
    const btn = byId('btnCheckSingleWa');
    const session_id = byId('singleSessionSelect').value;
    const to = byId('singleTargetInput').value.trim();
    const feedback = byId('singleSendFeedback');
    if (!session_id || !to) {
      return showToast('Pilih akun pengirim dan isi nomor tujuan terlebih dahulu', 'warn');
    }
    if (to.endsWith('@g.us')) {
      return showToast('Pengecekan nomor berlaku untuk nomor WhatsApp personal', 'info');
    }
    btn.disabled = true;
    try {
      const res = await apiFetch('/api/messages/check-numbers', {
        method: 'POST',
        body: JSON.stringify({ session_id, numbers: [to] }),
      });
      const item = res.data?.[0];
      if (item?.registered) {
        feedback.textContent = `Nomor ${item.phone_number} terdaftar di WhatsApp.`;
        showToast(`Nomor ${item.phone_number} aktif di WhatsApp`, 'success');
      } else {
        feedback.textContent = `Nomor ${item?.phone_number || to} tidak terdaftar di WhatsApp.`;
        showToast('Nomor tidak terdaftar di WhatsApp', 'warn');
      }
    } catch (err) {
      feedback.textContent = `Cek gagal: ${err.message}`;
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('singleSessionSelect')?.addEventListener('change', () => {
    clearSinglePickedTarget({ clearInput: false });
    hideSingleTargetSuggestions();
    loadSingleTargetMeta();
    renderTokenChipBars();
    renderSingleLivePreview();
  });

  const targetInput = byId('singleTargetInput');
  const debouncedSingleSuggest = debounce((qText) => {
    loadSingleTargetPool({ page: 1, append: false, searchQuery: qText });
  }, 220);

  targetInput?.addEventListener('focus', () => {
    const sid = byId('singleSessionSelect')?.value || '';
    if (!sid) return;
    if (state.singleTargetPicker.sessionId !== sid || (state.singleTargetPicker.contacts.length === 0 && state.singleTargetPicker.groups.length === 0)) {
      loadSingleTargetPool({ page: 1, append: false, searchQuery: targetInput.value.trim() });
    }
    renderSingleTargetSuggestions();
  });

  targetInput?.addEventListener('input', () => {
    const picked = state.singleTargetPicker.pickedTarget;
    if (picked && targetInput.value.trim() !== picked.target) {
      clearSinglePickedTarget({ clearInput: false });
    }
    state.singleTargetPicker.suggestionHighlightIdx = -1;
    renderSingleTargetSuggestions();
    renderSingleLivePreview();
    debouncedSingleSuggest(targetInput.value.trim());
  });

  targetInput?.addEventListener('keydown', (e) => {
    const sp = state.singleTargetPicker;
    if (!sp.suggestionsVisible || sp.suggestionItems.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      sp.suggestionHighlightIdx = Math.min(sp.suggestionItems.length - 1, sp.suggestionHighlightIdx + 1);
      renderSingleTargetSuggestions();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      sp.suggestionHighlightIdx = Math.max(0, sp.suggestionHighlightIdx - 1);
      renderSingleTargetSuggestions();
    } else if (e.key === 'Enter' && sp.suggestionHighlightIdx >= 0) {
      e.preventDefault();
      const item = sp.suggestionItems[sp.suggestionHighlightIdx];
      if (item) applySinglePickedTarget(item);
    } else if (e.key === 'Escape') {
      e.stopPropagation();
      hideSingleTargetSuggestions();
    } else if (e.key === 'Tab') {
      hideSingleTargetSuggestions();
    }
  });

  const pickSingleSuggestionFromEvent = (e) => {
    const optBtn = e.target.closest('button[data-single-suggest-idx]');
    if (!optBtn) return;
    e.preventDefault();
    const item = state.singleTargetPicker.suggestionItems[Number(optBtn.dataset.singleSuggestIdx)];
    if (item) applySinglePickedTarget(item);
  };
  byId('singleTargetSuggestions')?.addEventListener('mousedown', pickSingleSuggestionFromEvent);
  byId('singleTargetSuggestions')?.addEventListener('click', pickSingleSuggestionFromEvent);

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#singleTargetAutocompleteWrap')) {
      hideSingleTargetSuggestions();
    }
  });

  byId('btnClearSinglePickedTarget')?.addEventListener('click', () => {
    clearSinglePickedTarget({ clearInput: true });
  });

  byId('btnPickSingleTarget')?.addEventListener('click', () => {
    const sid = byId('singleSessionSelect')?.value;
    if (!sid) {
      showToast('Pilih akun pengirim yang terhubung dahulu', 'warn');
      return;
    }
    hideSingleTargetSuggestions();
    const subEl = byId('singleTargetModalSubtitle');
    if (subEl) subEl.textContent = `Sesi: ${sid}`;
    const searchEl = byId('singleTargetModalSearch');
    if (searchEl) searchEl.value = '';
    state.singleTargetPicker.search = '';
    state.singleTargetPicker.tagId = '';
    state.singleTargetPicker.type = 'all';
    const typeTabs = document.querySelectorAll('[data-single-target-type]');
    setTabActive(typeTabs, (b) => b.dataset.singleTargetType === 'all');
    openModal('singleTargetModal');
    loadSingleTargetPool({ page: 1, append: false, searchQuery: '', tagId: '' });
  });

  const singleTypeTabs = document.querySelectorAll('[data-single-target-type]');
  singleTypeTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.singleTargetPicker.type = btn.dataset.singleTargetType || 'all';
      setTabActive(singleTypeTabs, (b) => b.dataset.singleTargetType === state.singleTargetPicker.type);
      renderSingleTargetModalList();
    });
  });

  const debouncedModalTargetSearch = debounce(() => {
    const qVal = byId('singleTargetModalSearch')?.value.trim() || '';
    if (state.singleTargetPicker.type === 'groups') {
      state.singleTargetPicker.search = qVal;
      renderSingleTargetModalList();
    } else {
      loadSingleTargetPool({ page: 1, append: false, searchQuery: qVal });
    }
  }, 250);
  byId('singleTargetModalSearch')?.addEventListener('input', debouncedModalTargetSearch);

  byId('singleTargetModalTagFilter')?.addEventListener('change', (e) => {
    loadSingleTargetPool({ page: 1, append: false, tagId: e.target.value || '' });
  });

  byId('btnRefreshSingleTargetModal')?.addEventListener('click', () => {
    loadSingleTargetPool({
      page: 1,
      append: false,
      searchQuery: byId('singleTargetModalSearch')?.value.trim() || '',
      tagId: byId('singleTargetModalTagFilter')?.value || '',
    });
  });

  byId('singleTargetModalList')?.addEventListener('click', (e) => {
    const moreBtn = e.target.closest('#btnSingleModalLoadMore');
    if (moreBtn && !state.singleTargetPicker.loadingMore) {
      loadSingleTargetPool({ page: state.singleTargetPicker.page + 1, append: true });
      return;
    }
    const pickBtn = e.target.closest('button[data-single-pick-target]');
    if (pickBtn) {
      applySinglePickedTarget({
        kind: pickBtn.dataset.singlePickKind,
        target: pickBtn.dataset.singlePickTarget,
        name: pickBtn.dataset.singlePickName,
      });
      closeModal('singleTargetModal');
      const msgEl = byId('singleMessageBody');
      if (msgEl && !msgEl.value.trim()) msgEl.focus();
    }
  });

  byId('singleSendForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = byId('btnSingleSendSubmit');
    const feedback = byId('singleSendFeedback');
    const session_id = byId('singleSessionSelect').value;
    const to = byId('singleTargetInput').value.trim();
    const message = byId('singleMessageBody').value.trim();
    const mode = byId('singleMediaMode').value;
    const customVars = parseKeyValueVariables(byId('singleCustomVarsInput')?.value);
    const delayRaw = byId('singleDelayMsInput')?.value.trim();
    const delayMs = delayRaw !== '' && Number.isFinite(Number(delayRaw)) ? Math.max(0, Number(delayRaw)) : undefined;
    const quotedMessageId = byId('singleQuotedIdInput')?.value.trim() || '';
    const mentionsRaw = byId('singleMentionsInput')?.value.trim() || '';
    const mentions = mentionsRaw
      ? mentionsRaw
          .split(/[\r\n,;]+/)
          .map((x) => x.trim())
          .filter(Boolean)
      : [];

    if (!session_id || !to) {
      return showToast('Pilih akun pengirim dan isi tujuan penerima.', 'warn');
    }
    if (mode === 'text' && !message) {
      return showToast('Isi pesan terlebih dahulu atau ubah jenis konten/lampiran.', 'warn');
    }
    if (mode === 'url' && parseMediaUrlsInput(byId('singleMediaUrl')?.value).length === 0) {
      return showToast('Isi minimal 1 URL media atau ganti mode lampiran.', 'warn');
    }
    if (mode === 'file' && (!Array.isArray(state.uploadedMedia.single) || state.uploadedMedia.single.length === 0)) {
      return showToast('Unggah minimal 1 file media atau ganti mode lampiran.', 'warn');
    }

    const payload = {
      session_id,
      to,
      message,
      template_id: byId('singleTemplateSelect').value ? Number(byId('singleTemplateSelect').value) : undefined,
      compose: true,
      forceQueue: Boolean(byId('singleForceQueueCheck')?.checked),
      simulateTyping: byId('singleSimulateTypingCheck') ? Boolean(byId('singleSimulateTypingCheck').checked) : true,
      respectQuietHours: byId('singleRespectQuietHoursCheck') ? Boolean(byId('singleRespectQuietHoursCheck').checked) : true,
      ...(Object.keys(customVars).length > 0 ? { variables: customVars } : {}),
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(quotedMessageId ? { quotedMessageId } : {}),
      ...(mentions.length > 0 ? { mentions } : {}),
    };

    if (mode === 'location') {
      const lat = Number(byId('singleLocLat')?.value);
      const lng = Number(byId('singleLocLng')?.value);
      const locName = byId('singleLocName')?.value.trim() || '';
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return showToast('Isi koordinat Latitude dan Longitude yang valid.', 'warn');
      }
      payload.location = { latitude: lat, longitude: lng, ...(locName ? { name: locName } : {}) };
    } else if (mode === 'poll') {
      const pollTitle = byId('singlePollTitle')?.value.trim() || '';
      const pollOptions = String(byId('singlePollOptions')?.value || '')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (!pollTitle || pollOptions.length < 2) {
        return showToast('Isi judul poll dan minimal 2 opsi jawaban (1 per baris).', 'warn');
      }
      payload.poll = {
        title: pollTitle,
        options: pollOptions,
        allowMultipleAnswers: Boolean(byId('singlePollMultiCheck')?.checked),
      };
    } else if (mode === 'contact') {
      const vName = byId('singleVcardName')?.value.trim() || '';
      const vPhone = byId('singleVcardPhone')?.value.trim() || '';
      if (!vName || !vPhone) {
        return showToast('Isi nama dan nomor telepon kartu kontak (vCard).', 'warn');
      }
      payload.contact = { name: vName, phone: vPhone };
    } else if (mode === 'event') {
      const evName = byId('singleEventName')?.value.trim() || '';
      const evStart = byId('singleEventStart')?.value || '';
      if (!evName || !evStart) {
        return showToast('Isi nama acara dan waktu mulai acara terlebih dahulu.', 'warn');
      }
      const evEnd = byId('singleEventEnd')?.value || '';
      payload.event = {
        name: evName,
        startTime: `${evStart}:00+07:00`,
        ...(evEnd ? { endTime: `${evEnd}:00+07:00` } : {}),
        ...(byId('singleEventLocation')?.value.trim() ? { location: byId('singleEventLocation').value.trim() } : {}),
        ...(byId('singleEventDesc')?.value.trim() ? { description: byId('singleEventDesc').value.trim() } : {}),
        callType: byId('singleEventCallType')?.value || 'none',
      };
    } else {
      attachMediaToPayload(payload, mode, byId('singleMediaUrl').value.trim(), state.uploadedMedia.single, message);
      if (mode === 'url' || mode === 'file') {
        if (byId('singleMediaAsDocCheck')?.checked) payload.sendMediaAsDocument = true;
        if (byId('singleMediaAsStickerCheck')?.checked) payload.sendMediaAsSticker = true;
        if (byId('singleAudioAsVoiceCheck')?.checked) payload.sendAudioAsVoice = true;
        if (byId('singleMediaAsHdCheck')?.checked) payload.sendMediaAsHd = true;
        if (byId('singleViewOnceCheck')?.checked) payload.isViewOnce = true;
        if (byId('singleVideoAsGifCheck')?.checked) payload.sendVideoAsGif = true;
      }
    }

    btn.disabled = true;
    try {
      const res = await apiFetch('/api/messages/send', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      feedback.textContent = `Masuk antrean (${res.data.queueMode}) ID ${res.data.jobId}.`;
      showToast('Pesan dimasukkan ke antrean', 'success');
      byId('singleMessageBody').value = '';
      if (byId('singleCharCountLabel')) byId('singleCharCountLabel').textContent = '0 karakter';
      if (byId('singleDelayMsInput')) byId('singleDelayMsInput').value = '';
      if (byId('singleQuotedIdInput')) byId('singleQuotedIdInput').value = '';
      if (byId('singleMentionsInput')) byId('singleMentionsInput').value = '';
      if (byId('singleMediaAsDocCheck')) byId('singleMediaAsDocCheck').checked = false;
      if (byId('singleMediaAsStickerCheck')) byId('singleMediaAsStickerCheck').checked = false;
      if (byId('singleAudioAsVoiceCheck')) byId('singleAudioAsVoiceCheck').checked = false;
      if (byId('singleMediaAsHdCheck')) byId('singleMediaAsHdCheck').checked = false;
      if (byId('singleViewOnceCheck')) byId('singleViewOnceCheck').checked = false;
      if (byId('singleVideoAsGifCheck')) byId('singleVideoAsGifCheck').checked = false;
      byId('singleVarChips')?.classList.add('hidden');
      byId('singleVariationsPreview')?.classList.add('hidden');
      resetMediaUploadSlot(
        'single',
        byId('singleMediaMode'),
        byId('singleMediaUrl'),
        byId('singleMediaFile'),
        byId('singleMediaUrlBox'),
        byId('singleMediaFileBox'),
        byId('singleMediaPreview')
      );
      syncSingleContentModeUi();
      renderSingleLivePreview();
    } catch (err) {
      feedback.textContent = `Gagal: ${err.message}`;
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('batchWaCheckForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const session_id = byId('checkWaSessionSelect')?.value || '';
    const raw = byId('batchWaNumbersInput')?.value || '';
    const numbers = raw
      .split(/[\r\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 50);
    const resultBox = byId('batchWaResultBox');
    const btn = byId('btnRunBatchWaCheck');

    if (!session_id || numbers.length === 0) {
      return showToast('Pilih akun pengirim terhubung dan isi minimal 1 nomor untuk diperiksa.', 'warn');
    }

    btn.disabled = true;
    try {
      const res = await apiFetch('/api/messages/check-numbers', {
        method: 'POST',
        body: JSON.stringify({ session_id, numbers }),
      });
      const rows = Array.isArray(res.data) ? res.data : [];
      if (resultBox) {
        resultBox.classList.remove('hidden');
        resultBox.innerHTML = rows.length === 0
          ? '<p class="text-xs app-text-muted">Tidak ada hasil pengecekan.</p>'
          : `<div class="app-table-wrap app-scroll-thin max-h-60 overflow-y-auto"><table class="app-table"><thead><tr><th>Nomor</th><th>Status WA</th></tr></thead><tbody>${rows
              .map(
                (r) =>
                  `<tr><td class="font-mono">${escapeHtml(r.phone_number || r.input || '-')}</td><td><span class="app-badge ${
                    r.registered ? 'app-badge-emerald' : 'app-badge-danger'
                  }">${r.registered ? 'Terdaftar' : 'Tidak Terdaftar'}</span></td></tr>`
              )
              .join('')}</tbody></table></div>`;
      }
      const okCount = rows.filter((r) => r.registered).length;
      showToast(`${okCount} dari ${rows.length} nomor terdaftar di WhatsApp`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  initTargetPickerPanel('bulk', byId('bulkContactsPickerBox'), () => loadBulkTagsForSession({ keepSelection: true }));
  initTargetPickerPanel('camp', byId('campContactsPickerBox'), () => loadCampaignSessionTargets({ keepSelection: true }));

  byId('btnBulkGoToContacts')?.addEventListener('click', () => {
    const bulkSid = byId('bulkSessionSelect').value;
    const contactSel = byId('contactsSessionSelect');
    if (bulkSid && contactSel) contactSel.value = bulkSid;
    switchView('kontak');
  });

  byId('bulkSessionSelect')?.addEventListener('change', () => {
    loadBulkTagsForSession();
    renderTokenChipBars();
  });
  byId('btnAddBulkGroup')?.addEventListener('click', () => {
    appendGroupJidToTextarea(byId('bulkGroupSelect'), byId('bulkRecipientsInput'), renderBulkPreview);
  });
  byId('bulkTargetMode')?.addEventListener('change', () => {
    syncBulkTargetModeUi();
    const mode = byId('bulkTargetMode').value;
    if (mode === 'tag' || mode === 'contacts') {
      loadBulkTagsForSession({ keepSelection: true });
    } else {
      renderBulkPreview();
    }
  });
  byId('bulkTagSelect')?.addEventListener('change', renderBulkPreview);

  byId('bulkCsvFile')?.addEventListener('change', (e) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      byId('bulkRecipientsInput').value = String(reader.result || '').trim();
      renderBulkPreview();
      input.value = '';
    };
    reader.onerror = () => {
      showToast('Gagal membaca file CSV penerima', 'error');
      input.value = '';
    };
    reader.readAsText(file);
  });
  byId('btnDownloadBulkCsvSample')?.addEventListener('click', () => {
    const csvContent = '\uFEFFnomor,nama,poli,jam\n6281234567890,Budi Santoso,Poli Anak,08:30\n6285200001122,Siti Aminah,Poli Penyakit Dalam,09:15\n';
    downloadCsvSampleFile('contoh-broadcast-wa.csv', csvContent);
  });

  const debouncedBulkPreview = debounce(renderBulkPreview, 200);
  byId('bulkRecipientsInput')?.addEventListener('input', debouncedBulkPreview);
  byId('bulkMessageBody')?.addEventListener('input', () => {
    if (!syncingBulkTpl) {
      const bulkTplSel = byId('bulkTemplateSelect');
      if (bulkTplSel && bulkTplSel.value) {
        bulkTplSel.value = '';
        window.LiveSelect?.syncSelect(bulkTplSel);
      }
    }
    debouncedBulkPreview();
  });

  byId('btnPreviewBulkVars')?.addEventListener('click', () => {
    const tpl = getTemplateByIdAny(byId('bulkTemplateSelect').value);
    let sampleVars = { nama: 'Nama Penerima', poli: 'Poli Gigi' };
    const mode = byId('bulkTargetMode').value;
    if (mode === 'contacts') {
      const picked = getSelectedSampleVariables('bulk');
      if (picked?.variables) sampleVars = picked.variables;
    } else if (mode === 'csv') {
      const { rows } = parseFlexibleBulkCsv(byId('bulkRecipientsInput').value);
      if (rows[0]?.variables) sampleVars = rows[0].variables;
    }
    requestBackendVariations(byId('bulkVariationsResult'), {
      body: byId('bulkMessageBody').value.trim(),
      variants: tpl?.variants || [],
      variables: sampleVars,
      session_id: byId('bulkSessionSelect').value,
    });
  });

  byId('bulkSendForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const session_id = byId('bulkSessionSelect').value;
    const mode = byId('bulkTargetMode').value;
    const message = byId('bulkMessageBody').value.trim();
    const tpl = getTemplateByIdAny(byId('bulkTemplateSelect').value);
    const feedback = byId('bulkSendFeedback');
    const submitBtn = byId('btnBulkSendSubmit');

    const mediaMode = byId('bulkMediaMode').value;
    const mediaUrlText = byId('bulkMediaUrl').value.trim();

    if (!session_id || (!message && mediaMode === 'none')) {
      const msg = 'Pilih akun pengirim dan isi pesan broadcast.';
      feedback.textContent = msg;
      showToast(msg, 'warn');
      return;
    }

    if (mediaMode === 'url' && parseMediaUrlsInput(mediaUrlText).length === 0) {
      return showToast('Isi minimal 1 URL media atau ubah mode lampiran broadcast.', 'warn');
    }
    if (mediaMode === 'file' && (!Array.isArray(state.uploadedMedia.bulk) || state.uploadedMedia.bulk.length === 0)) {
      return showToast('Unggah minimal 1 file media atau ubah mode lampiran broadcast.', 'warn');
    }

    const bulkDelayRaw = byId('bulkDelayMsInput')?.value.trim();
    const bulkDelayMs =
      bulkDelayRaw !== '' && Number.isFinite(Number(bulkDelayRaw)) ? Math.max(0, Number(bulkDelayRaw)) : undefined;

    const payload = {
      session_id,
      message,
      template_id: tpl?.id || undefined,
      variants: tpl?.variants || undefined,
      compose: true,
      forceQueue: Boolean(byId('bulkForceQueueCheck')?.checked),
      simulateTyping: byId('bulkSimulateTypingCheck') ? Boolean(byId('bulkSimulateTypingCheck').checked) : true,
      respectQuietHours: byId('bulkRespectQuietHoursCheck') ? Boolean(byId('bulkRespectQuietHoursCheck').checked) : true,
      ...(bulkDelayMs !== undefined ? { delayMs: bulkDelayMs } : {}),
    };
    if (mediaMode === 'location') {
      const lat = Number(byId('bulkLocLat')?.value);
      const lng = Number(byId('bulkLocLng')?.value);
      const locName = byId('bulkLocName')?.value.trim() || '';
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return showToast('Isi koordinat Latitude dan Longitude lokasi broadcast yang valid.', 'warn');
      }
      payload.location = { latitude: lat, longitude: lng, ...(locName ? { name: locName } : {}) };
    } else if (mediaMode === 'poll') {
      const pollTitle = byId('bulkPollTitle')?.value.trim() || '';
      const pollOptions = String(byId('bulkPollOptions')?.value || '')
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (!pollTitle || pollOptions.length < 2) {
        return showToast('Isi pertanyaan poll dan minimal 2 opsi jawaban (1 per baris).', 'warn');
      }
      payload.poll = {
        title: pollTitle,
        options: pollOptions,
        allowMultipleAnswers: Boolean(byId('bulkPollMultiCheck')?.checked),
      };
    } else if (mediaMode === 'event') {
      const evName = byId('bulkEventName')?.value.trim() || '';
      const evStart = byId('bulkEventStart')?.value || '';
      if (!evName || !evStart) {
        return showToast('Isi nama acara dan waktu mulai acara terlebih dahulu.', 'warn');
      }
      const evEnd = byId('bulkEventEnd')?.value || '';
      payload.event = {
        name: evName,
        startTime: `${evStart}:00+07:00`,
        ...(evEnd ? { endTime: `${evEnd}:00+07:00` } : {}),
        ...(byId('bulkEventLocation')?.value.trim() ? { location: byId('bulkEventLocation').value.trim() } : {}),
        ...(byId('bulkEventDesc')?.value.trim() ? { description: byId('bulkEventDesc').value.trim() } : {}),
        callType: byId('bulkEventCallType')?.value || 'none',
      };
    } else {
      attachMediaToPayload(
        payload,
        mediaMode,
        mediaUrlText,
        state.uploadedMedia.bulk,
        message
      );
      if (mediaMode === 'url' || mediaMode === 'file') {
        if (byId('bulkMediaAsDocCheck')?.checked) payload.sendMediaAsDocument = true;
        if (byId('bulkMediaAsStickerCheck')?.checked) payload.sendMediaAsSticker = true;
        if (byId('bulkAudioAsVoiceCheck')?.checked) payload.sendAudioAsVoice = true;
        if (byId('bulkMediaAsHdCheck')?.checked) payload.sendMediaAsHd = true;
        if (byId('bulkViewOnceCheck')?.checked) payload.isViewOnce = true;
        if (byId('bulkVideoAsGifCheck')?.checked) payload.sendVideoAsGif = true;
      }
    }

    if (mode === 'contacts') {
      const picker = state.targetPickers.bulk;
      const contactIds = Array.from(picker.selectedContactIds);
      const groupRecipients = Array.from(picker.selectedGroupJids).map((jid) => {
        const g = picker.selectedGroupsMap?.get(jid) || picker.groups.find((x) => x.id === jid);
        return { to: jid, variables: { nama: g?.name || 'Grup WhatsApp', keterangan: 'Grup WhatsApp' } };
      });
      if (contactIds.length === 0 && groupRecipients.length === 0) {
        const msg = 'Centang minimal 1 kontak atau grup WA terlebih dahulu.';
        feedback.textContent = msg;
        showToast(msg, 'warn');
        return;
      }
      if (contactIds.length > 0) payload.contact_ids = contactIds;
      if (groupRecipients.length > 0) payload.recipients = groupRecipients;
    } else if (mode === 'tag') {
      const tagId = byId('bulkTagSelect').value;
      if (!tagId) {
        const msg = 'Pilih tag kontak sesi terlebih dahulu.';
        feedback.textContent = msg;
        showToast(msg, 'warn');
        return;
      }
      payload.tag_id = Number(tagId);
    } else {
      const { rows } = parseFlexibleBulkCsv(byId('bulkRecipientsInput').value);
      if (rows.length === 0) {
        const msg = 'Daftar penerima CSV masih kosong atau tidak valid.';
        feedback.textContent = msg;
        showToast(msg, 'warn');
        return;
      }
      payload.recipients = rows.map((r) => ({ to: r.to, variables: r.variables }));
    }

    submitBtn.disabled = true;
    try {
      const res = await apiFetch('/api/messages/send-bulk', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const optNote = res.data.skippedOptOut ? ` (${res.data.skippedOptOut} opt-out dilewati)` : '';
      feedback.textContent = `${res.data.queuedCount} pesan masuk ke antrean (${res.data.queueMode})${optNote}.`;
      showToast(`Broadcast ${res.data.queuedCount} pesan dimulai`, 'success');
      if (byId('bulkCsvFile')) byId('bulkCsvFile').value = '';
      if (byId('bulkVideoAsGifCheck')) byId('bulkVideoAsGifCheck').checked = false;
      resetMediaUploadSlot(
        'bulk',
        byId('bulkMediaMode'),
        byId('bulkMediaUrl'),
        byId('bulkMediaFile'),
        byId('bulkMediaUrlWrap'),
        byId('bulkMediaFileWrap'),
        byId('bulkMediaPreview')
      );
      syncBulkContentModeUi();
    } catch (err) {
      feedback.textContent = `Gagal: ${err.message}`;
      showToast(err.message, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  byId('campSessionSelect')?.addEventListener('change', () => {
    loadCampaignSessionTargets();
    renderTokenChipBars();
    renderCampCsvPreview();
  });
  byId('btnAddCampGroup')?.addEventListener('click', () => {
    appendGroupJidToTextarea(byId('campGroupSelect'), byId('campCsvInput'), null);
    renderCampCsvPreview();
  });
  byId('btnDownloadCampCsvSample')?.addEventListener('click', () => {
    const csvContent = '\uFEFFnomor,nama,poli,keterangan\n6281234567890,Budi Santoso,Poli Anak,Kontrol Pagi\n6285200001122,Siti Aminah,Poli Penyakit Dalam,Kontrol Siang\n';
    downloadCsvSampleFile('contoh-campaign-wa.csv', csvContent);
  });
  byId('btnCancelEditCampaign')?.addEventListener('click', resetCampaignForm);
  byId('campTargetModeSelect')?.addEventListener('change', syncCampTargetModeUi);
  let syncingCampTpl = false;
  byId('campTemplateSelect')?.addEventListener('change', (e) => {
    const tpl = getTemplateByIdAny(e.target.value);
    if (tpl) {
      syncingCampTpl = true;
      byId('campMessageBody').value = tpl.body;
      syncingCampTpl = false;
      renderCampCsvPreview();
    }
  });
  const debouncedCampCsvPreview = debounce(renderCampCsvPreview, 200);
  byId('campCsvInput')?.addEventListener('input', debouncedCampCsvPreview);
  byId('campMessageBody')?.addEventListener('input', () => {
    if (!syncingCampTpl) {
      const campTplSel = byId('campTemplateSelect');
      if (campTplSel && campTplSel.value) {
        campTplSel.value = '';
        window.LiveSelect?.syncSelect(campTplSel);
      }
    }
    debouncedCampCsvPreview();
  });
  byId('campCsvFile')?.addEventListener('change', (e) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      byId('campCsvInput').value = String(reader.result || '').trim();
      renderCampCsvPreview();
      input.value = '';
    };
    reader.onerror = () => {
      showToast('Gagal membaca file CSV campaign', 'error');
      input.value = '';
    };
    reader.readAsText(file);
  });

  byId('btnPreviewCampVars')?.addEventListener('click', () => {
    const tpl = getTemplateByIdAny(byId('campTemplateSelect').value);
    let sampleVars = { nama: 'Nama Penerima', poli: 'Poli Anak' };
    if (byId('campTargetModeSelect').value === 'contacts') {
      const picked = getSelectedSampleVariables('camp');
      if (picked?.variables) sampleVars = picked.variables;
    } else {
      const { rows } = parseFlexibleBulkCsv(byId('campCsvInput').value);
      if (rows[0]?.variables) sampleVars = rows[0].variables;
    }
    requestBackendVariations(byId('campVariationsPreview'), {
      body: byId('campMessageBody').value.trim(),
      variants: tpl?.variants || [],
      variables: sampleVars,
      session_id: byId('campSessionSelect').value,
    });
  });

  byId('campRecurrenceSelect')?.addEventListener('change', (e) => {
    byId('campCronWrap')?.classList.toggle('hidden', e.target.value !== 'cron');
  });

  byId('campaignForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = byId('campFormId').value.trim();
    const session_id = byId('campSessionSelect').value;
    const target_mode = byId('campTargetModeSelect').value;
    const tpl = getTemplateByIdAny(byId('campTemplateSelect').value);
    const existingCamp = editId ? state.campaigns.find((x) => String(x.id) === String(editId)) : null;
    const submitBtn = byId('btnCreateCampaignSubmit');

    const recurrenceVal = byId('campRecurrenceSelect').value;
    const payload = {
      session_id,
      title: byId('campTitleInput').value.trim() || 'Campaign Terjadwal',
      scheduled_at: byId('campDateInput').value,
      recurrence: recurrenceVal,
      ...(recurrenceVal === 'cron' ? { cron_expression: byId('campCronInput')?.value.trim() || '' } : {}),
      target_mode,
      template_id: tpl?.id || null,
      message_body: byId('campMessageBody').value.trim(),
      variants: tpl ? tpl.variants || [] : existingCamp?.variants || [],
      quiet_hours_respect: byId('campQuietHoursCheck').checked,
    };
    attachMediaToPayload(
      payload,
      byId('campMediaMode').value,
      byId('campMediaUrl').value.trim(),
      state.uploadedMedia.camp,
      null
    );
    if (
      editId &&
      byId('campClearMediaCheck')?.checked &&
      byId('campMediaMode')?.value === 'none'
    ) {
      payload.clearMedia = true;
    }

    if (target_mode === 'tag') {
      payload.tag_id = byId('campTagSelect').value ? Number(byId('campTagSelect').value) : null;
    } else if (target_mode === 'contacts') {
      const campPicker = state.targetPickers.camp;
      const contactTargets = Array.from(campPicker.selectedContactIds);
      const groupTargets = Array.from(campPicker.selectedGroupJids).map((jid) => {
        const g = campPicker.selectedGroupsMap?.get(jid) || campPicker.groups.find((x) => x.id === jid);
        return { to: jid, nama: g?.name || 'Grup WhatsApp' };
      });
      payload.static_targets = [...contactTargets, ...groupTargets];
    } else {
      const { rows } = parseFlexibleBulkCsv(byId('campCsvInput').value);
      payload.static_targets = rows.map((r) => ({ to: r.to, ...r.variables }));
    }

    submitBtn.disabled = true;
    try {
      if (editId) {
        await apiFetch(`/api/campaigns/${encodeURIComponent(editId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('Perubahan campaign terjadwal disimpan', 'success');
      } else {
        await apiFetch('/api/campaigns', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Campaign terjadwal berhasil dibuat', 'success');
      }
      resetCampaignForm();
      await loadCampaigns(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  const debouncedCampSearch = debounce(() => loadCampaigns(1), 300);
  byId('campSearchInput')?.addEventListener('input', debouncedCampSearch);
  byId('campStatusFilter')?.addEventListener('change', () => loadCampaigns(1));
  byId('btnRefreshCampaigns')?.addEventListener('click', () => loadCampaigns(state.campaignsPagination.page));

  byId('campaignsListContainer')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-camp-edit]');
    if (editBtn) return startEditCampaign(editBtn.dataset.campEdit);
    const runsBtn = e.target.closest('button[data-camp-runs]');
    if (runsBtn) return openCampaignRunsModal(runsBtn.dataset.campRuns);

    const cloneBtn = e.target.closest('button[data-camp-clone]');
    if (cloneBtn) {
      const campId = cloneBtn.dataset.campClone;
      try {
        await apiFetch(`/api/campaigns/${encodeURIComponent(campId)}/clone`, { method: 'POST' });
        showToast('Campaign berhasil diduplikasi sebagai draft pending', 'success');
        await loadCampaigns(1);
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const actBtn = e.target.closest('button[data-camp-action]');
    if (actBtn) {
      const campId = actBtn.dataset.id;
      const action = actBtn.dataset.campAction;
      const execAction = async () => {
        try {
          await apiFetch(`/api/campaigns/${campId}/${action}`, { method: 'POST' });
          showToast(`Campaign diperbarui (${action})`, 'success');
          await loadCampaigns(state.campaignsPagination.page);
        } catch (err) {
          showToast(err.message, 'error');
        }
      };
      if (action === 'cancel') {
        openConfirmModal(
          'Batalkan Campaign Terjadwal',
          'Batalkan campaign terjadwal ini? Eksekusi berikutnya akan dihentikan.',
          execAction
        );
      } else {
        await execAction();
      }
      return;
    }

    const delBtn = e.target.closest('button[data-camp-del]');
    if (delBtn) {
      const campId = delBtn.dataset.campDel;
      openConfirmModal(
        'Hapus Campaign Terjadwal',
        'Hapus campaign terjadwal ini beserta daftar eksekusinya?',
        async () => {
          try {
            await apiFetch(`/api/campaigns/${campId}`, { method: 'DELETE' });
            showToast('Campaign dihapus', 'info');
            await loadCampaigns(state.campaignsPagination.page);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });
}
