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
import { switchView, syncDashboardHash } from './router.js';
import { whatsappToPreviewHtml } from './whatsappFormat.js';
import { getTokenDefaultVarsMap, renderTokenChipBars, requestBackendVariations } from './automation.js';
import { openInteractiveMapPicker } from './map-picker.js';
import {
  applyColumnMappingToRecords,
  openColumnMapperModal,
  parseTabularFile,
} from './tabularImport.js';
import {
  bindContactPresetTray,
  bindDropzoneAndPaste,
  bindEventDurationReadout,
  bindEventQuickHelpers,
  bindInlineVoiceRecorder,
  bindLocationPickerGroup,
  bindPollBuilder,
  bindPollPresetTray,
  bindSessionDraftAutoSave,
  bindUrlMediaCards,
  bindWaFormatToolbar,
  isMediaMode,
  isRichNonTextMode,
  openVcardContactPicker,
  renderRichPreviewCardHtml,
  syncComposerMode,
  syncContextualMediaFlags,
} from './rich-composer.js';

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
  return whatsappToPreviewHtml(rawText);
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
  const richCardEl = byId('singlePreviewRichCard');
  const richNonText = isRichNonTextMode(mode);
  const urls = parseMediaUrlsInput(byId('singleMediaUrl')?.value);
  const files = state.uploadedMedia.single || [];

  if (richCardEl) {
    const pollOpts = String(byId('singlePollOptions')?.value || '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean);
    const richHtml = renderRichPreviewCardHtml({
      mode,
      location: {
        latitude: byId('singleLocLat')?.value,
        longitude: byId('singleLocLng')?.value,
        name: byId('singleLocName')?.value.trim(),
        address: byId('singleLocAddress')?.value.trim(),
      },
      poll: {
        title: byId('singlePollTitle')?.value.trim(),
        options: pollOpts,
        allowMultipleAnswers: Boolean(byId('singlePollMultiCheck')?.checked),
      },
      contact: {
        name: byId('singleVcardName')?.value.trim(),
        phone: byId('singleVcardPhone')?.value.trim(),
        org: byId('singleVcardOrg')?.value.trim(),
        email: byId('singleVcardEmail')?.value.trim(),
      },
      event: {
        name: byId('singleEventName')?.value.trim(),
        startTime: byId('singleEventStart')?.value || '',
        location: byId('singleEventLocation')?.value.trim(),
        callType: byId('singleEventCallType')?.value || 'none',
      },
      mediaItems: files,
      mediaUrls: urls,
    });
    richCardEl.innerHTML = richHtml;
    richCardEl.classList.toggle('hidden', !richHtml);
    if (richHtml) refreshIcons();
  }

  if (mediaBadgeEl) {
    let badgeText = '';
    if (mode === 'url' && urls.length === 0) {
      badgeText = 'Lampiran URL (isi tautan media)';
    } else if (mode === 'file' && files.length === 0) {
      badgeText = 'Lampiran File (belum dipilih)';
    }
    mediaBadgeEl.textContent = badgeText;
    mediaBadgeEl.classList.toggle('hidden', !badgeText);
  }

  const rawBody = byId('singleMessageBody')?.value || '';
  if (richNonText) {
    bubbleEl.textContent = '';
    bubbleEl.classList.add('hidden');
    return;
  }
  bubbleEl.classList.remove('hidden');
  if (!rawBody.trim()) {
    if (isMediaMode(mode)) {
      bubbleEl.textContent = 'Caption opsional (kosongkan jika mengirim media saja).';
    } else {
      bubbleEl.textContent = 'Tulis pesan di sebelah kiri untuk melihat simulasi tampilan di WhatsApp penerima.';
    }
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

const COMPOSER_GROUPS = {
  single: {
    slotKey: 'single',
    defaultMode: 'text',
    includeContact: true,
    requireTextOnTextMode: false,
    defaultLabelHtml: 'Isi Pesan (Spintax <code class="font-mono">{a|b}</code>)',
    defaultPlaceholder: 'Tulis pesan di sini...',
    modeId: 'singleMediaMode',
    pillTrayId: 'singleContentPillTray',
    sessionId: 'singleSessionSelect',
    wrapId: 'singleMessageComposerWrap',
    labelId: 'singleMessageLabel',
    bodyId: 'singleMessageBody',
    hintId: 'singleRichNonTextHint',
    driverWarnId: 'singleDriverCapabilityWarn',
    urlWrapId: 'singleMediaUrlBox',
    urlId: 'singleMediaUrl',
    urlCardsId: 'singleUrlCardsPreview',
    probeUrlBtnId: 'btnSingleProbeMediaUrl',
    fileWrapId: 'singleMediaFileBox',
    fileId: 'singleMediaFile',
    dropzoneId: 'singleFileDropzone',
    autoCompressId: 'singleAutoCompressCheck',
    voiceBtnId: 'btnSingleRecordVoice',
    voiceStatusId: 'singleVoiceRecStatus',
    formatToolbarId: 'singleFormatToolbar',
    bodyWarnId: 'singleBodyWarnings',
    flagsWrapId: 'singleMediaFlagsWrap',
    checkIds: {
      doc: 'singleMediaAsDocCheck',
      sticker: 'singleMediaAsStickerCheck',
      voice: 'singleAudioAsVoiceCheck',
      hd: 'singleMediaAsHdCheck',
      viewOnce: 'singleViewOnceCheck',
      gif: 'singleVideoAsGifCheck',
    },
    locBoxId: 'singleLocationBox',
    locLatId: 'singleLocLat',
    locLngId: 'singleLocLng',
    locNameId: 'singleLocName',
    locAddressId: 'singleLocAddress',
    locPasteId: 'singleLocPasteInput',
    locParseBtnId: 'btnSingleParseLocPaste',
    locGpsBtnId: 'btnSingleUseGps',
    locMapBtnId: 'btnSingleOpenMap',
    locGpsStatusId: 'singleGpsStatus',
    locPresetTrayId: 'singleLocPresetsTray',
    locSavePresetBtnId: 'btnSingleSaveLocPreset',
    locOpenMapsId: 'linkSingleOpenMaps',
    pollBoxId: 'singlePollBox',
    pollTitleId: 'singlePollTitle',
    pollCountId: 'singlePollTitleCount',
    pollPresetsId: 'singlePollPresetsTray',
    pollOptionsId: 'singlePollOptions',
    pollBuilderId: 'singlePollBuilder',
    pollMultiId: 'singlePollMultiCheck',
    contactBoxId: 'singleContactBox',
    vcardNameId: 'singleVcardName',
    vcardPhoneId: 'singleVcardPhone',
    vcardOrgId: 'singleVcardOrg',
    vcardEmailId: 'singleVcardEmail',
    vcardPickBtnId: 'btnPickSingleVcardContact',
    vcardSaveBtnId: 'btnSaveSingleVcardPreset',
    vcardCheckBtnId: 'btnCheckSingleVcardWa',
    contactPresetsId: 'singleContactPresetsTray',
    eventBoxId: 'singleEventBox',
    eventNameId: 'singleEventName',
    eventStartId: 'singleEventStart',
    eventEndId: 'singleEventEnd',
    eventLocId: 'singleEventLocation',
    eventCallId: 'singleEventCallType',
    eventDescId: 'singleEventDesc',
    eventQuickBarId: 'singleEventQuickBar',
    eventDurationNoteId: 'singleEventDurationNote',
    eventMapBtnId: 'btnSingleEventMap',
  },
  bulk: {
    slotKey: 'bulk',
    defaultMode: 'none',
    includeContact: true,
    requireTextOnTextMode: false,
    defaultLabelHtml: 'Pesan Fleksibel (Spintax <code class="font-mono">{a|b}</code> &amp; <code class="font-mono">{{sapaan_waktu}}</code>)',
    defaultPlaceholder: '{Halo|Selamat {{sapaan_waktu}}} {{nama|Bapak/Ibu}}, jadwal Anda di {{poli|Poliklinik}}.',
    modeId: 'bulkMediaMode',
    pillTrayId: 'bulkContentPillTray',
    sessionId: 'bulkSessionSelect',
    wrapId: 'bulkMessageComposerWrap',
    labelId: 'bulkMessageLabel',
    bodyId: 'bulkMessageBody',
    hintId: 'bulkRichNonTextHint',
    driverWarnId: 'bulkDriverCapabilityWarn',
    urlWrapId: 'bulkMediaUrlWrap',
    urlId: 'bulkMediaUrl',
    urlCardsId: 'bulkUrlCardsPreview',
    probeUrlBtnId: 'btnBulkProbeMediaUrl',
    fileWrapId: 'bulkMediaFileWrap',
    fileId: 'bulkMediaFile',
    dropzoneId: 'bulkFileDropzone',
    autoCompressId: 'bulkAutoCompressCheck',
    voiceBtnId: 'btnBulkRecordVoice',
    voiceStatusId: 'bulkVoiceRecStatus',
    formatToolbarId: 'bulkFormatToolbar',
    bodyWarnId: 'bulkBodyWarnings',
    flagsWrapId: 'bulkMediaFlagsWrap',
    checkIds: {
      doc: 'bulkMediaAsDocCheck',
      sticker: 'bulkMediaAsStickerCheck',
      voice: 'bulkAudioAsVoiceCheck',
      hd: 'bulkMediaAsHdCheck',
      viewOnce: 'bulkViewOnceCheck',
      gif: 'bulkVideoAsGifCheck',
    },
    locBoxId: 'bulkLocationBox',
    locLatId: 'bulkLocLat',
    locLngId: 'bulkLocLng',
    locNameId: 'bulkLocName',
    locAddressId: 'bulkLocAddress',
    locPasteId: 'bulkLocPasteInput',
    locParseBtnId: 'btnBulkParseLocPaste',
    locGpsBtnId: 'btnBulkUseGps',
    locMapBtnId: 'btnBulkOpenMap',
    locGpsStatusId: 'bulkGpsStatus',
    locPresetTrayId: 'bulkLocPresetsTray',
    locSavePresetBtnId: 'btnBulkSaveLocPreset',
    locOpenMapsId: 'linkBulkOpenMaps',
    pollBoxId: 'bulkPollBox',
    pollTitleId: 'bulkPollTitle',
    pollCountId: 'bulkPollTitleCount',
    pollPresetsId: 'bulkPollPresetsTray',
    pollOptionsId: 'bulkPollOptions',
    pollBuilderId: 'bulkPollBuilder',
    pollMultiId: 'bulkPollMultiCheck',
    contactBoxId: 'bulkContactBox',
    vcardNameId: 'bulkVcardName',
    vcardPhoneId: 'bulkVcardPhone',
    vcardOrgId: 'bulkVcardOrg',
    vcardEmailId: 'bulkVcardEmail',
    vcardPickBtnId: 'btnPickBulkVcardContact',
    vcardSaveBtnId: 'btnSaveBulkVcardPreset',
    contactPresetsId: 'bulkContactPresetsTray',
    eventBoxId: 'bulkEventBox',
    eventNameId: 'bulkEventName',
    eventStartId: 'bulkEventStart',
    eventEndId: 'bulkEventEnd',
    eventLocId: 'bulkEventLocation',
    eventCallId: 'bulkEventCallType',
    eventDescId: 'bulkEventDesc',
    eventQuickBarId: 'bulkEventQuickBar',
    eventDurationNoteId: 'bulkEventDurationNote',
    eventMapBtnId: 'btnBulkEventMap',
  },
  camp: {
    slotKey: 'camp',
    defaultMode: 'none',
    includeContact: true,
    requireTextOnTextMode: false,
    defaultLabelHtml: 'Isi Pesan Campaign (Spintax <code class="font-mono">{a|b}</code> &amp; <code class="font-mono">{{sapaan_waktu}}</code>)',
    defaultPlaceholder: '{Halo|Selamat {{sapaan_waktu}}} {{nama|Bapak/Ibu}}, kami informasikan jadwal layanan {{keterangan|RSUD}}.',
    modeId: 'campMediaMode',
    pillTrayId: 'campContentPillTray',
    sessionId: 'campSessionSelect',
    wrapId: 'campMessageComposerWrap',
    labelId: 'campMessageLabel',
    bodyId: 'campMessageBody',
    hintId: 'campRichNonTextHint',
    driverWarnId: 'campDriverCapabilityWarn',
    urlWrapId: 'campMediaUrlWrap',
    urlId: 'campMediaUrl',
    urlCardsId: 'campUrlCardsPreview',
    probeUrlBtnId: 'btnCampProbeMediaUrl',
    fileWrapId: 'campMediaFileWrap',
    fileId: 'campMediaFile',
    dropzoneId: 'campFileDropzone',
    autoCompressId: 'campAutoCompressCheck',
    formatToolbarId: 'campFormatToolbar',
    flagsWrapId: 'campMediaFlagsWrap',
    checkIds: {
      doc: 'campMediaAsDocCheck',
      sticker: 'campMediaAsStickerCheck',
      voice: 'campAudioAsVoiceCheck',
      hd: 'campMediaAsHdCheck',
      viewOnce: 'campViewOnceCheck',
      gif: 'campVideoAsGifCheck',
    },
    locBoxId: 'campLocationBox',
    locLatId: 'campLocLat',
    locLngId: 'campLocLng',
    locNameId: 'campLocName',
    locAddressId: 'campLocAddress',
    locPasteId: 'campLocPasteInput',
    locParseBtnId: 'btnCampParseLocPaste',
    locGpsBtnId: 'btnCampUseGps',
    locMapBtnId: 'btnCampOpenMap',
    locGpsStatusId: 'campGpsStatus',
    locPresetTrayId: 'campLocPresetsTray',
    locSavePresetBtnId: 'btnCampSaveLocPreset',
    locOpenMapsId: 'linkCampOpenMaps',
    pollBoxId: 'campPollBox',
    pollTitleId: 'campPollTitle',
    pollOptionsId: 'campPollOptions',
    pollBuilderId: 'campPollBuilder',
    pollMultiId: 'campPollMultiCheck',
    contactBoxId: 'campContactBox',
    vcardNameId: 'campVcardName',
    vcardPhoneId: 'campVcardPhone',
    vcardOrgId: 'campVcardOrg',
    vcardEmailId: 'campVcardEmail',
    vcardPickBtnId: 'btnPickCampVcardContact',
    eventBoxId: 'campEventBox',
    eventNameId: 'campEventName',
    eventStartId: 'campEventStart',
    eventEndId: 'campEventEnd',
    eventLocId: 'campEventLocation',
    eventCallId: 'campEventCallType',
    eventDescId: 'campEventDesc',
    eventQuickBarId: 'campEventQuickBar',
  },
  sched: {
    slotKey: 'sched',
    defaultMode: 'none',
    includeContact: true,
    requireTextOnTextMode: false,
    defaultLabelHtml: 'Isi Pesan / Caption',
    defaultPlaceholder: 'Tulis isi pesan terjadwal...',
    modeId: 'schedMediaMode',
    pillTrayId: 'schedContentPillTray',
    sessionId: 'schedSessionSelect',
    wrapId: 'schedMessageComposerWrap',
    labelId: 'schedMessageLabel',
    bodyId: 'schedMessageBody',
    hintId: 'schedRichNonTextHint',
    driverWarnId: 'schedDriverCapabilityWarn',
    urlWrapId: 'schedMediaUrlWrap',
    urlId: 'schedMediaUrl',
    urlCardsId: 'schedUrlCardsPreview',
    probeUrlBtnId: 'btnSchedProbeMediaUrl',
    fileWrapId: 'schedMediaFileWrap',
    fileId: 'schedMediaFile',
    dropzoneId: 'schedFileDropzone',
    autoCompressId: 'schedAutoCompressCheck',
    formatToolbarId: 'schedFormatToolbar',
    flagsWrapId: 'schedMediaFlagsWrap',
    checkIds: {
      doc: 'schedMediaAsDocCheck',
      sticker: 'schedMediaAsStickerCheck',
      voice: 'schedAudioAsVoiceCheck',
      hd: 'schedMediaAsHdCheck',
      viewOnce: 'schedViewOnceCheck',
      gif: 'schedVideoAsGifCheck',
    },
    locBoxId: 'schedLocationBox',
    locLatId: 'schedLocLat',
    locLngId: 'schedLocLng',
    locNameId: 'schedLocName',
    locAddressId: 'schedLocAddress',
    locPasteId: 'schedLocPasteInput',
    locParseBtnId: 'btnSchedParseLocPaste',
    locGpsBtnId: 'btnSchedUseGps',
    locMapBtnId: 'btnSchedOpenMap',
    locGpsStatusId: 'schedGpsStatus',
    locPresetTrayId: 'schedLocPresetsTray',
    locSavePresetBtnId: 'btnSchedSaveLocPreset',
    locOpenMapsId: 'linkSchedOpenMaps',
    pollBoxId: 'schedPollBox',
    pollTitleId: 'schedPollTitle',
    pollOptionsId: 'schedPollOptions',
    pollBuilderId: 'schedPollBuilder',
    pollMultiId: 'schedPollMultiCheck',
    contactBoxId: 'schedContactBox',
    vcardNameId: 'schedVcardName',
    vcardPhoneId: 'schedVcardPhone',
    vcardOrgId: 'schedVcardOrg',
    vcardEmailId: 'schedVcardEmail',
    vcardPickBtnId: 'btnPickSchedVcardContact',
    eventBoxId: 'schedEventBox',
    eventNameId: 'schedEventName',
    eventStartId: 'schedEventStart',
    eventEndId: 'schedEventEnd',
    eventLocId: 'schedEventLocation',
    eventCallId: 'schedEventCallType',
    eventDescId: 'schedEventDesc',
    eventQuickBarId: 'schedEventQuickBar',
  },
};

const composerCtrls = {};

function getSessionDriverType(sessionId) {
  const row = (state.sessions || []).find((s) => s.session_id === sessionId);
  return row?.driver_type || 'wwebjs';
}

function getComposerChecks(cfg) {
  return {
    doc: byId(cfg.checkIds.doc),
    sticker: byId(cfg.checkIds.sticker),
    voice: byId(cfg.checkIds.voice),
    hd: byId(cfg.checkIds.hd),
    viewOnce: byId(cfg.checkIds.viewOnce),
    gif: byId(cfg.checkIds.gif),
  };
}

function syncComposerGroupUi(groupKey, { afterSync } = {}) {
  const cfg = COMPOSER_GROUPS[groupKey];
  if (!cfg) return;
  const modeEl = byId(cfg.modeId);
  const sessionDriverType = getSessionDriverType(byId(cfg.sessionId)?.value || '');
  const mode = modeEl?.value || cfg.defaultMode;
  syncComposerMode({
    mode,
    composerWrapEl: byId(cfg.wrapId),
    labelEl: byId(cfg.labelId),
    bodyEl: byId(cfg.bodyId),
    hintEl: byId(cfg.hintId),
    flagsWrapEl: byId(cfg.flagsWrapId),
    locationBoxEl: byId(cfg.locBoxId),
    pollBoxEl: byId(cfg.pollBoxId),
    contactBoxEl: byId(cfg.contactBoxId),
    eventBoxEl: byId(cfg.eventBoxId),
    pillTrayEl: byId(cfg.pillTrayId),
    selectEl: modeEl,
    includeContact: cfg.includeContact,
    sessionDriverType,
    driverWarnEl: byId(cfg.driverWarnId),
    requireTextOnTextMode: cfg.requireTextOnTextMode,
    urlsText: byId(cfg.urlId)?.value || '',
    uploadedFiles: state.uploadedMedia[cfg.slotKey] || [],
    urlMetaMap: state.urlMediaMeta?.[cfg.slotKey] || null,
    checks: getComposerChecks(cfg),
    defaultLabelHtml: cfg.defaultLabelHtml,
    defaultPlaceholder: cfg.defaultPlaceholder,
    onAfterSync: afterSync,
  });
}

function collectRichPayloadForGroup(groupKey, mode) {
  const cfg = COMPOSER_GROUPS[groupKey];
  if (!cfg) return { ok: false, error: 'Konfigurasi komposer tidak ditemukan.' };

  if (mode === 'location') {
    const latRaw = byId(cfg.locLatId)?.value.trim() || '';
    const lngRaw = byId(cfg.locLngId)?.value.trim() || '';
    const lat = Number(latRaw);
    const lng = Number(lngRaw);
    if (
      latRaw === '' ||
      lngRaw === '' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return { ok: false, error: 'Isi koordinat Latitude (-90..90) dan Longitude (-180..180) yang valid atau gunakan GPS.' };
    }
    const name = byId(cfg.locNameId)?.value.trim() || '';
    const address = byId(cfg.locAddressId)?.value.trim() || '';
    return {
      ok: true,
      payload: {
        location: {
          latitude: lat,
          longitude: lng,
          ...(name ? { name } : {}),
          ...(address ? { address } : {}),
        },
      },
    };
  }

  if (mode === 'poll') {
    const title = byId(cfg.pollTitleId)?.value.trim() || '';
    const rawOpts = String(byId(cfg.pollOptionsId)?.value || '')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean);
    const options = Array.from(new Set(rawOpts)).slice(0, 12);
    if (!title || options.length < 2) {
      return { ok: false, error: 'Isi pertanyaan poll dan minimal 2 opsi jawaban yang unik.' };
    }
    return {
      ok: true,
      payload: {
        poll: {
          title,
          options,
          allowMultipleAnswers: Boolean(byId(cfg.pollMultiId)?.checked),
        },
      },
    };
  }

  if (mode === 'contact') {
    const name = byId(cfg.vcardNameId)?.value.trim() || '';
    const phone = byId(cfg.vcardPhoneId)?.value.trim() || '';
    const org = byId(cfg.vcardOrgId)?.value.trim() || '';
    const email = byId(cfg.vcardEmailId)?.value.trim() || '';
    if (!name || phone.replace(/\D/g, '').length < 5) {
      return { ok: false, error: 'Isi nama tampilan dan nomor WhatsApp kartu kontak (vCard) yang valid.' };
    }
    return {
      ok: true,
      payload: {
        contact: {
          name,
          phone,
          ...(org ? { org } : {}),
          ...(email ? { email } : {}),
        },
      },
    };
  }

  if (mode === 'event') {
    const name = byId(cfg.eventNameId)?.value.trim() || '';
    const startRaw = byId(cfg.eventStartId)?.value || '';
    if (!name || !startRaw) {
      return { ok: false, error: 'Isi nama acara dan waktu mulai acara terlebih dahulu.' };
    }
    const endRaw = byId(cfg.eventEndId)?.value || '';
    if (endRaw && new Date(`${endRaw}:00+07:00`).getTime() < new Date(`${startRaw}:00+07:00`).getTime()) {
      return { ok: false, error: 'Waktu selesai acara tidak boleh lebih awal dari waktu mulai.' };
    }
    return {
      ok: true,
      payload: {
        event: {
          name,
          startTime: `${startRaw}:00+07:00`,
          ...(endRaw ? { endTime: `${endRaw}:00+07:00` } : {}),
          ...(byId(cfg.eventLocId)?.value.trim() ? { location: byId(cfg.eventLocId).value.trim() } : {}),
          ...(byId(cfg.eventDescId)?.value.trim() ? { description: byId(cfg.eventDescId).value.trim() } : {}),
          callType: byId(cfg.eventCallId)?.value || 'none',
        },
      },
    };
  }

  const flagOut = {};
  if (mode === 'url' || mode === 'file') {
    const checks = getComposerChecks(cfg);
    if (checks.doc?.checked) flagOut.sendMediaAsDocument = true;
    if (checks.sticker?.checked) flagOut.sendMediaAsSticker = true;
    if (checks.voice?.checked) flagOut.sendAudioAsVoice = true;
    if (checks.hd?.checked) flagOut.sendMediaAsHd = true;
    if (checks.viewOnce?.checked) flagOut.isViewOnce = true;
    if (checks.gif?.checked) flagOut.sendVideoAsGif = true;
  }
  return { ok: true, payload: flagOut };
}

function resetRichInputsForGroup(groupKey) {
  const cfg = COMPOSER_GROUPS[groupKey];
  if (!cfg) return;
  [
    cfg.locLatId,
    cfg.locLngId,
    cfg.locNameId,
    cfg.locAddressId,
    cfg.locPasteId,
    cfg.pollTitleId,
    cfg.pollOptionsId,
    cfg.vcardNameId,
    cfg.vcardPhoneId,
    cfg.vcardOrgId,
    cfg.vcardEmailId,
    cfg.eventNameId,
    cfg.eventStartId,
    cfg.eventEndId,
    cfg.eventLocId,
    cfg.eventDescId,
  ].forEach((id) => {
    const el = byId(id);
    if (el) el.value = '';
  });
  const callEl = byId(cfg.eventCallId);
  if (callEl) callEl.value = 'none';
  const multiEl = byId(cfg.pollMultiId);
  if (multiEl) multiEl.checked = false;
  const gpsStatus = byId(cfg.locGpsStatusId);
  if (gpsStatus) {
    gpsStatus.textContent = '';
    gpsStatus.classList.add('hidden');
  }
  Object.values(getComposerChecks(cfg)).forEach((chk) => {
    if (chk) chk.checked = false;
  });
  composerCtrls[groupKey]?.pollCtrl?.syncFromTextarea();
  composerCtrls[groupKey]?.locCtrl?.syncExternalLinks();
  state.urlMediaMeta?.[cfg.slotKey]?.clear();
  if (cfg.urlCardsId && byId(cfg.urlCardsId)) {
    byId(cfg.urlCardsId).innerHTML = '';
    byId(cfg.urlCardsId).classList.add('hidden');
  }
  if (cfg.eventDurationNoteId && byId(cfg.eventDurationNoteId)) {
    byId(cfg.eventDurationNoteId).textContent = '';
    byId(cfg.eventDurationNoteId).classList.add('hidden');
  }
}

function populateRichInputsForGroup(groupKey, sendOptions = {}, { syncModeEl = false } = {}) {
  const cfg = COMPOSER_GROUPS[groupKey];
  if (!cfg) return;
  resetRichInputsForGroup(groupKey);
  const opts = sendOptions && typeof sendOptions === 'object' ? sendOptions : {};
  const checks = getComposerChecks(cfg);
  if (checks.doc) checks.doc.checked = Boolean(opts.sendMediaAsDocument);
  if (checks.sticker) checks.sticker.checked = Boolean(opts.sendMediaAsSticker);
  if (checks.voice) checks.voice.checked = Boolean(opts.sendAudioAsVoice);
  if (checks.hd) checks.hd.checked = Boolean(opts.sendMediaAsHd);
  if (checks.viewOnce) checks.viewOnce.checked = Boolean(opts.isViewOnce);
  if (checks.gif) checks.gif.checked = Boolean(opts.sendVideoAsGif);

  let inferredMode = null;
  if (opts.location && Number.isFinite(Number(opts.location.latitude))) {
    inferredMode = 'location';
    if (byId(cfg.locLatId)) byId(cfg.locLatId).value = String(opts.location.latitude);
    if (byId(cfg.locLngId)) byId(cfg.locLngId).value = String(opts.location.longitude);
    if (byId(cfg.locNameId)) byId(cfg.locNameId).value = opts.location.name || '';
    if (byId(cfg.locAddressId)) byId(cfg.locAddressId).value = opts.location.address || '';
  } else if (opts.poll && opts.poll.title) {
    inferredMode = 'poll';
    if (byId(cfg.pollTitleId)) byId(cfg.pollTitleId).value = opts.poll.title || '';
    if (byId(cfg.pollOptionsId)) {
      byId(cfg.pollOptionsId).value = Array.isArray(opts.poll.options) ? opts.poll.options.join('\n') : '';
    }
    if (byId(cfg.pollMultiId)) byId(cfg.pollMultiId).checked = Boolean(opts.poll.allowMultipleAnswers);
  } else if (opts.contact && (opts.contact.name || opts.contact.phone)) {
    inferredMode = 'contact';
    if (byId(cfg.vcardNameId)) byId(cfg.vcardNameId).value = opts.contact.name || '';
    if (byId(cfg.vcardPhoneId)) byId(cfg.vcardPhoneId).value = opts.contact.phone || '';
    if (byId(cfg.vcardOrgId)) byId(cfg.vcardOrgId).value = opts.contact.org || '';
    if (byId(cfg.vcardEmailId)) byId(cfg.vcardEmailId).value = opts.contact.email || '';
  } else if (opts.event && opts.event.name) {
    inferredMode = 'event';
    if (byId(cfg.eventNameId)) byId(cfg.eventNameId).value = opts.event.name || '';
    if (byId(cfg.eventStartId) && opts.event.startTime) {
      byId(cfg.eventStartId).value = toDatetimeLocalValue(opts.event.startTime);
    }
    if (byId(cfg.eventEndId) && opts.event.endTime) {
      byId(cfg.eventEndId).value = toDatetimeLocalValue(opts.event.endTime);
    }
    if (byId(cfg.eventLocId)) byId(cfg.eventLocId).value = opts.event.location || '';
    if (byId(cfg.eventDescId)) byId(cfg.eventDescId).value = opts.event.description || '';
    if (byId(cfg.eventCallId)) byId(cfg.eventCallId).value = opts.event.callType || 'none';
  }

  if (syncModeEl && inferredMode && byId(cfg.modeId)) {
    byId(cfg.modeId).value = inferredMode;
  }
  composerCtrls[groupKey]?.pollCtrl?.syncFromTextarea();
  composerCtrls[groupKey]?.locCtrl?.syncExternalLinks();
  state.urlMediaMeta?.[cfg.slotKey]?.clear();
  if (cfg.urlCardsId && byId(cfg.urlCardsId)) {
    byId(cfg.urlCardsId).innerHTML = '';
    byId(cfg.urlCardsId).classList.add('hidden');
  }
  if (cfg.eventDurationNoteId && byId(cfg.eventDurationNoteId)) {
    byId(cfg.eventDurationNoteId).textContent = '';
    byId(cfg.eventDurationNoteId).classList.add('hidden');
  }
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

  const freqMap = { once: 'Sekali', daily: 'Harian', weekly: 'Mingguan', monthly: 'Bulanan', cron: 'Cron Kustom' };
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
              <span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(freqMap[c.recurrence] || c.recurrence)}${c.recurrence === 'cron' && c.cron_expression ? ` (${escapeHtml(c.cron_expression)})` : ''}</span>
              ${c.has_media ? `<span class="app-badge ${c.media_available === false ? 'app-badge-danger' : 'app-badge-neutral'} text-[11px]">${c.media_available === false ? 'Media Hilang' : c.media_items?.length > 1 ? `Media (${c.media_items.length})` : 'Media'}</span>` : ''}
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
            ${item.media_url && item.media_available === false ? '<span class="app-badge app-badge-danger text-[11px] mt-0.5">Media Hilang</span>' : ''}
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
              <button type="button" data-sched-clone="${item.id}" class="app-btn app-btn-xs app-btn-secondary" title="Gandakan jadwal ke +1 hari">Duplikat</button>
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
    state.dirty.schedules = false;
    state.loadedFlags.schedules = true;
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
  const sessionVal = byId('campSessionFilter')?.value || '';
  if (qVal) params.set('q', qVal);
  if (statusVal) params.set('status', statusVal);
  if (sessionVal) params.set('session_id', sessionVal);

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
    state.dirty.campaigns = false;
    state.loadedFlags.campaigns = true;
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
  resetRichInputsForGroup('sched');
  resetMediaUploadSlot(
    'sched',
    byId('schedMediaMode'),
    byId('schedMediaUrl'),
    byId('schedMediaFile'),
    byId('schedMediaUrlWrap'),
    byId('schedMediaFileWrap'),
    byId('schedMediaPreview')
  );
  composerCtrls.sched?.syncUi();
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
  const sOpts = item.send_options || {};
  const isSyntheticRich = Boolean(sOpts.location || sOpts.poll || sOpts.contact || sOpts.event);
  byId('schedMessageBody').value = isSyntheticRich ? '' : item.content || '';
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
  populateRichInputsForGroup('sched', sOpts, { syncModeEl: !item.media_url });
  applyMediaModeUi(modeEl, byId('schedMediaUrlWrap'), byId('schedMediaFileWrap'));
  const previewEl = byId('schedMediaPreview');
  renderMediaPreviewBox(previewEl, []);
  if (byId('schedClearMediaCheck')) byId('schedClearMediaCheck').checked = false;
  if (item.media_url && String(item.media_url).startsWith('local://')) {
    if (keepNote) {
      const isMissing = item.media_available === false;
      keepNote.textContent = isMissing
        ? `Perhatian: File lampiran lokal (${item.filename || 'attachment'}) sudah kedaluwarsa atau dihapus dari server. Unggah file/URL baru atau hapus lampiran.`
        : `Lampiran file tersimpan (${item.filename || 'attachment'}) akan dipertahankan kecuali diganti file/URL baru.`;
      keepNote.classList.toggle('text-[var(--danger-text)]', isMissing);
      keepNote.classList.remove('hidden');
    }
    byId('schedClearMediaWrap')?.classList.remove('hidden');
  } else {
    if (keepNote) {
      keepNote.textContent = '';
      keepNote.classList.remove('text-[var(--danger-text)]');
      keepNote.classList.add('hidden');
    }
    byId('schedClearMediaWrap')?.classList.add('hidden');
  }
  composerCtrls.sched?.syncUi();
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
  resetRichInputsForGroup('camp');
  applyMediaModeUi(modeEl, byId('campMediaUrlWrap'), byId('campMediaFileWrap'));
  composerCtrls.camp?.syncUi();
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

  const cOpts = camp.send_options || {};
  const isSyntheticCampRich = Boolean(cOpts.location || cOpts.poll || cOpts.contact || cOpts.event);
  byId('campMessageBody').value = isSyntheticCampRich ? '' : camp.message_body || '';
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
    keepNote.classList.remove('text-[var(--danger-text)]');
    keepNote.classList.add('hidden');
    byId('campClearMediaWrap')?.classList.add('hidden');
  } else if (camp.has_media || localItems.length > 0 || (camp.media_url && camp.media_url.startsWith('local://'))) {
    modeEl.value = 'none';
    urlEl.value = '';
    const isMissing = camp.media_available === false;
    const countLabel = localItems.length > 1 ? `${localItems.length} lampiran file tersimpan` : `Lampiran file tersimpan (${camp.filename || 'attachment'})`;
    keepNote.textContent = isMissing
      ? `Perhatian: ${countLabel} sebagian/seluruhnya sudah kedaluwarsa atau dihapus dari server. Unggah file/URL baru.`
      : `${countLabel} tetap dipakai kecuali Anda memilih URL/file baru.`;
    keepNote.classList.toggle('text-[var(--danger-text)]', isMissing);
    keepNote.classList.remove('hidden');
    byId('campClearMediaWrap')?.classList.remove('hidden');
  } else {
    modeEl.value = 'none';
    urlEl.value = '';
    keepNote.textContent = '';
    keepNote.classList.remove('text-[var(--danger-text)]');
    keepNote.classList.add('hidden');
    byId('campClearMediaWrap')?.classList.add('hidden');
  }
  if (byId('campClearMediaCheck')) byId('campClearMediaCheck').checked = false;
  state.uploadedMedia.camp = [];
  renderMediaPreviewBox(byId('campMediaPreview'), []);
  populateRichInputsForGroup('camp', cOpts, {
    syncModeEl: !(httpItems.length > 0 || camp.has_media || localItems.length > 0 || camp.media_url),
  });
  applyMediaModeUi(modeEl, byId('campMediaUrlWrap'), byId('campMediaFileWrap'));
  composerCtrls.camp?.syncUi();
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

