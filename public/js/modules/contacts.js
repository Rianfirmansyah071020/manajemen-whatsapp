import { state } from './state.js';
import {
  animatePanelEntrance,
  byId,
  createRequestTracker,
  initPaginationBar,
  openConfirmModal,
  openModal,
  refreshIcons,
  setTabActive,
  showToast,
  syncPaginationBar,
} from './ui.js';
import { apiFetch, copyToClipboard, downloadAuthorizedFile } from './api.js';
import { applySinglePickedTarget, loadBulkTagsForSession, loadCampaignSessionTargets } from './messaging.js';
import { switchView, syncDashboardHash } from './router.js';
import { parseTabularFile, openColumnMapperModal, applyColumnMappingToRecords } from './tabularImport.js';

const { debounce, escapeHtml, promptDialogValue } = window.GwUtils;

const contactsTracker = createRequestTracker();
const groupsTracker = createRequestTracker();
const blockedTracker = createRequestTracker();
let pendingContactTabularImport = null;
let lastInvalidImportCsv = '';

export function switchKontakEditorSubtab(tab) {
  state.activeKontakEditorSubtab = tab === 'import' ? 'import' : 'manual';
  const isImport = state.activeKontakEditorSubtab === 'import';
  const manualTab = byId('tabContactEditorManual');
  const importTab = byId('tabContactEditorImport');
  if (manualTab && importTab) setTabActive([manualTab, importTab], (b) => (isImport ? b === importTab : b === manualTab));
  const formEl = byId('contactForm');
  const importEl = byId('contactImportForm');
  const formWasHidden = formEl?.classList.contains('hidden');
  const importWasHidden = importEl?.classList.contains('hidden');
  formEl?.classList.toggle('hidden', isImport);
  importEl?.classList.toggle('hidden', !isImport);
  if (!isImport && formWasHidden) animatePanelEntrance(formEl);
  if (isImport && importWasHidden) animatePanelEntrance(importEl);
}

export function resetContactForm() {
  byId('contactFormId').value = '';
  byId('contactFormTitle').textContent = 'Tambah / Ubah Kontak';
  byId('contactPhoneInput').value = '';
  byId('contactNameInput').value = '';
  byId('contactCustomFieldsInput').value = '';
  if (byId('contactNotesInput')) byId('contactNotesInput').value = '';
  byId('contactOptOutCheck').checked = false;
  document.querySelectorAll('.contact-tag-check').forEach((cb) => {
    cb.checked = false;
  });
}

function updateContactSelectionToolbar() {
  const visibleIds = state.contacts.map((c) => Number(c.id));
  const selectedCount = state.selectedContactIds.size;
  const hasTagSelected = Boolean(byId('bulkContactTagSelect').value);
  byId('selectedContactsCount').textContent = String(selectedCount);
  byId('btnBulkDeleteContacts').disabled = selectedCount === 0;
  byId('btnBulkAddTag').disabled = selectedCount === 0 || !hasTagSelected;
  if (byId('btnBulkRemoveTag')) {
    byId('btnBulkRemoveTag').disabled = selectedCount === 0 || !hasTagSelected;
  }
  byId('btnBulkOptOut').disabled = selectedCount === 0;
  byId('btnBulkOptIn').disabled = selectedCount === 0;
  byId('btnDeleteAllContacts').disabled = (state.contactsPagination.total || 0) === 0;
  byId('checkSelectAllContacts').checked =
    visibleIds.length > 0 && visibleIds.every((id) => state.selectedContactIds.has(id));
  const selectionBar = byId('contactsSelectionBar');
  if (selectionBar) {
    selectionBar.classList.toggle('border-[var(--brand-primary)]', selectedCount > 0);
    selectionBar.classList.toggle('bg-[var(--brand-surface)]', selectedCount > 0);
  }
}