export function switchSendSubtab(sub = 'single') {
  const nextSub = ['single', 'bulk', 'schedule'].includes(sub) ? sub : 'single';
  state.activeSendTab = nextSub;
  const sendTabs = document.querySelectorAll('[data-send-tab]');
  setTabActive(sendTabs, (b) => b.dataset.sendTab === nextSub);
  document.querySelectorAll('[data-send-panel]').forEach((p) => {
    const show = p.dataset.sendPanel === nextSub;
    const wasHidden = p.classList.contains('hidden');
    p.classList.toggle('hidden', !show);
    if (show && wasHidden) animatePanelEntrance(p);
  });
  if (state.activeView === 'kirim') {
    syncDashboardHash('kirim', nextSub);
  }
  window.dispatchEvent(new CustomEvent('gw:subtab-changed'));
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
    const mediaMode = byId('schedMediaMode')?.value || 'none';
    const richMode = isRichNonTextMode(mediaMode);
    const message = richMode ? '' : byId('schedMessageBody')?.value.trim() || '';
    const mediaUrlText = byId('schedMediaUrl')?.value.trim() || '';
    const btn = byId('btnSchedSubmit');

    const hasPreservedLocal =
      Boolean(editId) && String(byId('scheduleForm')?.dataset.preservedMediaUrl || '').startsWith('local://');
    const clearMediaChecked = Boolean(editId && byId('schedClearMediaCheck')?.checked && mediaMode === 'none');
    if (!session_id || !to || !scheduled_at) {
      return showToast('Lengkapi akun pengirim, tujuan, dan waktu kirim WIB.', 'warn');
    }
    if (mediaMode === 'url' && parseMediaUrlsInput(mediaUrlText).length === 0) {
      return showToast('Isi minimal 1 URL media atau ubah tipe konten.', 'warn');
    }
    if (mediaMode === 'file' && (!Array.isArray(state.uploadedMedia.sched) || state.uploadedMedia.sched.length === 0)) {
      return showToast('Unggah minimal 1 file media atau ubah tipe konten.', 'warn');
    }
    if (!richMode && !message && mediaMode === 'none' && (!hasPreservedLocal || clearMediaChecked)) {
      return showToast('Lengkapi isi pesan atau pilih konten/lampiran jadwal.', 'warn');
    }

    const richRes = collectRichPayloadForGroup('sched', mediaMode);
    if (!richRes.ok) {
      return showToast(richRes.error, 'warn');
    }

    const payload = editId
      ? { to, scheduled_at, message, send_options: richRes.payload }
      : { session_id, to, scheduled_at, message, ...richRes.payload };
    if (richMode) {
      payload.clearMedia = true;
    } else if (clearMediaChecked) {
      payload.clearMedia = true;
    } else if (mediaMode !== 'none' || !hasPreservedLocal) {
      attachMediaToPayload(payload, mediaMode, mediaUrlText, state.uploadedMedia.sched, message, state.urlMediaMeta?.sched);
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
      try {
        sessionStorage.removeItem('wa_gateway_draft_sched');
      } catch {}
      await loadSchedules(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  byId('schedulesListContainer')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-sched-edit]');
    if (editBtn) {
      startEditSchedule(editBtn.dataset.schedEdit);
      return;
    }
    const cloneBtn = e.target.closest('button[data-sched-clone]');
    if (cloneBtn) {
      const schedId = cloneBtn.dataset.schedClone;
      cloneBtn.disabled = true;
      try {
        await apiFetch(`/api/schedules/${encodeURIComponent(schedId)}/clone`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        showToast('Jadwal berhasil diduplikasi ke +1 jam', 'success');
        await loadSchedules(1);
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        cloneBtn.disabled = false;
      }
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
    const status = byId('campaignRunsStatusFilter')?.value || '';
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    downloadAuthorizedFile(`/api/campaigns/${encodeURIComponent(cid)}/runs/export${qs}`, `campaign-${cid}-runs.csv`);
  });

  const sendTabs = document.querySelectorAll('[data-send-tab]');
  sendTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      switchSendSubtab(btn.dataset.sendTab);
    });
  });

  bindMediaUploadControl(
    byId('singleMediaMode'),
    byId('singleMediaUrlBox'),
    byId('singleMediaFileBox'),
    byId('singleMediaFile'),
    'single',
    5,
    byId('singleMediaPreview'),
    10,
    { compressCheckboxEl: byId('singleAutoCompressCheck') }
  );
  bindMediaUploadControl(
    byId('bulkMediaMode'),
    byId('bulkMediaUrlWrap'),
    byId('bulkMediaFileWrap'),
    byId('bulkMediaFile'),
    'bulk',
    12,
    byId('bulkMediaPreview'),
    10,
    { compressCheckboxEl: byId('bulkAutoCompressCheck') }
  );
  bindMediaUploadControl(
    byId('campMediaMode'),
    byId('campMediaUrlWrap'),
    byId('campMediaFileWrap'),
    byId('campMediaFile'),
    'camp',
    12,
    byId('campMediaPreview'),
    10,
    { compressCheckboxEl: byId('campAutoCompressCheck') }
  );
  bindMediaUploadControl(
    byId('schedMediaMode'),
    byId('schedMediaUrlWrap'),
    byId('schedMediaFileWrap'),
    byId('schedMediaFile'),
    'sched',
    12,
    byId('schedMediaPreview'),
    10,
    { compressCheckboxEl: byId('schedAutoCompressCheck') }
  );

  byId('schedTemplateSelect')?.addEventListener('change', (e) => {
    const tpl = getTemplateByIdAny(e.target.value);
    if (tpl && byId('schedMessageBody')) {
      byId('schedMessageBody').value = tpl.body;
    }
  });

  const initComposerGroup = (groupKey, { onUpdate } = {}) => {
    const cfg = COMPOSER_GROUPS[groupKey];
    const modeEl = byId(cfg.modeId);
    const bodyEl = byId(cfg.bodyId);
    const pollCtrl = bindPollBuilder({
      textareaEl: byId(cfg.pollOptionsId),
      builderEl: byId(cfg.pollBuilderId),
      onUpdate,
    });
    const locCtrl = bindLocationPickerGroup({
      latEl: byId(cfg.locLatId),
      lngEl: byId(cfg.locLngId),
      nameEl: byId(cfg.locNameId),
      addrEl: byId(cfg.locAddressId),
      pasteInputEl: byId(cfg.locPasteId),
      pasteBtnEl: byId(cfg.locParseBtnId),
      gpsBtnEl: byId(cfg.locGpsBtnId),
      mapBtnEl: cfg.locMapBtnId ? byId(cfg.locMapBtnId) : null,
      gpsStatusEl: byId(cfg.locGpsStatusId),
      presetTrayEl: byId(cfg.locPresetTrayId),
      savePresetBtnEl: byId(cfg.locSavePresetBtnId),
      openMapsLinkEl: byId(cfg.locOpenMapsId),
      onOpenMap: (mapOpts) => openInteractiveMapPicker(mapOpts),
      onUpdate,
    });
    bindEventQuickHelpers({
      startEl: byId(cfg.eventStartId),
      endEl: byId(cfg.eventEndId),
      containerEl: byId(cfg.eventQuickBarId),
      onUpdate,
    });
    if (cfg.eventDurationNoteId) {
      bindEventDurationReadout({
        startEl: byId(cfg.eventStartId),
        endEl: byId(cfg.eventEndId),
        noteEl: byId(cfg.eventDurationNoteId),
      });
    }
    if (cfg.eventMapBtnId) {
      byId(cfg.eventMapBtnId)?.addEventListener('click', () => {
        openInteractiveMapPicker({
          onConfirm: (picked) => {
            const locText = [picked.name, picked.address].filter(Boolean).join(' - ') || `${picked.latitude}, ${picked.longitude}`;
            const targetEl = byId(cfg.eventLocId);
            if (targetEl) {
              targetEl.value = locText.slice(0, 120);
              if (typeof onUpdate === 'function') onUpdate();
            }
          },
        });
      });
    }
    if (cfg.formatToolbarId) {
      bindWaFormatToolbar({ toolbarEl: byId(cfg.formatToolbarId), textareaEl: bodyEl });
    }
    if (cfg.dropzoneId) {
      bindDropzoneAndPaste({
        dropzoneEl: byId(cfg.dropzoneId),
        pasteTargetEl: bodyEl,
        fileInputEl: byId(cfg.fileId),
        modeEl,
        slotKey: cfg.slotKey,
        compressCheckboxEl: cfg.autoCompressId ? byId(cfg.autoCompressId) : null,
        maxMb: cfg.slotKey === 'single' ? 5 : 12,
      });
    }
    if (cfg.voiceBtnId) {
      bindInlineVoiceRecorder({
        btnEl: byId(cfg.voiceBtnId),
        statusEl: cfg.voiceStatusId ? byId(cfg.voiceStatusId) : null,
        modeEl,
        slotKey: cfg.slotKey,
        audioCheckEl: byId(cfg.checkIds.voice),
      });
    }
    if (cfg.pollPresetsId) {
      bindPollPresetTray({
        trayEl: byId(cfg.pollPresetsId),
        titleEl: byId(cfg.pollTitleId),
        textareaEl: byId(cfg.pollOptionsId),
        multiCheckEl: byId(cfg.pollMultiId),
        countEl: cfg.pollCountId ? byId(cfg.pollCountId) : null,
        pollCtrl,
        onUpdate,
      });
    }
    if (cfg.contactPresetsId) {
      bindContactPresetTray({
        trayEl: byId(cfg.contactPresetsId),
        saveBtnEl: cfg.vcardSaveBtnId ? byId(cfg.vcardSaveBtnId) : null,
        nameEl: byId(cfg.vcardNameId),
        phoneEl: byId(cfg.vcardPhoneId),
        orgEl: byId(cfg.vcardOrgId),
        emailEl: byId(cfg.vcardEmailId),
        onUpdate,
      });
    }
    if (cfg.vcardCheckBtnId) {
      byId(cfg.vcardCheckBtnId)?.addEventListener('click', async () => {
        const sid = byId(cfg.sessionId)?.value || '';
        const phone = byId(cfg.vcardPhoneId)?.value.trim() || '';
        if (!sid || !phone) {
          return showToast('Pilih akun pengirim dan isi nomor kontak vCard terlebih dahulu.', 'warn');
        }
        const chkBtn = byId(cfg.vcardCheckBtnId);
        chkBtn.disabled = true;
        try {
          const res = await apiFetch('/api/messages/check-numbers', {
            method: 'POST',
            body: JSON.stringify({ session_id: sid, numbers: [phone] }),
          });
          const item = res.data?.[0];
          if (item?.registered) {
            showToast(`Nomor ${item.phone_number} aktif terdaftar di WhatsApp.`, 'success');
          } else {
            showToast(`Nomor ${item?.phone_number || phone} tidak terdaftar di WhatsApp.`, 'warn');
          }
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          chkBtn.disabled = false;
        }
      });
    }
    byId(cfg.vcardPickBtnId)?.addEventListener('click', () => {
      openVcardContactPicker({
        sessionId: byId(cfg.sessionId)?.value || '',
        onSelect: (picked) => {
          if (byId(cfg.vcardNameId)) byId(cfg.vcardNameId).value = picked.name || '';
          if (byId(cfg.vcardPhoneId)) byId(cfg.vcardPhoneId).value = picked.phone || '';
          if (byId(cfg.vcardOrgId) && picked.org) byId(cfg.vcardOrgId).value = picked.org;
          if (typeof onUpdate === 'function') onUpdate();
        },
      });
    });

    const syncUi = () => syncComposerGroupUi(groupKey, { afterSync: onUpdate });
    if (cfg.urlCardsId) {
      bindUrlMediaCards({
        urlTextareaEl: byId(cfg.urlId),
        cardsContainerEl: byId(cfg.urlCardsId),
        probeBtnEl: cfg.probeUrlBtnId ? byId(cfg.probeUrlBtnId) : null,
        slotKey: cfg.slotKey,
        onChanged: syncUi,
      });
    }
    if (cfg.bodyWarnId && bodyEl) {
      const warnEl = byId(cfg.bodyWarnId);
      const syncBodyWarnings = () => {
        if (!warnEl) return;
        const len = bodyEl.value.length;
        const warns = [];
        if (len > 4096) warns.push(`Teks sangat panjang (${len} karakter; WhatsApp dapat memotong di atas ~4096 karakter).`);
        if (groupKey === 'single') {
          const matches = Array.from(bodyEl.value.matchAll(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g)).map((m) => m[1]);
          const reserved = new Set(['sapaan_waktu', 'tanggal_hari_ini', 'tanggal', 'hari', 'jam', 'nama_akun', 'session_id', 'waktu', 'nama']);
          const tokenMap = getTokenDefaultVarsMap(byId(cfg.sessionId)?.value || '');
          const customMap = parseKeyValueVariables(byId('singleCustomVarsInput')?.value);
          const missing = Array.from(new Set(matches)).filter((k) => !reserved.has(k) && tokenMap[k] === undefined && customMap[k] === undefined);
          if (missing.length > 0) warns.push(`Variabel belum diisi: ${missing.join(', ')} (atur di Opsi Lanjutan).`);
        }
        warnEl.textContent = warns.join(' ');
        warnEl.classList.toggle('hidden', warns.length === 0);
      };
      bodyEl.addEventListener('input', syncBodyWarnings);
      if (groupKey === 'single') {
        byId('singleCustomVarsInput')?.addEventListener('input', syncBodyWarnings);
      }
      syncBodyWarnings();
    }

    modeEl?.addEventListener('change', syncUi);
    modeEl?.addEventListener('wa:media-slot-changed', syncUi);
    byId(cfg.urlId)?.addEventListener('input', syncUi);
    byId(cfg.sessionId)?.addEventListener('change', syncUi);

    composerCtrls[groupKey] = { syncUi, pollCtrl, locCtrl };
    syncUi();
  };

  const singleDraftCtrl = bindSessionDraftAutoSave({
    key: 'single',
    fields: [{ id: 'singleTargetInput' }, { id: 'singleMessageBody' }],
  });
  const bulkDraftCtrl = bindSessionDraftAutoSave({
    key: 'bulk',
    fields: [{ id: 'bulkRecipientsInput' }, { id: 'bulkMessageBody' }],
  });
  const campDraftCtrl = bindSessionDraftAutoSave({
    key: 'camp',
    fields: [{ id: 'campTitleInput' }, { id: 'campMessageBody' }, { id: 'campCsvInput' }],
  });
  bindSessionDraftAutoSave({
    key: 'sched',
    fields: [{ id: 'schedTargetInput' }, { id: 'schedMessageBody' }],
  });

  initComposerGroup('single', { onUpdate: renderSingleLivePreview });
  initComposerGroup('bulk');
  initComposerGroup('camp');
  initComposerGroup('sched');
  window.addEventListener('wa:sessions-updated', () => {
    composerCtrls.single?.syncUi();
    composerCtrls.bulk?.syncUi();
    composerCtrls.camp?.syncUi();
    composerCtrls.sched?.syncUi();
  });

  const syncSingleContentModeUi = () => composerCtrls.single?.syncUi();
  const syncBulkContentModeUi = () => composerCtrls.bulk?.syncUi();

  [
    'singleMediaUrl',
    'singleLocLat',
    'singleLocLng',
    'singleLocName',
    'singleLocAddress',
    'singlePollTitle',
    'singlePollOptions',
    'singlePollMultiCheck',
    'singleVcardName',
    'singleVcardPhone',
    'singleVcardOrg',
    'singleVcardEmail',
    'singleEventName',
    'singleEventStart',
    'singleEventLocation',
    'singleEventCallType',
    'singleCustomVarsInput',
  ].forEach((id) => {
    const el = byId(id);
    if (!el) return;
    el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', renderSingleLivePreview);
  });
  byId('singleMediaFile')?.addEventListener('change', () => {
    setTimeout(() => composerCtrls.single?.syncUi(), 80);
  });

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
    if (!syncingSingleTpl && !bodyEl?.value?.trim()) {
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
    const session_category = byId('singleSessionCategoryInput')?.value.trim() || '';
    const routing_strategy = byId('singleRoutingStrategySelect')?.value || '';
    const to = byId('singleTargetInput').value.trim();
    const mode = byId('singleMediaMode').value;
    const richMode = isRichNonTextMode(mode);
    const message = richMode ? '' : byId('singleMessageBody').value.trim();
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

    if ((!session_id && !session_category) || !to) {
      return showToast('Pilih akun pengirim atau isi Pool Kategori Akun, lalu isi tujuan penerima.', 'warn');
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
      ...(session_id ? { session_id } : {}),
      ...(session_category ? { session_category, ...(routing_strategy ? { routing_strategy } : {}) } : {}),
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

    if (isRichNonTextMode(mode)) {
      const richRes = collectRichPayloadForGroup('single', mode);
      if (!richRes.ok) {
        return showToast(richRes.error, 'warn');
      }
      Object.assign(payload, richRes.payload);
    } else {
      attachMediaToPayload(payload, mode, byId('singleMediaUrl').value.trim(), state.uploadedMedia.single, message, state.urlMediaMeta?.single);
      if (mode === 'url' || mode === 'file') {
        const flagsRes = collectRichPayloadForGroup('single', mode);
        if (flagsRes.ok) Object.assign(payload, flagsRes.payload);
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
      const singleTplSel = byId('singleTemplateSelect');
      if (singleTplSel) {
        singleTplSel.value = '';
        window.LiveSelect?.syncSelect(singleTplSel);
      }
      if (byId('singleCharCountLabel')) byId('singleCharCountLabel').textContent = '0 karakter';
      if (byId('singleDelayMsInput')) byId('singleDelayMsInput').value = '';
      if (byId('singleQuotedIdInput')) byId('singleQuotedIdInput').value = '';
      if (byId('singleMentionsInput')) byId('singleMentionsInput').value = '';
      resetRichInputsForGroup('single');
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
      singleDraftCtrl.clear();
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

  const csvEscapeCell = (val) => {
    const str = String(val ?? '');
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const formatMappedRecordsAsCsv = (mappedRows = []) => {
    const valid = mappedRows.filter((r) => String(r.phone_number || r.to || '').trim());
    if (valid.length === 0) return '';
    const extraKeys = [];
    const seenKeys = new Set();
    for (const r of valid) {
      if (r.notes && !seenKeys.has('keterangan')) {
        seenKeys.add('keterangan');
        extraKeys.push('keterangan');
      }
      if (r.custom_fields && typeof r.custom_fields === 'object') {
        for (const k of Object.keys(r.custom_fields)) {
          if (!seenKeys.has(k) && k !== 'nama' && k !== 'nomor' && k !== 'keterangan') {
            seenKeys.add(k);
            extraKeys.push(k);
          }
        }
      }
    }
    const headers = ['nomor', 'nama', ...extraKeys];
    const lines = [headers.map(csvEscapeCell).join(',')];
    for (const r of valid) {
      const row = [r.phone_number || r.to || '', r.name || r.nama || ''];
      for (const k of extraKeys) {
        if (k === 'keterangan') row.push(r.notes || '');
        else row.push(r.custom_fields?.[k] || '');
      }
      lines.push(row.map(csvEscapeCell).join(','));
    }
    return lines.join('\n');
  };

  const loadSpreadsheetIntoTextarea = async (inputEl, textareaEl, onAfter, { label = 'Spreadsheet' } = {}) => {
    const file = inputEl.files?.[0];
    if (!file || !textareaEl) return;
    try {
      const parsed = await parseTabularFile(file);
      if (parsed.kind === 'xlsx' || (Array.isArray(parsed.headers) && parsed.headers.length > 0 && (parsed.records?.length || 0) > 0)) {
        const mapping = await openColumnMapperModal(parsed, { mode: 'broadcast' });
        if (!mapping) {
          inputEl.value = '';
          return;
        }
        const mapped = applyColumnMappingToRecords(parsed.records, mapping);
        const formatted = formatMappedRecordsAsCsv(mapped);
        if (!formatted) {
          showToast(`Tidak ada nomor valid pada file ${file.name}`, 'warn');
        } else {
          textareaEl.value = formatted;
          onAfter?.();
          showToast(`${mapped.filter((x) => x.to).length} baris berhasil dimuat dari ${file.name}`, 'success');
        }
      } else {
        textareaEl.value = String(parsed.rawText || '').trim();
        onAfter?.();
      }
    } catch (err) {
      showToast(`Gagal membaca file ${label}: ${err.message}`, 'error');
    } finally {
      inputEl.value = '';
    }
  };

  const filterUnregisteredFromCsvTextarea = async ({ textareaEl, sessionSelectEl, btnEl, onAfter }) => {
    if (!textareaEl) return;
    const rawText = textareaEl.value.trim();
    if (!rawText) {
      return showToast('Daftar nomor penerima masih kosong.', 'warn');
    }
    const { rows } = parseFlexibleBulkCsv(rawText);
    if (rows.length === 0) {
      return showToast('Tidak ada nomor target yang terbaca pada daftar.', 'warn');
    }
    const connectedFallback = state.sessions.find((s) => s.status === 'connected')?.session_id || '';
    const session_id = sessionSelectEl?.value || connectedFallback;
    if (!session_id) {
      return showToast('Pilih akun WhatsApp pengirim yang terhubung untuk menyaring nomor terdaftar.', 'warn');
    }

    const phoneNumbers = [];
    const seenPhones = new Set();
    for (const r of rows) {
      const raw = String(r.to || '').trim();
      if (!raw || raw.includes('@g.us')) continue;
      if (!seenPhones.has(raw)) {
        seenPhones.add(raw);
        phoneNumbers.push(raw);
      }
    }
    if (phoneNumbers.length === 0) {
      return showToast('Semua baris saat ini berupa ID Grup WA (@g.us) dan otomatis dipertahankan.', 'info');
    }

    if (btnEl) btnEl.disabled = true;
    try {
      const registeredSet = new Set();
      for (let i = 0; i < phoneNumbers.length; i += 50) {
        const chunk = phoneNumbers.slice(i, i + 50);
        const res = await apiFetch('/api/messages/check-numbers', {
          method: 'POST',
          body: JSON.stringify({ session_id, numbers: chunk }),
        });
        const items = Array.isArray(res.data) ? res.data : [];
        for (const item of items) {
          if (item.registered) {
            const k1 = canonicalPeerKeyClient(item.phone_number || '');
            const k2 = canonicalPeerKeyClient(item.input || '');
            if (k1) registeredSet.add(k1);
            if (k2) registeredSet.add(k2);
          }
        }
      }

      const validRows = rows.filter((r) => {
        const raw = String(r.to || '').trim();
        if (raw.includes('@g.us')) return true;
        return registeredSet.has(canonicalPeerKeyClient(raw));
      });
      const removedCount = rows.length - validRows.length;

      const mappedForCsv = validRows.map((r) => ({
        to: r.to,
        phone_number: r.to,
        name: r.variables?.nama || '',
        notes: r.variables?.keterangan || '',
        custom_fields: Object.fromEntries(
          Object.entries(r.variables || {}).filter(([k]) => !['nama', 'nomor', 'keterangan'].includes(k))
        ),
      }));
      textareaEl.value = formatMappedRecordsAsCsv(mappedForCsv);
      onAfter?.();
      showToast(
        `${validRows.length} nomor WA aktif dipertahankan (${removedCount} nomor tidak terdaftar dihapus).`,
        validRows.length > 0 ? 'success' : 'warn'
      );
    } catch (err) {
      showToast(`Gagal menyaring nomor WA: ${err.message}`, 'error');
    } finally {
      if (btnEl) btnEl.disabled = false;
    }
  };

  byId('bulkCsvFile')?.addEventListener('change', (e) => {
    loadSpreadsheetIntoTextarea(e.target, byId('bulkRecipientsInput'), () => {
      renderBulkPreview();
      bulkDraftCtrl.clear();
    }, { label: 'broadcast' });
  });
  byId('btnFilterBulkWaNumbers')?.addEventListener('click', () => {
    filterUnregisteredFromCsvTextarea({
      textareaEl: byId('bulkRecipientsInput'),
      sessionSelectEl: byId('bulkSessionSelect'),
      btnEl: byId('btnFilterBulkWaNumbers'),
      onAfter: renderBulkPreview,
    });
  });
  byId('btnDownloadBulkCsvSample')?.addEventListener('click', () => {
    const csvContent = '\uFEFFnomor,nama,poli,jam\n6281234567890,Budi Santoso,Poli Anak,08:30\n6285200001122,Siti Aminah,Poli Penyakit Dalam,09:15\n';
    downloadCsvSampleFile('contoh-broadcast-wa.csv', csvContent);
  });

  const debouncedBulkPreview = debounce(renderBulkPreview, 200);
  byId('bulkRecipientsInput')?.addEventListener('input', debouncedBulkPreview);
  byId('bulkMessageBody')?.addEventListener('input', () => {
    if (!syncingBulkTpl && !byId('bulkMessageBody')?.value?.trim()) {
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
    const session_category = byId('bulkSessionCategoryInput')?.value.trim() || '';
    const routing_strategy = byId('bulkRoutingStrategySelect')?.value || '';
    const mode = byId('bulkTargetMode').value;
    const mediaMode = byId('bulkMediaMode').value;
    const richBulkMode = isRichNonTextMode(mediaMode);
    const message = richBulkMode ? '' : byId('bulkMessageBody').value.trim();
    const tpl = getTemplateByIdAny(byId('bulkTemplateSelect').value);
    const feedback = byId('bulkSendFeedback');
    const submitBtn = byId('btnBulkSendSubmit');

    const mediaUrlText = byId('bulkMediaUrl').value.trim();

    if ((!session_id && !session_category) || (!message && mediaMode === 'none')) {
      const msg = 'Pilih akun pengirim atau isi Pool Kategori Akun, lalu isi pesan broadcast.';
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
      ...(session_id ? { session_id } : {}),
      ...(session_category ? { session_category, ...(routing_strategy ? { routing_strategy } : {}) } : {}),
      message,
      template_id: tpl?.id || undefined,
      variants: tpl?.variants || undefined,
      compose: true,
      forceQueue: Boolean(byId('bulkForceQueueCheck')?.checked),
      simulateTyping: byId('bulkSimulateTypingCheck') ? Boolean(byId('bulkSimulateTypingCheck').checked) : true,
      respectQuietHours: byId('bulkRespectQuietHoursCheck') ? Boolean(byId('bulkRespectQuietHoursCheck').checked) : true,
      ...(bulkDelayMs !== undefined ? { delayMs: bulkDelayMs } : {}),
    };
    if (richBulkMode) {
      const richRes = collectRichPayloadForGroup('bulk', mediaMode);
      if (!richRes.ok) {
        return showToast(richRes.error, 'warn');
      }
      Object.assign(payload, richRes.payload);
    } else {
      attachMediaToPayload(payload, mediaMode, mediaUrlText, state.uploadedMedia.bulk, message, state.urlMediaMeta?.bulk);
      if (mediaMode === 'url' || mediaMode === 'file') {
        const flagsRes = collectRichPayloadForGroup('bulk', mediaMode);
        if (flagsRes.ok) Object.assign(payload, flagsRes.payload);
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
      resetRichInputsForGroup('bulk');
      resetMediaUploadSlot(
        'bulk',
        byId('bulkMediaMode'),
        byId('bulkMediaUrl'),
        byId('bulkMediaFile'),
        byId('bulkMediaUrlWrap'),
        byId('bulkMediaFileWrap'),
        byId('bulkMediaPreview')
      );
      bulkDraftCtrl.clear();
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
    if (!syncingCampTpl && !byId('campMessageBody')?.value?.trim()) {
      const campTplSel = byId('campTemplateSelect');
      if (campTplSel && campTplSel.value) {
        campTplSel.value = '';
        window.LiveSelect?.syncSelect(campTplSel);
      }
    }
    debouncedCampCsvPreview();
  });
  byId('campCsvFile')?.addEventListener('change', (e) => {
    loadSpreadsheetIntoTextarea(e.target, byId('campCsvInput'), renderCampCsvPreview, { label: 'campaign' });
  });
  byId('btnFilterCampWaNumbers')?.addEventListener('click', () => {
    filterUnregisteredFromCsvTextarea({
      textareaEl: byId('campCsvInput'),
      sessionSelectEl: byId('campSessionSelect'),
      btnEl: byId('btnFilterCampWaNumbers'),
      onAfter: renderCampCsvPreview,
    });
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
    const campTitle = byId('campTitleInput').value.trim();
    const campScheduledAt = byId('campDateInput').value;
    if (!session_id) {
      byId('campSessionSelect')?.focus();
      return showToast('Pilih akun pengirim campaign terlebih dahulu.', 'warn');
    }
    if (!campTitle) {
      byId('campTitleInput')?.focus();
      return showToast('Judul campaign wajib diisi.', 'warn');
    }
    if (!campScheduledAt) {
      byId('campDateInput')?.focus();
      return showToast('Waktu eksekusi campaign wajib diisi.', 'warn');
    }
    const target_mode = byId('campTargetModeSelect').value;
    const tpl = getTemplateByIdAny(byId('campTemplateSelect').value);
    const existingCamp = editId ? state.campaigns.find((x) => String(x.id) === String(editId)) : null;
    const submitBtn = byId('btnCreateCampaignSubmit');

    const campMode = byId('campMediaMode').value;
    const campRichMode = isRichNonTextMode(campMode);
    const campBody = campRichMode ? '' : byId('campMessageBody').value.trim();
    const campUrlText = byId('campMediaUrl').value.trim();

    if (campMode === 'url' && parseMediaUrlsInput(campUrlText).length === 0) {
      return showToast('Isi minimal 1 URL media campaign atau ubah jenis konten.', 'warn');
    }
    if (campMode === 'file' && (!Array.isArray(state.uploadedMedia.camp) || state.uploadedMedia.camp.length === 0)) {
      return showToast('Unggah minimal 1 file campaign atau ubah jenis konten.', 'warn');
    }
    if (!campRichMode && !campBody && campMode === 'none' && !editId) {
      return showToast('Isi pesan campaign atau pilih konten/lampiran terlebih dahulu.', 'warn');
    }
    const campRichRes = collectRichPayloadForGroup('camp', campMode);
    if (!campRichRes.ok) {
      return showToast(campRichRes.error, 'warn');
    }

    const recurrenceVal = byId('campRecurrenceSelect').value;
    const payload = {
      session_id,
      title: byId('campTitleInput').value.trim() || 'Campaign Terjadwal',
      scheduled_at: byId('campDateInput').value,
      recurrence: recurrenceVal,
      ...(recurrenceVal === 'cron' ? { cron_expression: byId('campCronInput')?.value.trim() || '' } : {}),
      target_mode,
      template_id: tpl?.id || null,
      message_body: campBody,
      variants: tpl ? tpl.variants || [] : existingCamp?.variants || [],
      quiet_hours_respect: byId('campQuietHoursCheck').checked,
      ...(editId ? { send_options: campRichRes.payload } : campRichRes.payload),
    };
    if (!campRichMode) {
      attachMediaToPayload(payload, campMode, campUrlText, state.uploadedMedia.camp, null, state.urlMediaMeta?.camp);
    } else if (editId) {
      payload.clearMedia = true;
    }
    if (
      !campRichMode &&
      editId &&
      byId('campClearMediaCheck')?.checked &&
      campMode === 'none'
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
      campDraftCtrl.clear();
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
  byId('campSessionFilter')?.addEventListener('change', () => loadCampaigns(1));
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

const scheduleCampaignListReload = debounce(() => {
  if (state.authType && state.activeView === 'kirim' && state.activeSendTab === 'bulk') {
    loadCampaigns(state.campaignsPagination?.page || 1);
  }
}, 350);

const scheduleCampaignRunsLiveReload = debounce(() => {
  if (
    state.authType &&
    state.campaignRunsState?.campaignId &&
    !byId('campaignRunsModal')?.classList.contains('hidden')
  ) {
    fetchCampaignRunsPage(state.campaignRunsState.pagination?.page || 1);
  }
}, 400);

const scheduleSchedulesListReload = debounce(() => {
  if (state.authType && state.activeView === 'kirim' && state.activeSendTab === 'schedule') {
    loadSchedules(state.schedulesPagination?.page || 1);
  }
}, 350);

export function handleCampaignUpdated(payload) {
  if (!payload || !payload.id) return;
  const targetId = Number(payload.id);
  const curList = Array.isArray(state.campaigns) ? state.campaigns : [];
  const idx = curList.findIndex((c) => Number(c.id) === targetId);
  let patched = false;

  if (payload.action === 'deleted') {
    if (idx >= 0) {
      state.campaigns = curList.filter((c) => Number(c.id) !== targetId);
      if (state.campaignsPagination) {
        state.campaignsPagination.total = Math.max(0, Number(state.campaignsPagination.total || 0) - 1);
      }
      patched = true;
    }
  } else if (idx >= 0) {
    state.campaigns = curList.map((c, i) => (i === idx ? { ...c, ...payload } : c));
    patched = true;
  }

  if (
    state.campaignRunsState?.campaignId &&
    Number(state.campaignRunsState.campaignId) === targetId &&
    !byId('campaignRunsModal')?.classList.contains('hidden')
  ) {
    state.campaignRunsState.campaign = {
      ...(state.campaignRunsState.campaign || {}),
      ...payload,
    };
    renderCampaignRunsList();
    if (['progress', 'completed', 'failed', 'started'].includes(payload.action) || payload.last_run_id) {
      scheduleCampaignRunsLiveReload();
    }
  }

  if (state.activeView === 'kirim' && state.activeSendTab === 'bulk') {
    if (patched) {
      renderCampaigns();
    } else {
      scheduleCampaignListReload();
    }
  } else {
    state.dirty.campaigns = true;
  }
}

export function handleScheduleUpdated(payload) {
  if (!payload || !payload.id) return;
  const targetId = Number(payload.id);
  const curList = Array.isArray(state.schedules) ? state.schedules : [];
  const idx = curList.findIndex((s) => Number(s.id) === targetId);
  let patched = false;

  if (payload.action === 'deleted') {
    if (idx >= 0) {
      state.schedules = curList.filter((s) => Number(s.id) !== targetId);
      if (state.schedulesPagination) {
        state.schedulesPagination.total = Math.max(0, Number(state.schedulesPagination.total || 0) - 1);
      }
      patched = true;
    }
  } else if (idx >= 0) {
    state.schedules = curList.map((s, i) => (i === idx ? { ...s, ...payload } : s));
    patched = true;
  }

  if (state.activeView === 'kirim' && state.activeSendTab === 'schedule') {
    if (patched) {
      renderSchedules();
    } else {
      scheduleSchedulesListReload();
    }
  } else {
    state.dirty.schedules = true;
  }
}