function safeHexColor(raw, fallback = '#0f766e') {
  const s = String(raw || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s : fallback;
}

function renderContactTags() {
  const tagFilter = byId('contactTagFilter');
  const prevFilter = tagFilter.value;
  tagFilter.innerHTML =
    '<option value="">Semua Tag</option>' +
    state.contactTags
      .map((t) => `<option value="${t.id}">${escapeHtml(t.name)} (${t.contact_count || 0})</option>`)
      .join('');
  if (state.contactTags.some((t) => String(t.id) === prevFilter)) {
    tagFilter.value = prevFilter;
  }

  const importTagSel = byId('contactImportTagIdSelect');
  if (importTagSel) {
    const prevImp = importTagSel.value;
    importTagSel.innerHTML =
      '<option value="">Gunakan nama tag baru / kosong...</option>' +
      state.contactTags.map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`).join('');
    if (state.contactTags.some((t) => String(t.id) === prevImp)) importTagSel.value = prevImp;
  }

  byId('contactTagsList').innerHTML =
    state.contactTags.length === 0
      ? '<p class="text-xs app-text-muted">Belum ada tag segmen pada akun ini.</p>'
      : state.contactTags
          .map((t) => {
            const swatch = safeHexColor(t.color);
            return `
              <span class="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-0.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-xs font-medium app-text-primary shadow-xs">
                <span class="w-2.5 h-2.5 rounded-full shrink-0 border border-black/15" style="background-color: ${swatch}" aria-hidden="true"></span>
                <span>${escapeHtml(t.name)} <span class="font-mono text-[11px] app-text-muted tabular-nums">(${t.contact_count || 0})</span></span>
                <button type="button" data-edit-tag="${t.id}" data-tag-name="${escapeHtml(t.name)}" data-tag-color="${swatch}" aria-label="Ubah nama tag ${escapeHtml(t.name)}" title="Ubah nama tag" class="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] inline-flex items-center justify-center rounded-md app-text-secondary hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] transition-colors">
                  <i data-lucide="pencil" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>
                <button type="button" data-del-tag="${t.id}" aria-label="Hapus tag ${escapeHtml(t.name)}" title="Hapus tag" class="min-h-[44px] min-w-[44px] sm:min-h-[34px] sm:min-w-[34px] -mr-0.5 inline-flex items-center justify-center rounded-md text-[var(--danger-text)] hover:bg-[var(--danger-surface)] transition-colors">
                  <i data-lucide="x" class="w-3.5 h-3.5" aria-hidden="true"></i>
                </button>
              </span>
            `;
          })
          .join('');

  byId('contactTagCheckboxes').innerHTML =
    state.contactTags.length === 0
      ? '<span class="app-text-muted">Buat tag di atas untuk mengelompokkan kontak.</span>'
      : state.contactTags
          .map((t) => {
            const swatch = safeHexColor(t.color);
            return `
              <label class="min-h-[44px] inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] cursor-pointer">
                <input type="checkbox" value="${t.id}" class="contact-tag-check app-checkbox w-4 h-4" />
                <span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${swatch}" aria-hidden="true"></span>
                <span>${escapeHtml(t.name)}</span>
              </label>
            `;
          })
          .join('');

  const bulkTagSel = byId('bulkContactTagSelect');
  const prevBulkTag = bulkTagSel.value;
  bulkTagSel.innerHTML =
    '<option value="">Pilih Tag untuk Terpilih...</option>' +
    state.contactTags.map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`).join('');
  if (state.contactTags.some((t) => String(t.id) === prevBulkTag)) {
    bulkTagSel.value = prevBulkTag;
  }
  updateContactSelectionToolbar();
  refreshIcons(byId('contactTagsList') || document);
}

function renderContactsDirectory() {
  const p = state.contactsPagination;
  syncPaginationBar(byId('contactsPaginationBar'), p, state.contacts.length, 'kontak');

  const topLabel = byId('contactsTotalLabel');
  if (topLabel) {
    if (p.total === 0) {
      topLabel.textContent = '0 kontak tersimpan';
    } else {
      const start = (p.page - 1) * p.limit + 1;
      const end = start + Math.max(0, state.contacts.length - 1);
      topLabel.textContent = `Menampilkan ${start}-${end} dari ${p.total} kontak tersimpan`;
    }
  }

  const container = byId('contactsListContainer');
  if (!container) return;
  if (state.contacts.length === 0) {
    state.selectedContactIds.clear();
    updateContactSelectionToolbar();
    container.innerHTML =
      '<p class="text-xs app-text-muted py-8 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada kontak sesuai filter. Tambah manual, impor CSV, atau klik Sinkron Kontak WA.</p>';
    return;
  }

  const rowsHtml = state.contacts
    .map((c) => {
      const cfEntries = Object.entries(c.custom_fields || {});
      const checked = state.selectedContactIds.has(Number(c.id)) ? 'checked' : '';
      const tagBadges =
        c.tags && c.tags.length > 0
          ? c.tags
              .map((t) => {
                const swatch = safeHexColor(t.color);
                return `<span class="app-badge app-badge-neutral text-[11px] inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full shrink-0" style="background-color: ${swatch}" aria-hidden="true"></span>${escapeHtml(t.name)}</span>`;
              })
              .join(' ')
          : '<span class="app-text-muted">-</span>';
      const attrSummary =
        cfEntries.length > 0
          ? `<span class="font-mono text-[11px] app-text-muted break-words">${cfEntries.map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`).join(' | ')}</span>`
          : '<span class="app-text-muted">-</span>';

      return `
        <tr>
          <td class="w-10">
            <label class="min-h-[44px] sm:min-h-[36px] min-w-[44px] sm:min-w-[36px] flex items-center justify-center cursor-pointer">
              <input type="checkbox" class="contact-row-check app-checkbox" data-contact-check="${c.id}" aria-label="Pilih kontak ${escapeHtml(c.name || c.phone_number)}" ${checked} />
            </label>
          </td>
          <td class="min-w-[140px]">
            <div class="flex items-start gap-2">
              <span class="w-8 h-8 rounded-full bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center font-mono font-bold text-xs app-text-primary shrink-0" aria-hidden="true">${escapeHtml(String(c.name || c.phone_number || '?').trim().charAt(0).toUpperCase() || '?')}</span>
              <div class="min-w-0">
                <div class="font-bold app-text-primary break-words">${escapeHtml(c.name || 'Tanpa Nama')}</div>
                <div class="font-mono text-[11px] app-text-muted tabular-nums">${escapeHtml(c.phone_number)}</div>
                ${c.last_messaged_at ? `<div class="text-[11px] font-mono app-text-muted">Pesan terakhir: ${escapeHtml(window.GwUtils.formatTime(c.last_messaged_at))}</div>` : ''}
                ${c.notes ? `<div class="text-[11px] app-text-secondary break-words mt-0.5">${escapeHtml(c.notes)}</div>` : ''}
              </div>
            </div>
          </td>
          <td>
            <div class="flex flex-wrap gap-1">${tagBadges}</div>
          </td>
          <td class="max-w-[170px]">${attrSummary}</td>
          <td class="whitespace-nowrap">
            ${
              c.is_opted_out
                ? '<span class="app-badge app-badge-danger">Opt-Out</span>'
                : '<span class="app-badge app-badge-emerald">Aktif</span>'
            }
          </td>
          <td class="whitespace-nowrap">
            <div class="flex items-center gap-1.5">
              <button type="button" data-contact-edit="${c.id}" class="app-btn app-btn-xs app-btn-secondary">Ubah</button>
              <button type="button" data-contact-del="${c.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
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
            <th class="w-10">Pilih</th>
            <th>Nama &amp; Nomor</th>
            <th>Tag Segmen</th>
            <th>Atribut Custom</th>
            <th>Status</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  updateContactSelectionToolbar();
  refreshIcons(container);
}

function updateGroupSelectionToolbar() {
  const visible = state.syncedGroups;
  const p = state.groupsPagination;
  const selectedCount = state.selectedGroupJidsManage.size;
  byId('syncedGroupsTabCount').textContent = String(p.total ?? visible.length);
  byId('selectedGroupsCount').textContent = String(selectedCount);
  byId('btnBulkDeleteGroups').disabled = selectedCount === 0;
  byId('btnDeleteAllGroups').disabled = (p.total ?? visible.length) === 0;
  byId('checkSelectAllGroups').checked =
    visible.length > 0 && visible.every((g) => state.selectedGroupJidsManage.has(g.id));
}

export function renderSyncedGroupsDirectory() {
  const list = state.syncedGroups;
  const p = state.groupsPagination;
  syncPaginationBar(byId('groupsPaginationBar'), p, list.length, 'grup WA');

  const topLabel = byId('syncedGroupsTotalLabel');
  if (topLabel) {
    if ((p.total || 0) === 0) {
      topLabel.textContent = '0 grup WhatsApp tersinkron';
    } else {
      const start = (p.page - 1) * p.limit + 1;
      const end = start + Math.max(0, list.length - 1);
      topLabel.textContent = `Menampilkan ${start}-${end} dari ${p.total} grup WhatsApp tersinkron`;
    }
  }

  const container = byId('syncedGroupsListContainer');
  if (!container) return;
  if (list.length === 0) {
    state.selectedGroupJidsManage.clear();
    updateGroupSelectionToolbar();
    container.innerHTML =
      '<p class="text-xs app-text-muted py-8 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada grup WhatsApp tersinkron untuk filter ini. Hubungkan akun WA lalu klik Sinkron Grup WA.</p>';
    return;
  }

  const rowsHtml = list
    .map((g) => {
      const checked = state.selectedGroupJidsManage.has(g.id) ? 'checked' : '';
      return `
        <tr>
          <td class="w-10">
            <label class="min-h-[44px] sm:min-h-[36px] min-w-[44px] sm:min-w-[36px] flex items-center justify-center cursor-pointer">
              <input type="checkbox" class="group-manage-check app-checkbox" data-manage-group-check="${escapeHtml(g.id)}" aria-label="Pilih grup ${escapeHtml(g.name || g.id)}" ${checked} />
            </label>
          </td>
          <td class="min-w-[180px]">
            <div class="flex items-center gap-2.5">
              <span class="w-8 h-8 rounded-full bg-[var(--brand-surface)] text-[var(--brand-surface-text)] border border-[var(--border-subtle)] flex items-center justify-center shrink-0" aria-hidden="true">
                <i data-lucide="users" class="w-4 h-4"></i>
              </span>
              <span class="font-bold app-text-primary break-words">${escapeHtml(g.name || 'Grup WhatsApp')}</span>
            </div>
          </td>
          <td class="font-mono text-[11px] app-text-muted break-all">${escapeHtml(g.id)}</td>
          <td class="whitespace-nowrap">
            <span class="app-badge app-badge-emerald tabular-nums">${Number(g.participantCount || 0)} anggota</span>
          </td>
          <td class="whitespace-nowrap">
            <div class="flex flex-wrap items-center gap-1.5">
              <button type="button" data-manage-group-copy="${escapeHtml(g.id)}" class="app-btn app-btn-xs app-btn-secondary">Salin ID</button>
              <button type="button" data-manage-group-send="${escapeHtml(g.id)}" data-manage-group-name="${escapeHtml(g.name || 'Grup WhatsApp')}" class="app-btn app-btn-xs app-btn-primary">Kirim</button>
              <button type="button" data-manage-group-del="${escapeHtml(g.id)}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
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
            <th class="w-10">Pilih</th>
            <th>Nama Grup</th>
            <th>ID Grup (@g.us)</th>
            <th>Anggota</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  refreshIcons(container);
  updateGroupSelectionToolbar();
}

export async function loadSyncedGroupsDirectory(page = 1) {
  const sid = byId('contactsSessionSelect')?.value || state.sessions[0]?.session_id || '';
  if (!sid) {
    state.syncedGroups = [];
    state.groupsPagination = { ...state.groupsPagination, total: 0, page: 1, totalPages: 1 };
    renderSyncedGroupsDirectory();
    return;
  }

  const token = groupsTracker.next();
  const limit = Number(state.groupsPagination.limit) || 25;
  try {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    const q = byId('groupSearchInput')?.value.trim() || '';
    if (q) params.set('q', q);

    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups?${params.toString()}`, {
      signal: groupsTracker.signal(),
    });
    if (!groupsTracker.isLatest(token)) return;
    state.syncedGroups = res.data || [];
    state.groupsPagination = res.pagination || {
      page,
      limit,
      total: state.syncedGroups.length,
      totalPages: 1,
    };
    state.dirty.groups = false;
    state.loadedFlags.groups = true;
    renderSyncedGroupsDirectory();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !groupsTracker.isLatest(token)) return;
    byId('syncedGroupsListContainer').innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

export async function refreshTargetPickersIfSessionMatches(sid) {
  if (state.targetPickers.bulk.sessionId === sid) {
    await loadBulkTagsForSession({ keepSelection: true });
  }
  if (state.targetPickers.camp.sessionId === sid) {
    await loadCampaignSessionTargets({ keepSelection: true });
  }
}

function formatBlockedSourceBadge(source) {
  if (source === 'opt_out_and_wa') return { label: 'Opt-Out + Blokir WA', cls: 'app-badge-amber' };
  if (source === 'whatsapp_block') return { label: 'Blokir WhatsApp', cls: 'app-badge-indigo' };
  if (source === 'opt_out') return { label: 'Opt-Out CRM', cls: 'app-badge-amber' };
  return { label: source || 'opt_out', cls: 'app-badge-amber' };
}

export async function refreshBlockedContactsCount(sid = '') {
  const targetSid = sid || byId('contactsSessionSelect')?.value || state.sessions[0]?.session_id || '';
  const countBadge = byId('blockedContactsTabCount');
  if (!countBadge) return;
  if (!targetSid) {
    countBadge.textContent = '0';
    return;
  }
  const token = blockedTracker.next();
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(targetSid)}/contacts/blocked`, {
      signal: blockedTracker.signal(),
    });
    if (!blockedTracker.isLatest(token)) return;
    const rows = Array.isArray(res.data) ? res.data : [];
    countBadge.textContent = String(rows.length);
  } catch {
    // Aborted or unavailable; keep existing badge text quietly.
  }
}

export function switchKontakSubtab(subtab) {
  const cleanSub = ['groups', 'blocked'].includes(subtab) ? subtab : 'contacts';
  state.activeKontakSubtab = cleanSub;
  if (state.activeView === 'kontak') syncDashboardHash('kontak', state.activeKontakSubtab);
  const contactsPanel = byId('kontakContactsPanel');
  const groupsPanel = byId('kontakGroupsPanel');
  const blockedPanel = byId('kontakBlockedPanel');
  const cWasHidden = contactsPanel?.classList.contains('hidden');
  const gWasHidden = groupsPanel?.classList.contains('hidden');
  const bWasHidden = blockedPanel?.classList.contains('hidden');
  contactsPanel?.classList.toggle('hidden', cleanSub !== 'contacts');
  groupsPanel?.classList.toggle('hidden', cleanSub !== 'groups');
  blockedPanel?.classList.toggle('hidden', cleanSub !== 'blocked');
  if (cleanSub === 'contacts' && cWasHidden) animatePanelEntrance(contactsPanel);
  if (cleanSub === 'groups' && gWasHidden) animatePanelEntrance(groupsPanel);
  if (cleanSub === 'blocked' && bWasHidden) animatePanelEntrance(blockedPanel);
  const tabMain = byId('tabKontakMain');
  const tabGroups = byId('tabKontakGroups');
  const tabBlocked = byId('tabKontakBlocked');
  const activeTabEl = cleanSub === 'groups' ? tabGroups : cleanSub === 'blocked' ? tabBlocked : tabMain;
  setTabActive([tabMain, tabGroups, tabBlocked].filter(Boolean), (b) => b === activeTabEl);
  if (cleanSub === 'contacts' && state.activeView === 'kontak') {
    loadContactsViewData(state.contactsPagination.page || 1);
  }
  if (cleanSub === 'groups') loadSyncedGroupsDirectory(1);
  if (cleanSub === 'blocked') loadBlockedContactsList();
  window.dispatchEvent(new CustomEvent('gw:subtab-changed'));
}

export async function loadBlockedContactsList() {
  const sid = byId('contactsSessionSelect')?.value || state.sessions[0]?.session_id || '';
  const container = byId('blockedContactsListContainer');
  const countBadge = byId('blockedContactsTabCount');
  if (!container) return;
  if (!sid) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Belum ada akun WhatsApp tersedia.</p>';
    if (countBadge) countBadge.textContent = '0';
    return;
  }
  const token = blockedTracker.next();
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/blocked`, {
      signal: blockedTracker.signal(),
    });
    if (!blockedTracker.isLatest(token)) return;
    const rows = Array.isArray(res.data) ? res.data : [];
    state.dirty.blocked = false;
    state.loadedFlags.blocked = true;
    const meta = res.meta || {};
    if (countBadge) countBadge.textContent = String(rows.length);

    const noticeHtml =
      meta.waSynced === false && meta.warning
        ? `<div class="app-subcard px-3.5 py-2.5 flex items-center gap-2 text-xs app-text-secondary">
             <i data-lucide="info" class="w-4 h-4 text-[var(--brand-primary)] shrink-0" aria-hidden="true"></i>
             <span>${escapeHtml(meta.warning)}</span>
           </div>`
        : '';

    if (rows.length === 0) {
      container.innerHTML = `
        ${noticeHtml}
        <p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Tidak ada kontak Opt-Out atau diblokir pada sesi ini.</p>`;
      refreshIcons(container);
      return;
    }

    container.innerHTML = `
      ${noticeHtml}
      <div class="app-table-wrap app-scroll-thin">
        <table class="app-table">
          <thead><tr><th>Nama</th><th>Nomor WA</th><th>Sumber</th><th>Aksi</th></tr></thead>
          <tbody>
            ${rows
              .map((r) => {
                const phone = r.phone_number || r.number || '';
                const contactId = Number.isFinite(Number(r.contact_id))
                  ? Number(r.contact_id)
                  : Number.isFinite(Number(r.id))
                    ? Number(r.id)
                    : 0;
                const badge = formatBlockedSourceBadge(r.source);
                return `<tr>
                  <td class="font-semibold app-text-primary">${escapeHtml(r.name || '-')}</td>
                  <td class="font-mono text-xs">${escapeHtml(phone || r.id || '-')}</td>
                  <td><span class="app-badge ${badge.cls} text-[11px]">${escapeHtml(badge.label)}</span></td>
                  <td><button type="button" data-unblock-contact="${escapeHtml(phone)}" data-contact-id="${contactId}" data-wa-blocked="${r.wa_blocked ? '1' : '0'}" class="app-btn app-btn-xs app-btn-secondary">Aktifkan / Buka Blokir</button></td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>
      </div>`;
    refreshIcons(container);
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !blockedTracker.isLatest(token)) return;
    container.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-4">${escapeHtml(err.message)}</p>`;
  }
}

export async function loadContactsViewData(page = 1) {
  const sid = byId('contactsSessionSelect')?.value || state.sessions[0]?.session_id || '';
  const listEl = byId('contactsListContainer');
  if (!sid) {
    byId('contactTagsList').innerHTML = '<p class="text-xs app-text-muted">Belum ada akun WhatsApp.</p>';
    if (listEl) listEl.innerHTML = '';
    byId('contactsTotalLabel').textContent = 'Belum ada akun WhatsApp tersedia.';
    return;
  }

  const token = contactsTracker.next();
  if (listEl && state.contacts.length === 0) {
    listEl.innerHTML = '<p class="text-xs app-text-muted py-6 text-center">Memuat buku kontak...</p>';
  }

  const limit = Number(state.contactsPagination.limit) || 25;
  const gLimit = Number(state.groupsPagination.limit) || 25;
  try {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    const qVal = byId('contactSearchInput')?.value.trim() || '';
    const tagVal = byId('contactTagFilter')?.value || '';
    const statusVal = byId('contactStatusFilter')?.value ?? '';
    if (qVal) params.set('q', qVal);
    if (tagVal) params.set('tagId', tagVal);
    if (statusVal !== '') params.set('optedOut', statusVal);

    const contactSignal = contactsTracker.signal();
    const [tagsRes, contactsRes, groupsRes] = await Promise.all([
      apiFetch(`/api/sessions/${encodeURIComponent(sid)}/tags`, { signal: contactSignal }),
      apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts?${params.toString()}`, { signal: contactSignal }),
      apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups?page=1&limit=${gLimit}`, { signal: contactSignal }).catch(() => ({ data: [] })),
    ]);
    if (!contactsTracker.isLatest(token)) return;

    state.contactTags = tagsRes.data || [];
    state.dirty.contacts = false;
    state.loadedFlags.contacts = true;
    state.contacts = contactsRes.data || [];
    state.contactsPagination = contactsRes.pagination || { total: state.contacts.length, page, limit, totalPages: 1 };
    state.syncedGroups = groupsRes.data || [];
    state.groupsPagination = groupsRes.pagination || {
      total: state.syncedGroups.length,
      page: 1,
      limit: gLimit,
      totalPages: 1,
    };

    renderContactTags();
    renderContactsDirectory();
    renderSyncedGroupsDirectory();
    if (state.activeKontakSubtab !== 'blocked') {
      refreshBlockedContactsCount(sid);
    }
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !contactsTracker.isLatest(token)) return;
    if (listEl) listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-4">${escapeHtml(err.message)}</p>`;
  }
}

export function bindContactEvents() {
  initPaginationBar(byId('contactsPaginationBar'), {
    idPrefix: 'contacts',
    defaultLimit: state.contactsPagination.limit,
    ariaLabel: 'Navigasi halaman kontak',
    onPageChange: (page) => loadContactsViewData(page),
    onLimitChange: (limit) => {
      state.contactsPagination.limit = limit;
      loadContactsViewData(1);
    },
  });

  initPaginationBar(byId('groupsPaginationBar'), {
    idPrefix: 'groups',
    defaultLimit: state.groupsPagination.limit,
    ariaLabel: 'Navigasi halaman grup WhatsApp',
    onPageChange: (page) => loadSyncedGroupsDirectory(page),
    onLimitChange: (limit) => {
      state.groupsPagination.limit = limit;
      loadSyncedGroupsDirectory(1);
    },
  });

  byId('tabKontakMain')?.addEventListener('click', () => switchKontakSubtab('contacts'));
  byId('tabKontakGroups')?.addEventListener('click', () => switchKontakSubtab('groups'));
  byId('tabKontakBlocked')?.addEventListener('click', () => switchKontakSubtab('blocked'));
  byId('btnRefreshBlockedContacts')?.addEventListener('click', loadBlockedContactsList);
  byId('blockedContactsListContainer')?.addEventListener('click', async (e) => {
    const unblockBtn = e.target.closest('button[data-unblock-contact]');
    if (!unblockBtn) return;
    const sid = byId('contactsSessionSelect')?.value;
    const peer = unblockBtn.dataset.unblockContact;
    const contactId = Number(unblockBtn.dataset.contactId || 0);
    const waBlocked = unblockBtn.dataset.waBlocked === '1';
    if (!sid || !peer) return;
    unblockBtn.disabled = true;
    try {
      let waErr = null;
      if (contactId > 0) {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/${contactId}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_opted_out: false }),
        });
        if (waBlocked) {
          try {
            await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/block`, {
              method: 'POST',
              body: JSON.stringify({ peer, block: false }),
            });
          } catch (err) {
            waErr = err;
          }
        }
      } else {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/block`, {
          method: 'POST',
          body: JSON.stringify({ peer, block: false }),
        });
      }
      if (waErr) {
        showToast(`Status Opt-Out kontak ${peer} dibuka, namun blokir WhatsApp gagal dilepas: ${waErr.message}`, 'warn');
      } else {
        showToast(`Kontak ${peer} diaktifkan kembali`, 'success');
      }
      await loadBlockedContactsList();
      await loadContactsViewData(state.contactsPagination.page);
    } catch (err) {
      showToast(err.message, 'error');
      unblockBtn.disabled = false;
    }
  });
  byId('tabContactEditorManual')?.addEventListener('click', () => switchKontakEditorSubtab('manual'));
  byId('tabContactEditorImport')?.addEventListener('click', () => switchKontakEditorSubtab('import'));

  byId('contactsSessionSelect')?.addEventListener('change', () => {
    state.selectedContactIds.clear();
    state.selectedGroupJidsManage.clear();
    resetContactForm();
    loadContactsViewData(1);
    if (state.activeKontakSubtab === 'blocked') loadBlockedContactsList();
  });

  byId('btnSyncWaContacts')?.addEventListener('click', async () => {
    const btn = byId('btnSyncWaContacts');
    const sid = byId('contactsSessionSelect').value;
    if (!sid) return showToast('Pilih akun WhatsApp terlebih dahulu', 'warn');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/sync`, { method: 'POST' });
      showToast(`Sinkronisasi ${res.data.syncedCount} kontak WhatsApp selesai`, 'success');
      await loadContactsViewData(1);
      await refreshTargetPickersIfSessionMatches(sid);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnSyncWaGroups')?.addEventListener('click', async () => {
    const btn = byId('btnSyncWaGroups');
    const sid = byId('contactsSessionSelect').value;
    if (!sid) return showToast('Pilih akun WhatsApp terlebih dahulu', 'warn');
    btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/sync`, { method: 'POST' });
      showToast(`Sinkronisasi ${res.data.syncedCount} grup WA selesai`, 'success');
      await loadSyncedGroupsDirectory(1);
      await refreshTargetPickersIfSessionMatches(sid);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  const debouncedGroupSearch = debounce(() => loadSyncedGroupsDirectory(1), 300);
  byId('groupSearchInput')?.addEventListener('input', debouncedGroupSearch);
  byId('btnRefreshSyncedGroups')?.addEventListener('click', () => loadSyncedGroupsDirectory(1));

  byId('checkSelectAllGroups')?.addEventListener('change', (e) => {
    const check = e.target.checked;
    for (const g of state.syncedGroups) {
      if (check) state.selectedGroupJidsManage.add(g.id);
      else state.selectedGroupJidsManage.delete(g.id);
    }
    document.querySelectorAll('.group-manage-check').forEach((cb) => {
      cb.checked = check;
    });
    updateGroupSelectionToolbar();
  });

  byId('syncedGroupsListContainer')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-manage-group-check]');
    if (!cb) return;
    const jid = cb.dataset.manageGroupCheck;
    if (cb.checked) state.selectedGroupJidsManage.add(jid);
    else state.selectedGroupJidsManage.delete(jid);
    updateGroupSelectionToolbar();
  });

  byId('syncedGroupsListContainer')?.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('button[data-manage-group-copy]');
    if (copyBtn) {
      copyToClipboard(copyBtn.dataset.manageGroupCopy, 'ID Grup WA');
      return;
    }
    const sendBtn = e.target.closest('button[data-manage-group-send]');
    if (sendBtn) {
      const sid = byId('contactsSessionSelect')?.value || '';
      const singleSess = byId('singleSessionSelect');
      if (sid && singleSess) {
        const hasConnectedOpt = Array.from(singleSess.options).some((o) => o.value === sid);
        if (hasConnectedOpt) {
          singleSess.value = sid;
          window.LiveSelect?.syncSelect(singleSess);
        } else {
          showToast('Sesi ini sedang tidak terhubung untuk mengirim pesan', 'warn');
          return;
        }
      }
      switchView('kirim', 'single');
      applySinglePickedTarget({
        kind: 'group',
        target: sendBtn.dataset.manageGroupSend,
        name: sendBtn.dataset.manageGroupName || sendBtn.dataset.manageGroupSend,
      });
      return;
    }
    const delBtn = e.target.closest('button[data-manage-group-del]');
    if (!delBtn) return;
    const sid = byId('contactsSessionSelect').value;
    const jid = delBtn.dataset.manageGroupDel;
    if (!sid || !jid) return;
    openConfirmModal(
      'Hapus Grup Tersinkron',
      `Hapus grup "${jid}" dari daftar tersinkron akun "${sid}"?`,
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/${encodeURIComponent(jid)}`, {
            method: 'DELETE',
          });
          state.selectedGroupJidsManage.delete(jid);
          showToast('Grup dihapus dari daftar tersinkron', 'success');
          await loadSyncedGroupsDirectory(state.groupsPagination.page);
          await refreshTargetPickersIfSessionMatches(sid);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnBulkDeleteGroups')?.addEventListener('click', () => {
    const sid = byId('contactsSessionSelect').value;
    const jids = Array.from(state.selectedGroupJidsManage);
    if (!sid || jids.length === 0) return;
    openConfirmModal(
      'Hapus Grup Terpilih',
      `Hapus ${jids.length} grup tersinkron yang dipilih dari akun "${sid}"?`,
      async () => {
        try {
          const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/bulk-delete`, {
            method: 'POST',
            body: JSON.stringify({ groupJids: jids }),
          });
          state.selectedGroupJidsManage.clear();
          showToast(`${res.data.deletedCount} grup dihapus`, 'success');
          await loadSyncedGroupsDirectory(1);
          await refreshTargetPickersIfSessionMatches(sid);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnDeleteAllGroups')?.addEventListener('click', () => {
    const sid = byId('contactsSessionSelect').value;
    const q = byId('groupSearchInput').value.trim();
    const totalCount = state.groupsPagination.total || state.syncedGroups.length;
    if (!sid || totalCount === 0) return;
    const msg = q
      ? `Hapus semua (${totalCount}) grup tersinkron yang cocok dengan filter "${q}" pada akun "${sid}"?`
      : `Hapus SELURUH (${totalCount}) grup WhatsApp tersinkron pada akun "${sid}"? Anda dapat klik Sinkron Grup WA lagi kapan saja.`;
    openConfirmModal('Hapus Semua Grup Tersinkron', msg, async () => {
      try {
        const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups/bulk-delete`, {
          method: 'POST',
          body: JSON.stringify({ all: true, q: q || undefined }),
        });
        state.selectedGroupJidsManage.clear();
        showToast(`${res.data.deletedCount} grup berhasil dihapus`, 'success');
        await loadSyncedGroupsDirectory(1);
        await refreshTargetPickersIfSessionMatches(sid);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  byId('contactTagForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('contactsSessionSelect').value;
    const input = byId('contactTagNameInput');
    const colorInput = byId('contactTagColorInput');
    if (!sid) return showToast('Pilih akun WhatsApp dahulu', 'warn');
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/tags`, {
        method: 'POST',
        body: JSON.stringify({
          name: input.value.trim(),
          ...(colorInput?.value ? { color: safeHexColor(colorInput.value) } : {}),
        }),
      });
      input.value = '';
      showToast('Tag segmen ditambahkan', 'success');
      await loadContactsViewData(state.contactsPagination.page);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('contactTagsList')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-edit-tag]');
    if (editBtn) {
      const sid = byId('contactsSessionSelect').value;
      const tagId = editBtn.dataset.editTag;
      const prevName = editBtn.dataset.tagName || '';
      const prevColor = safeHexColor(editBtn.dataset.tagColor || '#0f766e');
      if (!sid || !tagId) return;
      let nextName = '';
      let nextColor = prevColor;
      if (window.Swal && typeof window.Swal.fire === 'function') {
        const res = await window.Swal.fire({
          title: 'Ubah Nama &amp; Warna Tag Segmen',
          html: `
            <div class="space-y-3 text-left text-xs">
              <div>
                <label for="swalTagNameInput" class="app-label">Nama Tag</label>
                <input id="swalTagNameInput" type="text" value="${escapeHtml(prevName)}" class="app-input text-xs" />
              </div>
              <div>
                <label for="swalTagColorInput" class="app-label">Warna Badge</label>
                <input id="swalTagColorInput" type="color" value="${escapeHtml(prevColor)}" class="w-16 h-10 p-1 rounded-lg border border-[var(--border-control)]" />
              </div>
            </div>`,
          showCancelButton: true,
          confirmButtonText: 'Simpan',
          cancelButtonText: 'Batal',
          buttonsStyling: false,
          customClass: {
            popup: 'app-swal-popup',
            title: 'app-swal-title',
            actions: 'app-swal-actions',
            confirmButton: 'app-btn app-btn-primary text-xs',
            cancelButton: 'app-btn app-btn-secondary text-xs',
          },
          preConfirm: () => ({
            name: document.getElementById('swalTagNameInput')?.value.trim() || '',
            color: document.getElementById('swalTagColorInput')?.value || prevColor,
          }),
        });
        if (!res?.isConfirmed) return;
        nextName = res.value?.name || '';
        nextColor = safeHexColor(res.value?.color || prevColor, prevColor);
      } else {
        const prompted = await promptDialogValue({
          title: 'Ubah Nama Tag Segmen',
          inputLabel: 'Nama tag baru',
          inputValue: prevName,
          confirmButtonText: 'Simpan',
        });
        if (prompted === null) return;
        nextName = prompted.trim();
      }
      if (!nextName) return showToast('Nama tag tidak boleh kosong', 'warn');
      try {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/tags/${tagId}`, {
          method: 'PATCH',
          body: JSON.stringify({ name: nextName, color: nextColor }),
        });
        showToast('Tag segmen diperbarui', 'success');
        await loadContactsViewData(state.contactsPagination.page);
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const btn = e.target.closest('button[data-del-tag]');
    if (!btn) return;
    const sid = byId('contactsSessionSelect').value;
    const tagId = btn.dataset.delTag;
    if (!sid || !tagId) return;
    openConfirmModal(
      'Hapus Tag Segmen',
      'Hapus tag segmen ini dari daftar? Data kontak tidak ikut terhapus.',
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/tags/${tagId}`, { method: 'DELETE' });
          showToast('Tag dihapus', 'info');
          await loadContactsViewData(state.contactsPagination.page);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnResetContactForm')?.addEventListener('click', resetContactForm);
  byId('contactForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('contactsSessionSelect').value;
    if (!sid) return showToast('Pilih akun WhatsApp dahulu', 'warn');

    const custom_fields = {};
    for (const pair of String(byId('contactCustomFieldsInput').value || '').split(/[\r\n]+/)) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        const k = pair.slice(0, eqIdx).trim().toLowerCase();
        const v = pair.slice(eqIdx + 1).trim();
        if (k && v) custom_fields[k] = v;
      }
    }
    const tagIds = Array.from(document.querySelectorAll('.contact-tag-check:checked')).map((cb) => Number(cb.value));
    const id = byId('contactFormId').value;
    const payload = {
      phone_number: byId('contactPhoneInput').value.trim(),
      name: byId('contactNameInput').value.trim(),
      notes: byId('contactNotesInput')?.value.trim() || '',
      custom_fields,
      is_opted_out: byId('contactOptOutCheck').checked,
      tagIds,
    };

    const submitBtn = e.submitter || e.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      if (id) {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        showToast('Kontak diperbarui', 'success');
      } else {
        await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('Kontak disimpan', 'success');
      }
      resetContactForm();
      await loadContactsViewData(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  byId('contactImportCsvFile')?.addEventListener('change', async (e) => {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    const badge = byId('contactXlsxBadge');
    try {
      const parsed = await parseTabularFile(file);
      const mapping = await openColumnMapperModal(parsed, { mode: 'contacts' });
      if (!mapping) {
        input.value = '';
        return;
      }
      if (parsed.kind === 'xlsx' && parsed.xlsxBase64) {
        pendingContactTabularImport = {
          xlsxBase64: parsed.xlsxBase64,
          columnMap: mapping,
          fileName: parsed.fileName,
          count: parsed.records?.length || 0,
        };
        const previewLines = applyColumnMappingToRecords((parsed.records || []).slice(0, 20), mapping)
          .map((r) => `${r.phone_number},${r.name},${r.notes}`)
          .join('\n');
        byId('contactImportTextarea').value = `nomor,nama,keterangan\n${previewLines}`;
        if (badge) {
          badge.textContent = `Excel siap: ${parsed.fileName} (${parsed.records?.length || 0} baris via Mapper)`;
          badge.classList.remove('hidden');
        }
        showToast(`File Excel "${parsed.fileName}" dipetakan (${parsed.records?.length || 0} baris)`, 'success');
      } else {
        pendingContactTabularImport = null;
        if (badge) badge.classList.add('hidden');
        const mappedRows = applyColumnMappingToRecords(parsed.records || [], mapping);
        if (mappedRows.length > 0) {
          const escCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
          const customKeys = Array.from(
            new Set(mappedRows.flatMap((r) => Object.keys(r.custom_fields || {})))
          );
          const headerCols = ['nomor', 'nama', 'keterangan', ...customKeys];
          const csvLines = [headerCols.join(',')];
          mappedRows.forEach((r) => {
            csvLines.push(
              [r.phone_number, r.name, r.notes, ...customKeys.map((k) => r.custom_fields?.[k] || '')]
                .map(escCell)
                .join(',')
            );
          });
          byId('contactImportTextarea').value = csvLines.join('\n');
        } else {
          byId('contactImportTextarea').value = String(parsed.rawText || '').trim();
        }
        showToast(`CSV "${parsed.fileName}" dipetakan (${mappedRows.length} baris)`, 'success');
      }
    } catch (err) {
      pendingContactTabularImport = null;
      if (badge) badge.classList.add('hidden');
      showToast(`Gagal membaca file: ${err.message}`, 'error');
    } finally {
      input.value = '';
    }
  });

  byId('contactImportTextarea')?.addEventListener('input', () => {
    if (pendingContactTabularImport) {
      pendingContactTabularImport = null;
      byId('contactXlsxBadge')?.classList.add('hidden');
    }
  });

  byId('btnDownloadContactCsvSample')?.addEventListener('click', () => {
    const sample = '\uFEFFnomor,nama,poli,unit\n081234567890,"Budi Santoso, S.Kep",Poli Anak,Rawat Jalan\n6285200001122,"Siti Aminah",Poli Gigi,Poliklinik\n';
    const blob = new Blob([sample], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'contoh-impor-kontak.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  const downloadInvalidRowsReportCsv = () => {
    if (!lastInvalidImportCsv) return;
    const blob = new Blob([lastInvalidImportCsv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'kontak-baris-gagal.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  byId('contactDryRunResultBox')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-download-invalid-csv]')) {
      downloadInvalidRowsReportCsv();
    }
  });

  byId('btnDryRunContactImport')?.addEventListener('click', async () => {
    const sid = byId('contactsSessionSelect')?.value;
    const csvText = byId('contactImportTextarea')?.value || '';
    const box = byId('contactDryRunResultBox');
    if (!sid) return showToast('Pilih akun WhatsApp dahulu', 'warn');
    if (!pendingContactTabularImport && !csvText.trim()) {
      return showToast('Masukkan data CSV atau pilih file Excel untuk diuji.', 'warn');
    }
    const btn = byId('btnDryRunContactImport');
    if (btn) btn.disabled = true;
    try {
      const reqPayload = pendingContactTabularImport
        ? {
            xlsxBase64: pendingContactTabularImport.xlsxBase64,
            columnMap: pendingContactTabularImport.columnMap,
          }
        : { csvText };
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/import-dry-run`, {
        method: 'POST',
        body: JSON.stringify(reqPayload),
      });
      const d = res.data || {};
      lastInvalidImportCsv = d.invalidRowsCsv || '';
      if (box) {
        const sampleErrs = Array.isArray(d.invalidRows) && d.invalidRows.length > 0
          ? `<ul class="list-disc pl-4 space-y-0.5 text-[var(--danger-text)]">${d.invalidRows
              .slice(0, 5)
              .map((errItem) => `<li>Baris ${escapeHtml(String(errItem.line || errItem.row || '?'))} (${escapeHtml(errItem.raw || '-')}): ${escapeHtml(errItem.reason || 'Format tidak valid')}</li>`)
              .join('')}</ul>`
          : '';
        const errDownloadBtn = lastInvalidImportCsv
          ? `<button type="button" data-download-invalid-csv="1" class="app-btn app-btn-xs app-btn-secondary mt-1">Unduh CSV Baris Gagal (${Number(d.invalidCount || 0)})</button>`
          : '';
        box.innerHTML =
          `<p class="font-semibold app-text-primary tabular-nums">Dry-Run: ${Number(d.validCount || 0)} valid dari ${Number(d.totalRows || 0)} baris${d.sheetName ? ` (Sheet: ${escapeHtml(d.sheetName)})` : ''}</p>` +
          `<p class="app-text-secondary tabular-nums">Duplikat di file: ${Number(d.duplicateCount || 0)} | Baris dilewati/tidak valid: ${Number(d.invalidCount || 0)}</p>` +
          sampleErrs +
          errDownloadBtn;
        box.classList.remove('hidden');
      }
      showToast('Simulasi dry-run selesai', 'info');
    } catch (err) {
      if (box) box.classList.add('hidden');
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('contactImportForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('contactsSessionSelect').value;
    if (!sid) return showToast('Pilih akun WhatsApp dahulu', 'warn');
    const selectedTagId = byId('contactImportTagIdSelect')?.value || '';
    const customTagName = byId('contactImportTagInput')?.value.trim() || '';
    const submitBtn = e.submitter || e.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const importPayload = {
        ...(pendingContactTabularImport
          ? {
              xlsxBase64: pendingContactTabularImport.xlsxBase64,
              columnMap: pendingContactTabularImport.columnMap,
            }
          : { csvText: byId('contactImportTextarea').value }),
        ...(selectedTagId ? { tagId: Number(selectedTagId) } : {}),
        ...(!selectedTagId && customTagName ? { tagName: customTagName } : {}),
      };
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/import`, {
        method: 'POST',
        body: JSON.stringify(importPayload),
      });
      pendingContactTabularImport = null;
      lastInvalidImportCsv = res.data?.invalidRowsCsv || '';
      byId('contactXlsxBadge')?.classList.add('hidden');
      byId('contactImportTextarea').value = '';
      byId('contactImportTagInput').value = '';
      if (!lastInvalidImportCsv) {
        byId('contactDryRunResultBox')?.classList.add('hidden');
      } else {
        const box = byId('contactDryRunResultBox');
        if (box) {
          box.innerHTML = `<p class="font-semibold app-text-primary">${Number(res.data?.importedCount || 0)} kontak diimpor, ${Number(res.data?.skippedInvalidCount || 0)} baris gagal.</p><button type="button" data-download-invalid-csv="1" class="app-btn app-btn-xs app-btn-secondary mt-1">Unduh CSV Baris Gagal</button>`;
          box.classList.remove('hidden');
        }
      }
      if (byId('contactImportTagIdSelect')) byId('contactImportTagIdSelect').value = '';
      if (byId('contactImportCsvFile')) byId('contactImportCsvFile').value = '';
      showToast(`${res.data.importedCount} kontak diimpor ke akun ${sid}`, 'success');
      await loadContactsViewData(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  const debouncedContactSearch = debounce(() => loadContactsViewData(1), 300);
  byId('contactSearchInput')?.addEventListener('input', debouncedContactSearch);
  byId('contactTagFilter')?.addEventListener('change', () => loadContactsViewData(1));
  byId('contactStatusFilter')?.addEventListener('change', () => loadContactsViewData(1));

  byId('checkSelectAllContacts')?.addEventListener('change', (e) => {
    const check = e.target.checked;
    for (const c of state.contacts) {
      const cid = Number(c.id);
      if (check) state.selectedContactIds.add(cid);
      else state.selectedContactIds.delete(cid);
    }
    document.querySelectorAll('.contact-row-check').forEach((cb) => {
      cb.checked = check;
    });
    updateContactSelectionToolbar();
  });

  byId('contactsListContainer')?.addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-contact-check]');
    if (!cb) return;
    const cid = Number(cb.dataset.contactCheck);
    if (cb.checked) state.selectedContactIds.add(cid);
    else state.selectedContactIds.delete(cid);
    updateContactSelectionToolbar();
  });

  byId('btnBulkDeleteContacts')?.addEventListener('click', () => {
    const sid = byId('contactsSessionSelect').value;
    const ids = Array.from(state.selectedContactIds);
    if (!sid || ids.length === 0) return;

    openConfirmModal(
      'Hapus Kontak Terpilih',
      `Hapus ${ids.length} kontak yang dipilih dari akun "${sid}"? Tindakan ini tidak dapat dibatalkan.`,
      async () => {
        try {
          const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/bulk-delete`, {
            method: 'POST',
            body: JSON.stringify({ contactIds: ids }),
          });
          state.selectedContactIds.clear();
          resetContactForm();
          showToast(`${res.data.deletedCount} kontak dihapus`, 'success');
          await loadContactsViewData(1);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnDeleteAllContacts')?.addEventListener('click', () => {
    const sid = byId('contactsSessionSelect').value;
    const total = state.contactsPagination.total || 0;
    if (!sid || total === 0) return;

    const qVal = byId('contactSearchInput').value.trim();
    const tagVal = byId('contactTagFilter').value;
    const statusVal = byId('contactStatusFilter').value;
    const hasFilter = Boolean(qVal || tagVal || statusVal !== '');
    const msg = hasFilter
      ? `Hapus semua (${total}) kontak sesuai filter aktif pada akun "${sid}"?`
      : `Hapus SELURUH (${total}) kontak pada akun "${sid}"? Akun lain tidak akan terpengaruh.`;

    openConfirmModal('Hapus Semua Kontak', msg, async () => {
      try {
        const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/bulk-delete`, {
          method: 'POST',
          body: JSON.stringify({
            all: true,
            q: qVal || undefined,
            tagId: tagVal || undefined,
            optedOut: statusVal !== '' ? statusVal : undefined,
          }),
        });
        state.selectedContactIds.clear();
        resetContactForm();
        showToast(`${res.data.deletedCount} kontak berhasil dihapus`, 'success');
        await loadContactsViewData(1);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  byId('btnExportContactsCsv')?.addEventListener('click', () => {
    const sid = byId('contactsSessionSelect').value;
    if (!sid) return showToast('Pilih akun WhatsApp dahulu', 'warn');
    const params = new URLSearchParams();
    const qVal = byId('contactSearchInput').value.trim();
    const tagVal = byId('contactTagFilter').value;
    const statusVal = byId('contactStatusFilter').value;
    if (qVal) params.set('q', qVal);
    if (tagVal) params.set('tagId', tagVal);
    if (statusVal !== '') params.set('optedOut', statusVal);
    downloadAuthorizedFile(
      `/api/sessions/${encodeURIComponent(sid)}/contacts/export?${params.toString()}`,
      `contacts-${sid}.csv`
    );
  });

  async function runContactsBulkAction(action, extra = {}, successMsg = 'Aksi massal selesai') {
    const sid = byId('contactsSessionSelect').value;
    const contactIds = Array.from(state.selectedContactIds);
    if (!sid || contactIds.length === 0) return;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/bulk-action`, {
        method: 'POST',
        body: JSON.stringify({ contactIds, action, ...extra }),
      });
      showToast(`${successMsg} (${res.data.affectedCount} kontak)`, 'success');
      await loadContactsViewData(state.contactsPagination.page);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  byId('bulkContactTagSelect')?.addEventListener('change', updateContactSelectionToolbar);
  byId('btnBulkAddTag')?.addEventListener('click', () => {
    const tagId = Number(byId('bulkContactTagSelect').value);
    if (!tagId) return showToast('Pilih tag terlebih dahulu', 'warn');
    runContactsBulkAction('add_tag', { tagId }, 'Tag ditambahkan ke kontak terpilih');
  });
  byId('btnBulkRemoveTag')?.addEventListener('click', () => {
    const tagId = Number(byId('bulkContactTagSelect').value);
    if (!tagId) return showToast('Pilih tag yang ingin dilepas dahulu', 'warn');
    runContactsBulkAction('remove_tag', { tagId }, 'Tag dilepas dari kontak terpilih');
  });
  byId('btnBulkOptOut')?.addEventListener('click', () => {
    runContactsBulkAction('opt_out', {}, 'Kontak ditandai Opt-Out');
  });
  byId('btnBulkOptIn')?.addEventListener('click', () => {
    runContactsBulkAction('opt_in', {}, 'Kontak diaktifkan kembali');
  });

  async function loadDuplicatesModalData() {
    const sid = byId('contactsSessionSelect')?.value;
    const listEl = byId('duplicateContactsList');
    if (!sid || !listEl) return;
    listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Memindai duplikat...</p>';
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/duplicates`);
      const groups = Array.isArray(res.data) ? res.data : [];
      if (groups.length === 0) {
        listEl.innerHTML =
          '<p class="text-xs app-text-muted py-6 text-center rounded-xl border border-dashed border-[var(--border-subtle)]">Tidak ditemukan kontak duplikat (nomor ataupun nama yang sama) pada sesi ini.</p>';
        return;
      }
      listEl.innerHTML = groups
        .map((grp, gIdx) => {
          const rowsHtml = grp.contacts
            .map(
              (c, cIdx) => `
              <label class="flex items-center justify-between gap-2 p-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] cursor-pointer">
                <span class="flex items-center gap-2 min-w-0">
                  <input type="radio" name="dupPrimary_${gIdx}" value="${c.id}" ${cIdx === 0 ? 'checked' : ''} class="app-radio" />
                  <span class="min-w-0">
                    <span class="font-bold app-text-primary">${escapeHtml(c.name || '-')}</span>
                    <span class="font-mono text-[11px] app-text-muted ml-1">(${escapeHtml(c.phone_number)})</span>
                  </span>
                </span>
                <span class="text-[11px] font-mono app-text-muted shrink-0">ID #${c.id}</span>
              </label>`
            )
            .join('');
          const allIds = grp.contacts.map((c) => c.id).join(',');
          return `
            <div class="app-subcard p-3 space-y-2" data-dup-group="${gIdx}">
              <div class="flex items-center justify-between gap-2">
                <span class="app-badge ${grp.matchType === 'phone' ? 'app-badge-amber' : 'app-badge-sky'} text-[11px]">Duplikat ${grp.matchType === 'phone' ? 'Nomor' : 'Nama'}: ${escapeHtml(grp.matchKey)}</span>
                <button type="button" data-merge-group="${gIdx}" data-dup-ids="${allIds}" class="app-btn app-btn-xs app-btn-primary">Gabungkan ke Terpilih</button>
              </div>
              <div class="space-y-1.5">${rowsHtml}</div>
            </div>
          `;
        })
        .join('');
    } catch (err) {
      listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">${escapeHtml(err.message)}</p>`;
    }
  }

  byId('btnFindDuplicateContacts')?.addEventListener('click', () => {
    const sid = byId('contactsSessionSelect')?.value;
    if (!sid) return showToast('Pilih akun WhatsApp terlebih dahulu', 'warn');
    openModal('duplicateContactsModal');
    loadDuplicatesModalData();
  });

  byId('btnRefreshDuplicatesModal')?.addEventListener('click', loadDuplicatesModalData);

  byId('duplicateContactsList')?.addEventListener('click', async (e) => {
    const mergeBtn = e.target.closest('button[data-merge-group]');
    if (!mergeBtn) return;
    const sid = byId('contactsSessionSelect')?.value;
    if (!sid) return;
    const gIdx = mergeBtn.dataset.mergeGroup;
    const container = byId('duplicateContactsList');
    const selectedRadio = container?.querySelector(`input[name="dupPrimary_${gIdx}"]:checked`);
    const primaryId = Number(selectedRadio?.value || 0);
    const allIds = String(mergeBtn.dataset.dupIds || '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    const duplicateIds = allIds.filter((id) => id !== primaryId);
    if (!primaryId || duplicateIds.length === 0) return;
    mergeBtn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/merge`, {
        method: 'POST',
        body: JSON.stringify({ primaryId, duplicateIds }),
      });
      showToast(`Berhasil menggabungkan ${res.data.mergedCount} kontak duplikat`, 'success');
      await loadContactsViewData(state.contactsPagination.page);
      await loadDuplicatesModalData();
    } catch (err) {
      showToast(err.message, 'error');
      mergeBtn.disabled = false;
    }
  });

  byId('contactsListContainer')?.addEventListener('click', async (e) => {
    const sid = byId('contactsSessionSelect').value;
    const editBtn = e.target.closest('button[data-contact-edit]');
    if (editBtn) {
      const c = state.contacts.find((x) => String(x.id) === editBtn.dataset.contactEdit);
      if (c) {
        switchKontakEditorSubtab('manual');
        byId('contactFormId').value = String(c.id);
        byId('contactFormTitle').textContent = `Ubah Kontak (${c.phone_number})`;
        byId('contactPhoneInput').value = c.phone_number;
        byId('contactNameInput').value = c.name || '';
        if (byId('contactNotesInput')) byId('contactNotesInput').value = c.notes || '';
        byId('contactCustomFieldsInput').value = Object.entries(c.custom_fields || {})
          .map(([k, v]) => `${k}=${v}`)
          .join('\n');
        byId('contactOptOutCheck').checked = Boolean(c.is_opted_out);
        const tagSet = new Set((c.tags || []).map((t) => String(t.id)));
        document.querySelectorAll('.contact-tag-check').forEach((cb) => {
          cb.checked = tagSet.has(cb.value);
        });
        byId('contactForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }

    const delBtn = e.target.closest('button[data-contact-del]');
    if (delBtn) {
      const contactId = delBtn.dataset.contactDel;
      openConfirmModal(
        'Hapus Kontak',
        `Hapus kontak ini dari buku kontak akun "${sid}"?`,
        async () => {
          try {
            await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts/${contactId}`, {
              method: 'DELETE',
            });
            state.selectedContactIds.delete(Number(contactId));
            showToast('Kontak dihapus', 'info');
            await loadContactsViewData(state.contactsPagination.page);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });
}

const scheduleGroupsLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'kontak' && state.activeKontakSubtab === 'groups') {
    loadSyncedGroupsDirectory(state.groupsPagination?.page || 1);
  }
}, 350);

const scheduleContactsLiveReload = debounce(() => {
  if (!state.authType || state.activeView !== 'kontak') return;
  const sid = byId('contactsSessionSelect')?.value || state.sessions[0]?.session_id || '';
  if (state.activeKontakSubtab === 'blocked') {
    loadBlockedContactsList();
  } else if (state.activeKontakSubtab !== 'groups') {
    loadContactsViewData(state.contactsPagination?.page || 1);
    if (sid) refreshBlockedContactsCount(sid);
  }
}, 350);

let pendingPickerRefreshSessions = new Set();
const scheduleTargetPickersLiveRefresh = debounce(() => {
  const sids = Array.from(pendingPickerRefreshSessions);
  pendingPickerRefreshSessions.clear();
  sids.forEach((sid) => refreshTargetPickersIfSessionMatches(sid));
}, 400);

export function handleContactsChanged(payload) {
  if (!payload || typeof payload !== 'object') return;
  const kind = payload.kind || 'contact';
  if (kind === 'global_blocklist') return;

  const sid = payload.session_id ? String(payload.session_id) : '';
  const selectedSid = byId('contactsSessionSelect')?.value || state.sessions[0]?.session_id || '';
  const matchesSelectedSid = !sid || !selectedSid || sid === selectedSid;

  if (sid) {
    pendingPickerRefreshSessions.add(sid);
    scheduleTargetPickersLiveRefresh();
  }

  if (kind === 'group') {
    state.dirty.groups = true;
    if (state.activeView === 'kontak' && state.activeKontakSubtab === 'groups' && matchesSelectedSid) {
      scheduleGroupsLiveReload();
    }
    return;
  }

  state.dirty.contacts = true;
  if (kind === 'optout' || ['blocked', 'unblocked', 'updated'].includes(payload.action)) {
    state.dirty.blocked = true;
  }
  if (state.activeView === 'kontak' && matchesSelectedSid) {
    if (state.activeKontakSubtab === 'blocked' && (kind === 'optout' || state.dirty.blocked)) {
      scheduleContactsLiveReload();
    } else if (state.activeKontakSubtab !== 'groups' && state.activeKontakSubtab !== 'blocked') {
      scheduleContactsLiveReload();
    }
  }
}
