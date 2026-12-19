import { state } from './state.js';
import {
  animatePanelEntrance,
  byId,
  closeModal,
  createRequestTracker,
  initPaginationBar,
  openConfirmModal,
  openModal,
  readFilesIntoMediaSlot,
  refreshIcons,
  renderMediaPreviewBox,
  setTabActive,
  showToast,
  syncPaginationBar,
} from './ui.js';
import { apiFetch } from './api.js';
import { isAdminRole, switchView, syncDashboardHash } from './router.js';

const { debounce, escapeHtml, formatTime, parseVariantsInput } = window.GwUtils;

const templatesTracker = createRequestTracker();
const autoRepliesTracker = createRequestTracker();
const tokensTracker = createRequestTracker();

const TOKEN_FORM_PRESETS = {
  spintax: {
    label: 'Salam Unit Pagi',
    category: 'spintax',
    sort_order: 85,
    token_text: '{Halo|Selamat {{sapaan_waktu}}|Assalamualaikum} {{nama|Bapak/Ibu}},',
    var_key: '',
    default_value: '',
    description: 'Contoh variasi salam pembuka alami anti-bot',
  },
  variabel: {
    label: '{{nama_unit}}',
    category: 'identitas',
    sort_order: 95,
    token_text: '{{nama_unit}}',
    var_key: 'nama_unit',
    default_value: 'Unit Layanan Informasi RSUD Pariaman',
    description: 'Nama unit pengirim dengan nilai default otomatis',
  },
  penutup: {
    label: 'Penutup RSUD',
    category: 'penutup',
    sort_order: 155,
    token_text: '\nTerima kasih atas kepercayaan Anda.\n{{footer_rsud}}',
    var_key: '',
    default_value: '',
    description: 'Penutup ramah disertai identitas rumah sakit',
  },
};
const BUILTIN_TOKEN_KEYS = new Set(['sapaan_waktu', 'tanggal_hari_ini', 'hari', 'jam', 'nama_akun', 'session_id']);

export function switchOtomasiSubtab(tab) {
  const valid = ['templates', 'autoreply', 'tokens', 'flows'].includes(tab) ? tab : 'templates';
  state.activeOtomasiSubtab = valid;
  if (state.activeView === 'otomasi') syncDashboardHash('otomasi', state.activeOtomasiSubtab);

  const tabMap = {
    templates: byId('tabOtomasiTemplates'),
    autoreply: byId('tabOtomasiAutoReply'),
    tokens: byId('tabOtomasiTokens'),
    flows: byId('tabOtomasiFlows'),
  };
  const tabs = Object.values(tabMap).filter(Boolean);
  if (tabs.length > 0) setTabActive(tabs, (b) => b === tabMap[valid]);

  const panelMap = {
    templates: byId('otomasiTemplatesPanel'),
    autoreply: byId('otomasiAutoReplyPanel'),
    tokens: byId('otomasiTokensPanel'),
    flows: byId('otomasiFlowsPanel'),
  };
  Object.entries(panelMap).forEach(([key, panel]) => {
    if (!panel) return;
    const show = key === valid;
    const wasHidden = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    if (show && wasHidden) animatePanelEntrance(panel);
  });
  if (state.activeView === 'otomasi') {
    if (valid === 'templates') {
      loadTemplates(state.templatesPagination.page || 1);
    } else if (valid === 'autoreply') {
      loadAutoReplies(state.autoRepliesPagination.page || 1);
      loadSmartSynonyms();
    } else if (valid === 'tokens') {
      loadMessageTokens(state.tokensPagination.page || 1);
      loadMessageTokenOptions();
    } else if (valid === 'flows') {
      loadFlows();
    }
  }
  window.dispatchEvent(new CustomEvent('gw:subtab-changed'));
}

export async function requestBackendVariations(targetBox, { body, variants, variables, session_id }) {
  if (!String(body || '').trim()) {
    showToast('Isi pesan belum ditulis untuk pratinjau variasi', 'warn');
    return;
  }
  targetBox.classList.remove('hidden');
  targetBox.innerHTML = '<p class="app-text-muted">Menghasilkan contoh variasi...</p>';
  try {
    const res = await apiFetch('/api/templates/preview', {
      method: 'POST',
      body: JSON.stringify({ body, variants, variables, session_id, count: 3 }),
    });
    const list = res.data?.previews || [];
    const reqVars = res.data?.requiredVariables || [];
    targetBox.innerHTML =
      `<p class="font-semibold app-text-primary">Contoh 3 Variasi Pesan Alami:</p>` +
      list
        .map(
          (txt, idx) =>
            `<p class="app-subcard p-2.5 break-words"><span class="font-mono font-semibold app-text-primary">#${idx + 1}:</span> <span class="app-text-secondary">${escapeHtml(txt)}</span></p>`
        )
        .join('') +
      (reqVars.length > 0
        ? `<p class="text-[11px] font-mono app-text-muted">Variabel terdeteksi: ${reqVars.map((v) => `{{${escapeHtml(v)}}}`).join(', ')}</p>`
        : '');
  } catch (err) {
    targetBox.innerHTML = `<p class="text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

function buildGroupedTemplateOptionsHtml(source, placeholder) {
  const byCat = new Map();
  for (const t of source || []) {
    const cat = String(t.category || 'Umum').trim() || 'Umum';
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(t);
  }
  const groupsHtml = Array.from(byCat.entries())
    .map(
      ([cat, list]) =>
        `<optgroup label="${escapeHtml(cat)}">${list
          .map(
            (t) =>
              `<option value="${t.id}">${escapeHtml(t.title)}${t.session_id ? ` [${escapeHtml(t.session_id)}]` : ''}</option>`
          )
          .join('')}</optgroup>`
    )
    .join('');
  return `<option value="">${escapeHtml(placeholder)}</option>${groupsHtml}`;
}

export function renderTemplateDropdowns() {
  const source = state.templateOptions.length > 0 ? state.templateOptions : state.templates;
  const opts = buildGroupedTemplateOptionsHtml(source, 'Tulis manual...');
  ['singleTemplateSelect', 'bulkTemplateSelect', 'campTemplateSelect', 'schedTemplateSelect'].forEach((id) => {
    const el = byId(id);
    if (el) {
      const prev = el.value;
      el.innerHTML = opts;
      if (prev && source.some((t) => String(t.id) === prev)) el.value = prev;
      window.LiveSelect?.syncSelect(el);
    }
  });
  const inboxSelect = byId('inboxTemplateSelect');
  if (inboxSelect) {
    const prev = inboxSelect.value;
    inboxSelect.innerHTML = buildGroupedTemplateOptionsHtml(source, 'Sisip template cepat...');
    if (prev && source.some((t) => String(t.id) === prev)) inboxSelect.value = prev;
    window.LiveSelect?.syncSelect(inboxSelect);
  }
}

export function renderMessageTokenScopeDropdowns() {
  const sessionsHtml = (state.sessions || [])
    .map((s) => `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.session_id)})</option>`)
    .join('');

  const formSel = byId('tokenSessionSelect');
  if (formSel) {
    const prev = formSel.value;
    formSel.innerHTML = `<option value="">Semua Akun / Global</option>${sessionsHtml}`;
    if (prev && (state.sessions || []).some((s) => s.session_id === prev)) formSel.value = prev;
    window.LiveSelect?.syncSelect(formSel);
  }

  const filterSel = byId('tokenSessionFilter');
  if (filterSel) {
    const prev = filterSel.value;
    filterSel.innerHTML = `<option value="">Semua Cakupan</option><option value="__global__">Global (Semua Akun)</option>${sessionsHtml}`;
    if (prev === '__global__' || (prev && (state.sessions || []).some((s) => s.session_id === prev))) {
      filterSel.value = prev;
    }
    window.LiveSelect?.syncSelect(filterSel);
  }
}

export function getTokenDefaultVarsMap(sessionId = '') {
  const sid = String(sessionId || '').trim();
  const list = [...(state.messageTokenOptions || [])].sort((a, b) => {
    const aScope = a.session_id ? 1 : 0;
    const bScope = b.session_id ? 1 : 0;
    if (aScope !== bScope) return aScope - bScope;
    return (Number(a.sort_order ?? 100) - Number(b.sort_order ?? 100)) || (Number(a.id) - Number(b.id));
  });
  const map = {};
  for (const t of list) {
    if (!t.var_key || t.default_value === null || t.default_value === undefined || String(t.default_value).trim() === '') {
      continue;
    }
    if (t.session_id && t.session_id !== sid) continue;
    if (!t.session_id && !t.is_shared) continue;
    map[String(t.var_key).trim().toLowerCase()] = String(t.default_value).trim();
  }
  return map;
}

function getTokensForSessionScope(sessionId = '') {
  const sid = String(sessionId || '').trim();
  return (state.messageTokenOptions || [])
    .filter((t) => !t.session_id || (sid && t.session_id === sid))
    .sort((a, b) => (Number(a.sort_order ?? 100) - Number(b.sort_order ?? 100)) || (Number(a.id) - Number(b.id)));
}

function renderSingleTokenChipBar(barId, attrName, sessionId = '') {
  const bar = byId(barId);
  if (!bar) return;
  const items = getTokensForSessionScope(sessionId);
  if (items.length === 0) {
    bar.innerHTML = '<span class="text-[11px] app-text-muted">Belum ada kata kunci tersimpan.</span>';
    return;
  }
  bar.innerHTML = items
    .map((t) => {
      const hint = [t.description, t.default_value ? `Default: ${t.default_value}` : ''].filter(Boolean).join(' | ');
      return `<button type="button" ${attrName}="${escapeHtml(t.token_text)}" title="${escapeHtml(hint || t.token_text)}" class="app-token-chip">+ ${escapeHtml(t.label)}</button>`;
    })
    .join('');
}

export function renderTokenChipBars() {
  renderSingleTokenChipBar('templateTokensChipBar', 'data-insert-token', byId('templateSessionSelect')?.value || '');
  renderSingleTokenChipBar('arTokensChipBar', 'data-insert-ar-token', byId('arSessionSelect')?.value || '');
  renderSingleTokenChipBar('singleTokensChipBar', 'data-insert-single-token', byId('singleSessionSelect')?.value || '');
  renderSingleTokenChipBar('bulkTokensChipBar', 'data-insert-bulk-token', byId('bulkSessionSelect')?.value || '');
  renderSingleTokenChipBar('campTokensChipBar', 'data-insert-camp-token', byId('campSessionSelect')?.value || '');
  renderSingleTokenChipBar('schedTokensChipBar', 'data-insert-sched-token', byId('schedSessionSelect')?.value || '');
}

let inflightTokenOptionsPromise = null;

export async function loadMessageTokenOptions({ force = false } = {}) {
  if (!force && inflightTokenOptionsPromise) {
    return inflightTokenOptionsPromise;
  }
  const run = (async () => {
    try {
      const res = await apiFetch('/api/message-tokens?page=1&limit=200', {
        cacheTtlMs: 2500,
        skipCache: Boolean(force),
      });
      state.messageTokenOptions = res.data || [];
      state.dirty.tokenOptions = false;
      state.loadedFlags.tokenOptions = true;
      renderTokenChipBars();
      if (byId('singleMessageBody')?.value?.trim()) {
        byId('singleMessageBody').dispatchEvent(new Event('input', { bubbles: true }));
      }
    } catch {}
  })();
  inflightTokenOptionsPromise = run;
  try {
    return await run;
  } finally {
    if (inflightTokenOptionsPromise === run) {
      inflightTokenOptionsPromise = null;
    }
  }
}

function canEditMessageToken(token) {
  if (!token) return false;
  if (isAdminRole()) return true;
  if (state.authType === 'apikey' && state.role === 'session') {
    return Boolean(token.session_id);
  }
  if (state.currentUser?.id && Number(token.owner_user_id) === Number(state.currentUser.id)) {
    return true;
  }
  if (token.session_id && token.owner_user_id === null) {
    const sess = (state.sessions || []).find((s) => s.session_id === token.session_id);
    return sess?.my_permission === 'owner';
  }
  return false;
}

export function resetTokenForm() {
  if (byId('tokenFormId')) byId('tokenFormId').value = '';
  if (byId('tokenEditBanner')) byId('tokenEditBanner').classList.add('hidden');
  if (byId('tokenFormHeading')) byId('tokenFormHeading').textContent = 'Editor Kata Kunci & Token Cepat';
  if (byId('btnTokenSubmit')) byId('btnTokenSubmit').textContent = 'Simpan Kata Kunci';
  if (byId('tokenLabelInput')) byId('tokenLabelInput').value = '';
  if (byId('tokenCategoryInput')) byId('tokenCategoryInput').value = '';
  if (byId('tokenSessionSelect')) {
    byId('tokenSessionSelect').value = '';
    window.LiveSelect?.syncSelect(byId('tokenSessionSelect'));
  }
  if (byId('tokenSortOrderInput')) byId('tokenSortOrderInput').value = '100';
  if (byId('tokenTextInput')) byId('tokenTextInput').value = '';
  if (byId('tokenVarKeyInput')) byId('tokenVarKeyInput').value = '';
  if (byId('tokenDefaultValueInput')) byId('tokenDefaultValueInput').value = '';
  if (byId('tokenDescInput')) byId('tokenDescInput').value = '';
  if (byId('tokenIsSharedCheck')) byId('tokenIsSharedCheck').checked = isAdminRole();
}

function startEditToken(tokenId) {
  const t = (state.messageTokens || []).find((x) => String(x.id) === String(tokenId));
  if (!t) return;
  switchOtomasiSubtab('tokens');
  byId('tokenFormId').value = String(t.id);
  byId('tokenEditBanner')?.classList.remove('hidden');
  byId('tokenFormHeading').textContent = `Ubah Kata Kunci #${t.id}`;
  byId('btnTokenSubmit').textContent = 'Perbarui Kata Kunci';
  byId('tokenLabelInput').value = t.label || '';
  byId('tokenCategoryInput').value = t.category || 'umum';
  const sessSel = byId('tokenSessionSelect');
  if (sessSel) {
    sessSel.value = t.session_id || '';
    window.LiveSelect?.syncSelect(sessSel);
  }
  byId('tokenSortOrderInput').value = String(t.sort_order ?? 100);
  byId('tokenTextInput').value = t.token_text || '';
  byId('tokenVarKeyInput').value = t.var_key || '';
  byId('tokenDefaultValueInput').value = t.default_value || '';
  byId('tokenDescInput').value = t.description || '';
  if (byId('tokenIsSharedCheck')) byId('tokenIsSharedCheck').checked = Boolean(t.is_shared);
  byId('tokenForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function renderMessageTokensList() {
  syncPaginationBar(
    byId('tokensPaginationBar'),
    state.tokensPagination,
    state.messageTokens.length,
    'kata kunci'
  );

  const restoreBtn = byId('btnRestoreDefaultTokens');
  if (restoreBtn) {
    restoreBtn.classList.toggle('hidden', !isAdminRole());
  }

  const container = byId('tokensListContainer');
  if (!container) return;
  if (state.messageTokens.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada kata kunci / token sesuai filter. Tambah baru di panel kiri.</p>';
    return;
  }

  container.innerHTML = state.messageTokens
    .map((t) => {
      const editable = canEditMessageToken(t);
      const varBadge =
        t.var_key && t.default_value
          ? `<div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] app-text-secondary break-words"><span class="font-semibold text-[var(--brand-surface-text)]">{{${escapeHtml(t.var_key)}}}</span> = <span class="app-text-primary">${escapeHtml(t.default_value)}</span></div>`
          : '';
      return `
        <div class="app-subcard p-3.5 text-xs space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5 min-w-0">
              <span class="app-token-chip pointer-events-none">+ ${escapeHtml(t.label)}</span>
              <span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(t.category || 'umum')}</span>
              <span class="app-badge ${t.is_shared ? 'app-badge-emerald' : 'app-badge-amber'} text-[11px]">${t.is_shared ? 'Bersama' : 'Pribadi'}</span>
              ${t.session_id ? `<span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(t.session_id)}</span>` : '<span class="app-badge app-badge-neutral text-[11px]">Global</span>'}
              ${t.is_system ? '<span class="app-badge app-badge-neutral text-[11px]">Bawaan</span>' : ''}
            </div>
            <span class="font-mono text-[11px] app-text-muted tabular-nums">Urutan: ${Number(t.sort_order ?? 100)}</span>
          </div>
          <pre class="app-code-block px-3 py-2 font-mono text-[11px] whitespace-pre-wrap break-all">${escapeHtml(t.token_text)}</pre>
          ${varBadge}
          ${t.description ? `<p class="text-[11px] app-text-muted break-words">${escapeHtml(t.description)}</p>` : ''}
          <div class="flex flex-wrap gap-2">
            <button type="button" data-token-edit="${t.id}" ${editable ? '' : 'disabled title="Hanya pembuat, pemilik sesi, atau admin yang dapat mengubah"'} class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="pencil" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Ubah</span></button>
            <button type="button" data-token-del="${t.id}" ${editable ? '' : 'disabled title="Hanya pembuat, pemilik sesi, atau admin yang dapat menghapus"'} class="app-btn app-btn-xs app-btn-danger"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Hapus</span></button>
          </div>
        </div>
      `;
    })
    .join('');
  refreshIcons(container);
}

export async function loadMessageTokens(page = 1) {
  renderMessageTokenScopeDropdowns();
  const token = tokensTracker.next();
  const container = byId('tokensListContainer');
  if (container && state.messageTokens.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat kata kunci...</p>';
  }

  const limit = Number(state.tokensPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('tokenSearchInput')?.value.trim() || '';
  const catVal = byId('tokenCategoryFilter')?.value.trim() || '';
  const sessVal = byId('tokenSessionFilter')?.value || '';
  if (qVal) params.set('q', qVal);
  if (catVal) params.set('category', catVal);
  if (sessVal) {
    params.set('session_id', sessVal);
    params.set('include_global', 'false');
  }

  try {
    const res = await apiFetch(`/api/message-tokens?${params.toString()}`, {
      signal: tokensTracker.signal(),
    });
    if (!tokensTracker.isLatest(token)) return;
    state.messageTokens = res.data || [];
    state.tokensPagination = res.pagination || {
      page,
      limit,
      total: state.messageTokens.length,
      totalPages: 1,
    };
    state.dirty.tokens = false;
    state.loadedFlags.tokens = true;
    renderMessageTokensList();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !tokensTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-4">Gagal memuat kata kunci: ${escapeHtml(err.message)}</p>`;
    }
  }
}

function syncTemplateSharedUi() {
  const wrap = byId('templateSharedFieldWrap');
  const chk = byId('templateIsSharedCheck');
  const admin = isAdminRole();
  wrap?.classList.toggle('hidden', !admin);
  if (!admin && chk && !byId('templateFormId')?.value) {
    chk.checked = false;
  }
}

export function renderTemplateSessionScopeDropdown() {
  const sel = byId('templateSessionSelect');
  if (sel) {
    const prev = sel.value;
    sel.innerHTML =
      '<option value="">Semua Akun / Global</option>' +
      (state.sessions || [])
        .map((s) => `<option value="${escapeHtml(s.session_id)}">${escapeHtml(s.account_name)} (${escapeHtml(s.session_id)})</option>`)
        .join('');
    if (prev && (state.sessions || []).some((s) => s.session_id === prev)) sel.value = prev;
    window.LiveSelect?.syncSelect(sel);
  }
  syncTemplateSharedUi();
}

export async function loadTemplateOptions() {
  try {
    const res = await apiFetch('/api/templates?page=1&limit=200', { cacheTtlMs: 2500 });
    state.templateOptions = res.data || [];
    state.dirty.templateOptions = false;
    state.loadedFlags.templateOptions = true;
    renderTemplateDropdowns();
  } catch {}
}

export function renderTemplates() {
  syncPaginationBar(
    byId('templatesPaginationBar'),
    state.templatesPagination,
    state.templates.length,
    'template'
  );

  const container = byId('templatesListContainer');
  if (!container) return;
  if (state.templates.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada template pesan yang cocok dengan filter.</p>';
    return;
  }
  container.innerHTML = state.templates
    .map(
      (t) => `
        <div class="app-subcard p-3.5 text-xs space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5 min-w-0">
              <span class="font-bold text-sm app-text-primary">${escapeHtml(t.title)}</span>
              <span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(t.category)}</span>
              <span class="app-badge ${t.is_shared === false ? 'app-badge-amber' : 'app-badge-neutral'} text-[11px]">${t.is_shared === false ? 'Pribadi' : 'Bersama'}</span>
              ${t.session_id ? `<span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(t.session_id)}</span>` : ''}
            </div>
            ${
              Array.isArray(t.variants) && t.variants.length > 0
                ? `<span class="app-badge app-badge-emerald text-[11px] tabular-nums">+${t.variants.length} varian</span>`
                : ''
            }
          </div>
          <p class="break-words app-text-secondary leading-relaxed">${escapeHtml(t.body)}</p>
          <div class="flex flex-wrap gap-2">
            <button type="button" data-tpl-use="${t.id}" class="app-btn app-btn-xs app-btn-primary"><i data-lucide="send" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Pakai di Kirim</span></button>
            <button type="button" data-tpl-edit="${t.id}" class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="pencil" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Ubah</span></button>
            <button type="button" data-tpl-del="${t.id}" class="app-btn app-btn-xs app-btn-danger"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Hapus</span></button>
          </div>
        </div>
      `
    )
    .join('');
  refreshIcons(container);
}

export async function loadTemplates(page = 1) {
  renderTemplateSessionScopeDropdown();
  const token = templatesTracker.next();
  const container = byId('templatesListContainer');
  if (container && state.templates.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat template...</p>';
  }

  const limit = Number(state.templatesPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('templateSearchInput')?.value.trim() || '';
  const catVal = byId('templateCategoryFilter')?.value.trim() || '';
  if (qVal) params.set('q', qVal);
  if (catVal) params.set('category', catVal);

  try {
    const res = await apiFetch(`/api/templates?${params.toString()}`, {
      signal: templatesTracker.signal(),
    });
    if (!templatesTracker.isLatest(token)) return;
    state.dirty.templates = false;
    state.loadedFlags.templates = true;
    state.templates = res.data || [];
    state.templatesPagination = res.pagination || {
      page,
      limit,
      total: state.templates.length,
      totalPages: 1,
    };
    if (!qVal && !catVal && page === 1 && state.templatesPagination.total <= limit) {
      state.templateOptions = [...state.templates];
      renderTemplateDropdowns();
    } else if (state.templateOptions.length === 0) {
      loadTemplateOptions();
    }
    renderTemplates();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !templatesTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-4">Gagal memuat template: ${escapeHtml(err.message)}</p>`;
    }
  }
}

const AUTO_REPLY_MATCH_META = {
  smart: {
    label: 'Cerdas (Konteks)',
    placeholder: 'Misal: hai, halo atau jadwal poli',
    help: 'Mode Cerdas otomatis memahami huruf berulang (hai -> haii), typo ringan, imbuhan, sinonim (poli/poliklinik), lanjutan percakapan, serta multi-pemicu dipisah koma.',
  },
  contains: {
    label: 'Mengandung Kata',
    placeholder: 'Misal: jadwal poli',
    help: 'Cocok jika pesan masuk mengandung persis potongan kata/frasa tersebut (tidak peka huruf besar/kecil).',
  },
  exact: {
    label: 'Persis Sama',
    placeholder: 'Misal: hai',
    help: 'Cocok hanya jika seluruh teks pesan masuk sama persis dengan kata kunci.',
  },
  regex: {
    label: 'RegExp',
    placeholder: 'Misal: ^poli\\s+(gigi|anak)$',
    help: 'Cocok memakai pola ekspresi reguler (RegExp) lanjutan.',
  },
};

function updateAutoReplyMatchHelp() {
  const mode = byId('arMatchTypeSelect')?.value || 'smart';
  const meta = AUTO_REPLY_MATCH_META[mode] || AUTO_REPLY_MATCH_META.smart;
  const kwInput = byId('arKeywordInput');
  const helpEl = byId('arMatchHelpText');
  if (kwInput) kwInput.placeholder = meta.placeholder;
  if (helpEl) helpEl.textContent = meta.help;
}

export function resetAutoReplyForm() {
  byId('arFormId').value = '';
  if (byId('autoReplyForm')) delete byId('autoReplyForm').dataset.preservedMediaUrl;
  byId('arEditBanner').classList.add('hidden');
  byId('btnAutoReplySubmit').textContent = 'Tambah Aturan';
  const matchSel = byId('arMatchTypeSelect');
  if (matchSel) {
    matchSel.value = 'smart';
    window.LiveSelect?.syncSelect(matchSel);
  }
  byId('arKeywordInput').value = '';
  byId('arReplyInput').value = '';
  byId('arMediaUrlInput').value = '';
  if (byId('arMediaMode')) {
    byId('arMediaMode').value = 'url';
    window.LiveSelect?.syncSelect(byId('arMediaMode'));
  }
  if (byId('arMediaFileInput')) byId('arMediaFileInput').value = '';
  state.uploadedMedia.autoreply = [];
  byId('arMediaUrlWrap')?.classList.remove('hidden');
  byId('arMediaFileWrap')?.classList.add('hidden');
  const arKeepNote = byId('arMediaKeepNote');
  if (arKeepNote) {
    arKeepNote.textContent = '';
    arKeepNote.classList.add('hidden');
  }
  byId('arClearMediaWrap')?.classList.add('hidden');
  if (byId('arClearMediaCheck')) byId('arClearMediaCheck').checked = false;
  renderMediaPreviewBox(byId('arMediaPreview'), []);
  byId('arActiveStartInput').value = '';
  byId('arActiveEndInput').value = '';
  byId('arCooldownInput').value = '0';
  if (byId('arPriorityInput')) byId('arPriorityInput').value = '100';
  document.querySelectorAll('input[name="arActiveDay"]').forEach((cb) => {
    cb.checked = false;
  });
  if (byId('arIsActiveCheck')) byId('arIsActiveCheck').checked = true;
  if (byId('arReplyQuoteCheck')) byId('arReplyQuoteCheck').checked = true;
  if (byId('arAllowGroupsCheck')) byId('arAllowGroupsCheck').checked = false;
  if (byId('arIsFallbackCheck')) byId('arIsFallbackCheck').checked = false;
  byId('arSessionSelect').disabled = false;
  updateAutoReplyMatchHelp();
}

export function startEditAutoReply(ruleId) {
  const rule = state.autoReplies.find((x) => String(x.id) === String(ruleId));
  if (!rule) return;
  switchOtomasiSubtab('autoreply');
  byId('arFormId').value = String(rule.id);
  byId('arEditBanner').classList.remove('hidden');
  byId('btnAutoReplySubmit').textContent = 'Simpan Perubahan';
  const sessionSel = byId('arSessionSelect');
  sessionSel.value = rule.session_id;
  sessionSel.disabled = true;
  window.LiveSelect?.syncSelect(sessionSel);
  renderTokenChipBars();
  byId('arMatchTypeSelect').value = rule.match_type || 'contains';
  window.LiveSelect?.syncSelect(byId('arMatchTypeSelect'));
  updateAutoReplyMatchHelp();
  byId('arKeywordInput').value = rule.keyword || '';
  byId('arReplyInput').value = rule.reply_text || '';
  const isLocalMedia = Boolean(rule.media_url && String(rule.media_url).startsWith('local://'));
  const arModeEl = byId('arMediaMode');
  if (arModeEl) {
    arModeEl.value = 'url';
    window.LiveSelect?.syncSelect(arModeEl);
  }
  byId('arMediaUrlWrap')?.classList.remove('hidden');
  byId('arMediaFileWrap')?.classList.add('hidden');
  state.uploadedMedia.autoreply = [];
  if (byId('arMediaFileInput')) byId('arMediaFileInput').value = '';
  renderMediaPreviewBox(byId('arMediaPreview'), []);
  byId('arMediaUrlInput').value = rule.media_url && !isLocalMedia ? rule.media_url : '';
  const formEl = byId('autoReplyForm');
  if (formEl) formEl.dataset.preservedMediaUrl = rule.media_url || '';
  const arKeepNote = byId('arMediaKeepNote');
  if (byId('arClearMediaCheck')) byId('arClearMediaCheck').checked = false;
  if (isLocalMedia) {
    if (arKeepNote) {
      const isMissing = rule.media_available === false;
      arKeepNote.textContent = isMissing
        ? 'Perhatian: File lampiran lokal tersimpan sudah kedaluwarsa atau dihapus dari server. Unggah file baru atau centang hapus lampiran.'
        : 'Lampiran file lokal tersimpan tetap dipakai kecuali Anda unggah file baru atau centang hapus lampiran.';
      arKeepNote.classList.toggle('text-[var(--danger-text)]', isMissing);
      arKeepNote.classList.remove('hidden');
    }
    byId('arClearMediaWrap')?.classList.remove('hidden');
  } else if (rule.media_url) {
    if (arKeepNote) {
      arKeepNote.textContent = '';
      arKeepNote.classList.remove('text-[var(--danger-text)]');
      arKeepNote.classList.add('hidden');
    }
    byId('arClearMediaWrap')?.classList.remove('hidden');
  } else {
    if (arKeepNote) {
      arKeepNote.textContent = '';
      arKeepNote.classList.remove('text-[var(--danger-text)]');
      arKeepNote.classList.add('hidden');
    }
    byId('arClearMediaWrap')?.classList.add('hidden');
  }
  byId('arActiveStartInput').value = rule.active_start || '';
  byId('arActiveEndInput').value = rule.active_end || '';
  byId('arCooldownInput').value = String(rule.cooldown_seconds ?? 0);
  if (byId('arPriorityInput')) byId('arPriorityInput').value = String(rule.priority ?? 100);
  const daysSet = new Set(Array.isArray(rule.active_days_list) ? rule.active_days_list.map(String) : []);
  document.querySelectorAll('input[name="arActiveDay"]').forEach((cb) => {
    cb.checked = daysSet.has(String(cb.value));
  });
  if (byId('arIsActiveCheck')) byId('arIsActiveCheck').checked = Boolean(rule.is_active);
  if (byId('arReplyQuoteCheck')) byId('arReplyQuoteCheck').checked = rule.reply_as_quote !== false;
  if (byId('arAllowGroupsCheck')) byId('arAllowGroupsCheck').checked = Boolean(rule.allow_groups);
  if (byId('arIsFallbackCheck')) byId('arIsFallbackCheck').checked = Boolean(rule.is_fallback);
  byId('autoReplyForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function renderAutoReplies() {
  syncPaginationBar(
    byId('autoRepliesPaginationBar'),
    state.autoRepliesPagination,
    state.autoReplies.length,
    'aturan'
  );

  const container = byId('autoRepliesListContainer');
  if (!container) return;
  if (state.autoReplies.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada aturan auto-reply sesuai filter.</p>';
    return;
  }
  container.innerHTML = state.autoReplies
    .map((r) => {
      const metaBadges = [];
      metaBadges.push(`Prioritas ${Number(r.priority ?? 100)}`);
      metaBadges.push(`Hit ${Number(r.hit_count || 0)}x`);
      if (r.is_fallback) metaBadges.push('Fallback');
      if (r.allow_groups) metaBadges.push('Izinkan Grup');
      if (r.active_start && r.active_end) {
        metaBadges.push(`Aktif ${escapeHtml(r.active_start)}-${escapeHtml(r.active_end)} WIB`);
      }
      if (Array.isArray(r.active_days_list) && r.active_days_list.length > 0) {
        const dayNames = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
        metaBadges.push(`Hari: ${r.active_days_list.map((d) => dayNames[d] || d).join(',')}`);
      }
      if (Number(r.cooldown_seconds || 0) > 0) {
        metaBadges.push(`Cooldown ${Number(r.cooldown_seconds)} dtk`);
      }
      if (r.media_url) metaBadges.push(r.media_available === false ? 'Lampiran Hilang' : 'Lampiran Media');

      const matchMeta = AUTO_REPLY_MATCH_META[r.match_type] || { label: r.match_type };
      const matchBadgeCls = r.match_type === 'smart' ? 'app-badge-emerald' : 'app-badge-neutral';

      return `
        <div class="app-subcard p-3.5 text-xs space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-1.5 min-w-0">
              <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(r.session_id)}</span>
              <code class="px-2 py-0.5 rounded-md bg-[var(--bg-surface)] border border-[var(--border-subtle)] font-mono font-semibold app-text-primary">"${escapeHtml(r.keyword)}"</code>
              <span class="app-badge ${matchBadgeCls} text-[11px]">${escapeHtml(matchMeta.label)}</span>
            </div>
            <span class="app-badge ${r.is_active ? 'app-badge-emerald' : 'app-badge-neutral'}">${r.is_active ? 'Aktif' : 'Nonaktif'}</span>
          </div>
          <p class="break-words app-text-secondary leading-relaxed">${escapeHtml(r.reply_text)}</p>
          ${
            metaBadges.length > 0
              ? `<div class="flex flex-wrap gap-1.5 text-[11px] font-mono">${metaBadges
                  .map((b) => `<span class="app-badge ${b === 'Lampiran Hilang' ? 'app-badge-danger' : 'app-badge-neutral'} text-[11px]">${b}</span>`)
                  .join('')}</div>`
              : ''
          }
          <div class="flex flex-wrap gap-2">
            <button type="button" data-ar-edit="${r.id}" class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="pencil" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Ubah</span></button>
            <button type="button" data-ar-toggle="${r.id}" data-ar-active="${r.is_active}" class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="power" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>${r.is_active ? 'Nonaktifkan' : 'Aktifkan'}</span></button>
            <button type="button" data-ar-del="${r.id}" class="app-btn app-btn-xs app-btn-danger"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Hapus</span></button>
          </div>
        </div>
      `;
    })
    .join('');
  refreshIcons(container);
}

export async function loadAutoReplies(page = 1) {
  const token = autoRepliesTracker.next();
  const container = byId('autoRepliesListContainer');
  if (container && state.autoReplies.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat aturan auto-reply...</p>';
  }

  const limit = Number(state.autoRepliesPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('arSearchInput')?.value.trim() || '';
  const sessVal = byId('arSessionFilter')?.value || '';
  const activeVal = byId('arStatusFilter')?.value ?? '';
  if (qVal) params.set('q', qVal);
  if (sessVal) params.set('session_id', sessVal);
  if (activeVal !== '') params.set('isActive', activeVal);

  try {
    const res = await apiFetch(`/api/auto-replies?${params.toString()}`, {
      signal: autoRepliesTracker.signal(),
    });
    if (!autoRepliesTracker.isLatest(token)) return;
    state.autoReplies = res.data || [];
    state.autoRepliesPagination = res.pagination || {
      page,
      limit,
      total: state.autoReplies.length,
      totalPages: 1,
    };
    state.dirty.autoReplies = false;
    state.loadedFlags.autoReplies = true;
    renderAutoReplies();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !autoRepliesTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-4">Gagal memuat auto-reply: ${escapeHtml(err.message)}</p>`;
    }
  }
}

function insertSnippetAtCursor(textareaEl, snippet) {
  if (!textareaEl || !snippet) return;
  if (textareaEl.__richEditor) {
    textareaEl.__richEditor.insertTextAtCursor(snippet);
    return;
  }
  const start = textareaEl.selectionStart ?? textareaEl.value.length;
  const end = textareaEl.selectionEnd ?? start;
  textareaEl.value = `${textareaEl.value.slice(0, start)}${snippet}${textareaEl.value.slice(end)}`;
  const nextCaret = start + snippet.length;
  textareaEl.focus();
  if (typeof textareaEl.setSelectionRange === 'function') {
    textareaEl.setSelectionRange(nextCaret, nextCaret);
  }
  textareaEl.dispatchEvent(new Event('input', { bubbles: true }));
}

export function bindAutomationEvents() {
  initPaginationBar(byId('templatesPaginationBar'), {
    idPrefix: 'tpl',
    defaultLimit: state.templatesPagination.limit,
    ariaLabel: 'Navigasi halaman template pesan',
    onPageChange: (page) => loadTemplates(page),
    onLimitChange: (limit) => {
      state.templatesPagination.limit = limit;
      loadTemplates(1);
    },
  });

  initPaginationBar(byId('autoRepliesPaginationBar'), {
    idPrefix: 'ar',
    defaultLimit: state.autoRepliesPagination.limit,
    ariaLabel: 'Navigasi halaman aturan auto-reply',
    onPageChange: (page) => loadAutoReplies(page),
    onLimitChange: (limit) => {
      state.autoRepliesPagination.limit = limit;
      loadAutoReplies(1);
    },
  });

  initPaginationBar(byId('tokensPaginationBar'), {
    idPrefix: 'tok',
    defaultLimit: state.tokensPagination.limit,
    ariaLabel: 'Navigasi halaman kata kunci pesan',
    onPageChange: (page) => loadMessageTokens(page),
    onLimitChange: (limit) => {
      state.tokensPagination.limit = limit;
      loadMessageTokens(1);
    },
  });

  byId('tabOtomasiTemplates')?.addEventListener('click', () => switchOtomasiSubtab('templates'));
  byId('tabOtomasiAutoReply')?.addEventListener('click', () => switchOtomasiSubtab('autoreply'));
  byId('tabOtomasiTokens')?.addEventListener('click', () => switchOtomasiSubtab('tokens'));
  byId('tabOtomasiFlows')?.addEventListener('click', () => {
    switchOtomasiSubtab('flows');
    loadFlows();
    loadSmartSynonyms();
  });

  document.addEventListener('click', (e) => {
    const manageBtn = e.target.closest('button[data-open-tokens-crud="true"]');
    if (manageBtn) {
      state.activeOtomasiSubtab = 'tokens';
      switchView('otomasi', 'tokens');
    }
  });

  const debouncedTplFilter = debounce(() => loadTemplates(1), 300);
  byId('templateSearchInput')?.addEventListener('input', debouncedTplFilter);
  byId('templateCategoryFilter')?.addEventListener('input', debouncedTplFilter);

  const debouncedArFilter = debounce(() => loadAutoReplies(1), 300);
  byId('arSearchInput')?.addEventListener('input', debouncedArFilter);
  byId('arSessionFilter')?.addEventListener('change', () => loadAutoReplies(1));
  byId('arStatusFilter')?.addEventListener('change', () => loadAutoReplies(1));

  const debouncedTokenFilter = debounce(() => loadMessageTokens(1), 300);
  byId('tokenSearchInput')?.addEventListener('input', debouncedTokenFilter);
  byId('tokenCategoryFilter')?.addEventListener('input', debouncedTokenFilter);
  byId('tokenSessionFilter')?.addEventListener('change', () => loadMessageTokens(1));

  byId('templateSessionSelect')?.addEventListener('change', () => renderTokenChipBars());
  byId('arSessionSelect')?.addEventListener('change', () => renderTokenChipBars());

  const tokenBarBindings = [
    ['templateTokensChipBar', 'data-insert-token', 'templateBodyInput'],
    ['arTokensChipBar', 'data-insert-ar-token', 'arReplyInput'],
    ['singleTokensChipBar', 'data-insert-single-token', 'singleMessageBody'],
    ['bulkTokensChipBar', 'data-insert-bulk-token', 'bulkMessageBody'],
    ['campTokensChipBar', 'data-insert-camp-token', 'campMessageBody'],
    ['schedTokensChipBar', 'data-insert-sched-token', 'schedMessageBody'],
  ];
  tokenBarBindings.forEach(([barId, attrName, textareaId]) => {
    byId(barId)?.addEventListener('click', (e) => {
      const btn = e.target.closest(`button[${attrName}]`);
      if (!btn) return;
      insertSnippetAtCursor(byId(textareaId), btn.getAttribute(attrName) || '');
    });
  });

  byId('btnCancelEditToken')?.addEventListener('click', resetTokenForm);
  byId('btnResetTokenForm')?.addEventListener('click', resetTokenForm);

  byId('tokenPresetBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-token-preset]');
    if (!btn) return;
    const preset = TOKEN_FORM_PRESETS[btn.dataset.tokenPreset];
    if (!preset) return;
    resetTokenForm();
    if (byId('tokenLabelInput')) byId('tokenLabelInput').value = preset.label;
    if (byId('tokenCategoryInput')) byId('tokenCategoryInput').value = preset.category;
    if (byId('tokenSortOrderInput')) byId('tokenSortOrderInput').value = String(preset.sort_order);
    if (byId('tokenTextInput')) byId('tokenTextInput').value = preset.token_text;
    if (byId('tokenVarKeyInput')) byId('tokenVarKeyInput').value = preset.var_key;
    if (byId('tokenDefaultValueInput')) byId('tokenDefaultValueInput').value = preset.default_value;
    if (byId('tokenDescInput')) byId('tokenDescInput').value = preset.description;
    byId('tokenLabelInput')?.focus();
  });

  byId('tokenTextInput')?.addEventListener('input', () => {
    const varKeyInput = byId('tokenVarKeyInput');
    if (!varKeyInput || varKeyInput.value.trim() || byId('tokenFormId')?.value) return;
    const m = String(byId('tokenTextInput')?.value || '')
      .trim()
      .match(/^\{\{\s*([a-zA-Z0-9_-]+)(?:\|[^}]*)?\s*\}\}$/);
    if (m) {
      const candidate = m[1].toLowerCase();
      if (!BUILTIN_TOKEN_KEYS.has(candidate)) {
        varKeyInput.placeholder = `Terdeteksi: ${candidate}`;
      }
    } else {
      varKeyInput.placeholder = 'misal: footer_rsud';
    }
  });

  byId('tokenForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = byId('tokenFormId')?.value.trim() || '';
    const rawOrder = byId('tokenSortOrderInput')?.value;
    const payload = {
      label: byId('tokenLabelInput')?.value.trim() || '',
      category: byId('tokenCategoryInput')?.value.trim() || 'umum',
      session_id: byId('tokenSessionSelect')?.value || null,
      sort_order: rawOrder === '' ? 100 : Number(rawOrder),
      token_text: byId('tokenTextInput')?.value.trim() || '',
      var_key: byId('tokenVarKeyInput')?.value.trim() || null,
      default_value: byId('tokenDefaultValueInput')?.value.trim() || null,
      description: byId('tokenDescInput')?.value.trim() || null,
      is_shared: byId('tokenIsSharedCheck') ? Boolean(byId('tokenIsSharedCheck').checked) : true,
    };
    const submitBtn = e.submitter || byId('btnTokenSubmit');
    if (submitBtn) submitBtn.disabled = true;
    try {
      if (editId) {
        await apiFetch(`/api/message-tokens/${encodeURIComponent(editId)}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('Kata kunci diperbarui', 'success');
      } else {
        await apiFetch('/api/message-tokens', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('Kata kunci ditambahkan', 'success');
      }
      resetTokenForm();
      await Promise.all([loadMessageTokens(1), loadMessageTokenOptions({ force: true })]);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  byId('btnRestoreDefaultTokens')?.addEventListener('click', () => {
    openConfirmModal(
      'Pulihkan Kata Kunci Bawaan',
      'Pulihkan kata kunci bawaan sistem yang sempat dihapus tanpa menimpa kata kunci kustom Anda?',
      async () => {
        try {
          const res = await apiFetch('/api/message-tokens/restore-defaults', { method: 'POST' });
          const added = Number(res?.data?.addedCount || 0);
          showToast(
            added > 0 ? `${added} kata kunci bawaan dipulihkan` : 'Seluruh kata kunci bawaan sudah tersedia',
            'success'
          );
          await Promise.all([loadMessageTokens(1), loadMessageTokenOptions({ force: true })]);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('tokensListContainer')?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('button[data-token-edit]');
    if (editBtn) return startEditToken(editBtn.dataset.tokenEdit);

    const delBtn = e.target.closest('button[data-token-del]');
    if (delBtn) {
      const tokenId = delBtn.dataset.tokenDel;
      openConfirmModal(
        'Hapus Kata Kunci',
        'Hapus kata kunci ini dari tombol sisipan cepat?',
        async () => {
          try {
            await apiFetch(`/api/message-tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' });
            showToast('Kata kunci dihapus', 'info');
            if (byId('tokenFormId')?.value === String(tokenId)) resetTokenForm();
            await Promise.all([
              loadMessageTokens(state.tokensPagination.page),
              loadMessageTokenOptions({ force: true }),
            ]);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  const syncArMediaPreview = () => {
    renderMediaPreviewBox(
      byId('arMediaPreview'),
      state.uploadedMedia.autoreply,
      (idx) => {
        state.uploadedMedia.autoreply.splice(idx, 1);
        syncArMediaPreview();
      },
      () => {
        state.uploadedMedia.autoreply = [];
        if (byId('arMediaFileInput')) byId('arMediaFileInput').value = '';
        syncArMediaPreview();
      }
    );
  };

  byId('arMediaMode')?.addEventListener('change', (e) => {
    const isFile = e.target.value === 'file';
    byId('arMediaUrlWrap')?.classList.toggle('hidden', isFile);
    byId('arMediaFileWrap')?.classList.toggle('hidden', !isFile);
    if (!isFile) {
      state.uploadedMedia.autoreply = [];
      if (byId('arMediaFileInput')) byId('arMediaFileInput').value = '';
      renderMediaPreviewBox(byId('arMediaPreview'), []);
    } else {
      syncArMediaPreview();
    }
  });

  byId('arMediaFileInput')?.addEventListener('change', async (e) => {
    const input = e.target;
    state.uploadedMedia.autoreply = [];
    try {
      await readFilesIntoMediaSlot(input.files, 'autoreply', { maxMb: 12, maxItems: 1 });
    } catch (err) {
      showToast(err.message || 'Gagal membaca file media auto-reply', 'error');
    } finally {
      input.value = '';
      syncArMediaPreview();
    }
  });

  byId('btnPreviewTemplateVars')?.addEventListener('click', () => {
    requestBackendVariations(byId('templateVariationsPreview'), {
      body: byId('templateBodyInput').value.trim(),
      variants: parseVariantsInput(byId('templateVariantsInput').value),
      variables: { nama: 'Nama Pasien', poli: 'Poli Penyakit Dalam', keterangan: 'Jam 09.00 WIB' },
    });
  });

function resetTemplateFormFields() {
  byId('templateFormId').value = '';
  byId('templateTitleInput').value = '';
  byId('templateCategoryInput').value = '';
  if (byId('templateSessionSelect')) {
    byId('templateSessionSelect').value = '';
    window.LiveSelect?.syncSelect(byId('templateSessionSelect'));
  }
  if (byId('templateIsSharedCheck')) byId('templateIsSharedCheck').checked = isAdminRole();
  syncTemplateSharedUi();
  byId('templateBodyInput').value = '';
  byId('templateVariantsInput').value = '';
  byId('templateVariationsPreview').classList.add('hidden');
}

  byId('btnResetTemplateForm')?.addEventListener('click', resetTemplateFormFields);

  byId('templateForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = byId('templateFormId').value;
    const admin = isAdminRole();
    const bodyPayload = {
      title: byId('templateTitleInput').value.trim(),
      category: byId('templateCategoryInput').value.trim() || 'umum',
      session_id: byId('templateSessionSelect')?.value || null,
      is_shared: admin && byId('templateIsSharedCheck') ? Boolean(byId('templateIsSharedCheck').checked) : false,
      body: byId('templateBodyInput').value.trim(),
      variants: parseVariantsInput(byId('templateVariantsInput').value),
    };
    const submitBtn = e.submitter || e.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      if (id) {
        await apiFetch(`/api/templates/${id}`, { method: 'PUT', body: JSON.stringify(bodyPayload) });
        showToast('Template diperbarui', 'success');
      } else {
        await apiFetch('/api/templates', { method: 'POST', body: JSON.stringify(bodyPayload) });
        showToast('Template disimpan', 'success');
      }
      resetTemplateFormFields();
      await Promise.all([loadTemplates(1), loadTemplateOptions()]);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  byId('templatesListContainer')?.addEventListener('click', async (e) => {
    const useBtn = e.target.closest('button[data-tpl-use]');
    if (useBtn) {
      const t = state.templates.find((x) => String(x.id) === useBtn.dataset.tplUse);
      if (t) {
        if (!state.templateOptions.some((x) => String(x.id) === String(t.id))) {
          state.templateOptions = [t, ...state.templateOptions];
        }
        renderTemplateDropdowns();
        switchView('kirim', 'single');
        const singleBody = byId('singleMessageBody');
        const singleSel = byId('singleTemplateSelect');
        const bulkBody = byId('bulkMessageBody');
        const bulkSel = byId('bulkTemplateSelect');
        if (singleBody) {
          singleBody.value = t.body;
          singleBody.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (singleSel) singleSel.value = String(t.id);
        if (bulkBody) {
          bulkBody.value = t.body;
          bulkBody.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (bulkSel) bulkSel.value = String(t.id);
        showToast(`Template "${t.title}" dimuat`, 'info');
      }
      return;
    }
    const editBtn = e.target.closest('button[data-tpl-edit]');
    if (editBtn) {
      const t = state.templates.find((x) => String(x.id) === editBtn.dataset.tplEdit);
      if (t) {
        switchOtomasiSubtab('templates');
        byId('templateFormId').value = String(t.id);
        byId('templateTitleInput').value = t.title;
        byId('templateCategoryInput').value = t.category;
        if (byId('templateSessionSelect')) {
          byId('templateSessionSelect').value = t.session_id || '';
          window.LiveSelect?.syncSelect(byId('templateSessionSelect'));
        }
        if (byId('templateIsSharedCheck')) {
          byId('templateIsSharedCheck').checked = t.is_shared === true || t.is_shared === 1;
        }
        syncTemplateSharedUi();
        byId('templateBodyInput').value = t.body;
        byId('templateVariantsInput').value = Array.isArray(t.variants) ? t.variants.join('\n---\n') : '';
        byId('templateForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return;
    }
    const delBtn = e.target.closest('button[data-tpl-del]');
    if (delBtn) {
      const tplId = delBtn.dataset.tplDel;
      openConfirmModal(
        'Hapus Template Pesan',
        'Hapus template pesan ini? Riwayat pengiriman sebelumnya tetap tersimpan.',
        async () => {
          try {
            await apiFetch(`/api/templates/${tplId}`, { method: 'DELETE' });
            showToast('Template dihapus', 'info');
            await Promise.all([loadTemplates(state.templatesPagination.page), loadTemplateOptions()]);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  byId('btnCancelEditAutoReply')?.addEventListener('click', resetAutoReplyForm);
  byId('btnResetAutoReplyForm')?.addEventListener('click', resetAutoReplyForm);
  byId('arMatchTypeSelect')?.addEventListener('change', updateAutoReplyMatchHelp);
  updateAutoReplyMatchHelp();

  byId('arSimulatorForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const message = byId('arTestInput')?.value.trim() || '';
    const sessionId = byId('arSessionSelect')?.value || byId('arSessionFilter')?.value || '';
    const resultBox = byId('arTestResultBox');
    if (!sessionId) {
      showToast('Pilih akun WhatsApp terlebih dahulu untuk simulasi', 'warn');
      return;
    }
    if (!message) {
      showToast('Ketik contoh pesan masuk yang ingin diuji', 'warn');
      byId('arTestInput')?.focus();
      return;
    }
    const includeDraft = Boolean(byId('arTestIncludeDraftCheck')?.checked);
    const onlyDraft = Boolean(byId('arTestOnlyDraftCheck')?.checked);
    const isGroup = Boolean(byId('arTestIsGroupCheck')?.checked);
    const contextMessages = String(byId('arTestContextInput')?.value || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 6);
    const draftKw = byId('arKeywordInput')?.value.trim() || '';
    const draftFallback = Boolean(byId('arIsFallbackCheck')?.checked);
    const rawDraftPriority = String(byId('arPriorityInput')?.value ?? '').trim();
    const draftPriority = rawDraftPriority === '' ? 100 : Number(rawDraftPriority);
    const payload = {
      session_id: sessionId,
      message,
      is_group: isGroup,
      only_draft: onlyDraft,
      ...(contextMessages.length > 0 ? { context_messages: contextMessages } : {}),
    };
    if ((includeDraft || onlyDraft) && (draftKw || draftFallback)) {
      payload.draft_rule = {
        id: byId('arFormId')?.value.trim() || undefined,
        keyword: draftKw || '*',
        match_type: byId('arMatchTypeSelect')?.value || 'smart',
        reply_text: byId('arReplyInput')?.value.trim() || '(Contoh balasan draft)',
        priority: Number.isFinite(draftPriority) ? draftPriority : 100,
        active_days: Array.from(document.querySelectorAll('input[name="arActiveDay"]:checked')).map((cb) => Number(cb.value)),
        active_start: byId('arActiveStartInput')?.value.trim() || null,
        active_end: byId('arActiveEndInput')?.value.trim() || null,
        allow_groups: Boolean(byId('arAllowGroupsCheck')?.checked),
        is_fallback: draftFallback,
      };
    }

    const btn = byId('btnTestAutoReply');
    if (btn) btn.disabled = true;
    if (resultBox) {
      resultBox.classList.remove('hidden');
      resultBox.innerHTML = '<p class="app-text-muted">Menganalisis konteks pesan...</p>';
    }
    try {
      const res = await apiFetch('/api/auto-replies/test', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const data = res.data || {};
      if (!resultBox) return;
      const candidateList = Array.isArray(data.candidates) ? data.candidates : [];
      const candidatesHtml =
        candidateList.length > 0
          ? `<div class="pt-1.5 border-t border-[var(--border-subtle)] space-y-1">
               <p class="text-[11px] font-semibold app-text-muted">Kandidat Aturan Terdekat (${candidateList.length}):</p>
               ${candidateList
                 .map((c) => {
                   const cMeta = AUTO_REPLY_MATCH_META[c.match_type] || { label: c.match_type };
                   const cPct = Math.round(Number(c.score ?? 1) * 100);
                   return `<div class="text-[11px] flex flex-wrap items-center justify-between gap-2 app-text-secondary">
                     <span class="truncate">"${escapeHtml(c.keyword)}" (${escapeHtml(cMeta.label)})${c.isDraft ? ' [Draft]' : ''}</span>
                     <span class="font-mono shrink-0">${cPct}% | Prioritas ${Number(c.priority ?? 100)}</span>
                   </div>`;
                 })
                 .join('')}
             </div>`
          : '';
      if (data.matched && data.rule) {
        const matchMeta = AUTO_REPLY_MATCH_META[data.rule.match_type] || { label: data.rule.match_type };
        const scorePct = Math.round(Number(data.matchDetails?.score ?? 1) * 100);
        const draftLabel = data.rule.isDraft ? ' [Draft Form]' : '';
        resultBox.innerHTML = `
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="app-badge app-badge-emerald">Cocok: "${escapeHtml(data.rule.keyword)}" (${escapeHtml(matchMeta.label)})${escapeHtml(draftLabel)}</span>
            <span class="font-mono text-[11px] app-text-muted">Skor ${scorePct}%</span>
          </div>
          ${data.matchDetails?.reason ? `<p class="text-[11px] app-text-muted">${escapeHtml(data.matchDetails.reason)}</p>` : ''}
          <p class="p-2 rounded-md bg-[var(--bg-subtle)] app-text-primary break-words">${escapeHtml(data.renderedReply || '')}</p>
          ${candidatesHtml}
        `;
      } else {
        resultBox.innerHTML = `
          <div class="flex flex-wrap items-center gap-2">
            <span class="app-badge app-badge-amber">Tidak ada aturan cocok</span>
          </div>
          <p class="text-[11px] app-text-muted">Tip: gunakan tipe pencocokan Cerdas (Pahami Konteks) atau cek jadwal/hari aktif aturan.</p>
          ${candidatesHtml}
        `;
      }
    } catch (err) {
      if (resultBox) {
        resultBox.innerHTML = `<p class="text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('autoReplyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = byId('arFormId').value.trim();
    const arMode = byId('arMediaMode')?.value || 'url';
    const uploadedAr = Array.isArray(state.uploadedMedia.autoreply) ? state.uploadedMedia.autoreply[0] : null;
    if (arMode === 'file' && !uploadedAr) {
      return showToast('Unggah file lampiran auto-reply terlebih dahulu atau ganti mode ke URL / Teks.', 'warn');
    }
    const rawArPriority = String(byId('arPriorityInput')?.value ?? '').trim();
    const arPriority = rawArPriority === '' ? 100 : Number(rawArPriority);
    const clearMediaChecked = Boolean(editId && byId('arClearMediaCheck')?.checked);
    const bodyPayload = {
      match_type: byId('arMatchTypeSelect').value,
      keyword: byId('arKeywordInput').value.trim(),
      reply_text: byId('arReplyInput').value.trim(),
      media_url: clearMediaChecked ? null : arMode === 'url' ? byId('arMediaUrlInput').value.trim() || null : undefined,
      ...(clearMediaChecked ? { clearMedia: true } : {}),
      ...(!clearMediaChecked && arMode === 'file' && uploadedAr
        ? {
            mediaBase64: uploadedAr.base64,
            mimetype: uploadedAr.mimetype,
            filename: uploadedAr.filename,
          }
        : {}),
      active_start: byId('arActiveStartInput').value.trim() || null,
      active_end: byId('arActiveEndInput').value.trim() || null,
      cooldown_seconds: Number(byId('arCooldownInput').value || 0),
      priority: Number.isFinite(arPriority) ? arPriority : 100,
      active_days: Array.from(document.querySelectorAll('input[name="arActiveDay"]:checked')).map((cb) => Number(cb.value)),
      reply_as_quote: byId('arReplyQuoteCheck') ? Boolean(byId('arReplyQuoteCheck').checked) : true,
      allow_groups: byId('arAllowGroupsCheck') ? Boolean(byId('arAllowGroupsCheck').checked) : false,
      is_fallback: byId('arIsFallbackCheck') ? Boolean(byId('arIsFallbackCheck').checked) : false,
      is_active: byId('arIsActiveCheck') ? Boolean(byId('arIsActiveCheck').checked) : true,
    };
    const btn = byId('btnAutoReplySubmit');
    if (btn) btn.disabled = true;
    try {
      if (editId) {
        const preservedUrl = byId('autoReplyForm')?.dataset.preservedMediaUrl || '';
        if (!clearMediaChecked && arMode === 'url' && !bodyPayload.media_url && preservedUrl.startsWith('local://') && !uploadedAr) {
          delete bodyPayload.media_url;
        }
        await apiFetch(`/api/auto-replies/${encodeURIComponent(editId)}`, {
          method: 'PATCH',
          body: JSON.stringify(bodyPayload),
        });
        showToast('Aturan auto-reply diperbarui', 'success');
      } else {
        await apiFetch('/api/auto-replies', {
          method: 'POST',
          body: JSON.stringify({
            session_id: byId('arSessionSelect').value,
            ...bodyPayload,
          }),
        });
        showToast('Aturan auto-reply ditambahkan', 'success');
      }
      if (byId('autoReplyForm')) delete byId('autoReplyForm').dataset.preservedMediaUrl;
      resetAutoReplyForm();
      await loadAutoReplies(1);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('autoRepliesListContainer')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-ar-edit]');
    if (editBtn) return startEditAutoReply(editBtn.dataset.arEdit);

    const toggleBtn = e.target.closest('button[data-ar-toggle]');
    if (toggleBtn) {
      const current = toggleBtn.dataset.arActive === 'true';
      try {
        await apiFetch(`/api/auto-replies/${toggleBtn.dataset.arToggle}`, {
          method: 'PATCH',
          body: JSON.stringify({ is_active: !current }),
        });
        await loadAutoReplies(state.autoRepliesPagination.page);
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }
    const delBtn = e.target.closest('button[data-ar-del]');
    if (delBtn) {
      const ruleId = delBtn.dataset.arDel;
      openConfirmModal(
        'Hapus Aturan Auto-Reply',
        'Hapus aturan balasan kata kunci ini?',
        async () => {
          try {
            await apiFetch(`/api/auto-replies/${ruleId}`, { method: 'DELETE' });
            showToast('Aturan auto-reply dihapus', 'info');
            await loadAutoReplies(state.autoRepliesPagination.page);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  const syncFlowJsonToVisual = (silent = true) => {
    const jsonEl = byId('flowStepsJsonInput');
    const listEl = byId('flowVisualStepsList');
    if (!listEl) return [];
    let steps = [];
    try {
      const raw = String(jsonEl?.value || '').trim();
      steps = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(steps)) steps = [];
    } catch (err) {
      if (!silent) showToast(`JSON flow tidak valid: ${err.message}`, 'warn');
      return [];
    }

    const stepIdOptions = steps.map((s) => String(s?.id || '').trim()).filter(Boolean);
    const buildNextSelect = (curVal, attrName, attrIdx, branchIdx = '') => {
      const opts = ['<option value="">-- Akhiri Flow --</option>'];
      stepIdOptions.forEach((sid) => {
        opts.push(`<option value="${escapeHtml(sid)}" ${curVal === sid ? 'selected' : ''}>${escapeHtml(sid)}</option>`);
      });
      if (curVal && !stepIdOptions.includes(curVal)) {
        opts.push(`<option value="${escapeHtml(curVal)}" selected>${escapeHtml(curVal)}</option>`);
      }
      return `<select ${attrName}="${attrIdx}" ${branchIdx !== '' ? `data-branch-idx="${branchIdx}"` : ''} aria-label="Langkah berikutnya" class="app-input text-xs">${opts.join('')}</select>`;
    };

    if (steps.length === 0) {
      listEl.innerHTML =
        '<p class="text-xs app-text-muted py-3 text-center rounded-xl border border-dashed border-[var(--border-subtle)]">Belum ada langkah. Klik tombol "+ Tanya", "+ Menu", atau "+ API SIMRS" di atas.</p>';
      return [];
    }

    listEl.innerHTML = steps
      .map((s, idx) => {
        const type = String(s.type || 'message');
        const idVal = String(s.id || `step_${idx + 1}`);
        const branches = Array.isArray(s.branches) ? s.branches : [];
        return `
        <div class="app-surface-elevated border border-[var(--border-subtle)] rounded-xl p-2.5 space-y-2 text-xs" data-flow-step-card="${idx}">
          <div class="flex flex-wrap items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5">
              <span class="app-badge app-badge-neutral font-mono">#${idx + 1}</span>
              <input type="text" data-step-field="id" data-step-idx="${idx}" value="${escapeHtml(idVal)}" aria-label="ID langkah ke ${idx + 1}" class="app-input font-mono text-xs w-28" placeholder="step_id" />
              <select data-step-field="type" data-step-idx="${idx}" aria-label="Tipe langkah ke ${idx + 1}" class="app-input text-xs w-28">
                <option value="question" ${type === 'question' ? 'selected' : ''}>question</option>
                <option value="menu" ${type === 'menu' ? 'selected' : ''}>menu</option>
                <option value="message" ${type === 'message' ? 'selected' : ''}>message</option>
                <option value="http_lookup" ${type === 'http_lookup' ? 'selected' : ''}>http_lookup</option>
                <option value="handoff" ${type === 'handoff' ? 'selected' : ''}>handoff</option>
              </select>
            </div>
            <div class="flex items-center gap-1">
              <button type="button" data-step-move="-1" data-step-idx="${idx}" class="app-btn app-btn-xs app-btn-secondary" title="Geser naik" ${idx === 0 ? 'disabled' : ''}>Naik</button>
              <button type="button" data-step-move="1" data-step-idx="${idx}" class="app-btn app-btn-xs app-btn-secondary" title="Geser turun" ${idx === steps.length - 1 ? 'disabled' : ''}>Turun</button>
              <button type="button" data-step-remove="${idx}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
            </div>
          </div>
          ${
            type === 'http_lookup'
              ? `
            <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <div class="sm:col-span-2">
                <select data-step-http="method" data-step-idx="${idx}" aria-label="Metode HTTP" class="app-input text-xs">
                  <option value="GET" ${(s.http?.method || 'GET').toUpperCase() === 'GET' ? 'selected' : ''}>GET</option>
                  <option value="POST" ${(s.http?.method || 'GET').toUpperCase() === 'POST' ? 'selected' : ''}>POST</option>
                </select>
              </div>
              <div class="sm:col-span-5">
                <input type="text" data-step-http="urlTemplate" data-step-idx="${idx}" value="${escapeHtml(s.http?.urlTemplate || '')}" aria-label="URL Template API" placeholder="https://simrs.internal.local/api?rm={{rm}}" class="app-input font-mono text-xs" />
              </div>
              <div class="sm:col-span-3">
                <input type="text" data-step-http="resultVar" data-step-idx="${idx}" value="${escapeHtml(s.http?.resultVar || 'api')}" aria-label="Nama variabel hasil" placeholder="resultVar" class="app-input font-mono text-xs" />
              </div>
              <div class="sm:col-span-2">
                <input type="number" min="1000" max="20000" step="500" data-step-http="timeoutMs" data-step-idx="${idx}" value="${Number(s.http?.timeoutMs || 5000)}" aria-label="Timeout HTTP (ms)" placeholder="5000" class="app-input font-mono text-xs" />
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <span class="block text-[11px] app-text-muted mb-0.5">Headers JSON (opsional)</span>
                <textarea rows="2" data-step-http-json="headers" data-step-idx="${idx}" aria-label="HTTP Headers JSON" placeholder='{"Authorization":"Bearer {{token}}"}' class="app-textarea font-mono text-xs">${escapeHtml(s.http?.headers ? JSON.stringify(s.http.headers) : '')}</textarea>
              </div>
              ${
                (s.http?.method || 'GET').toUpperCase() === 'POST'
                  ? `<div>
                       <span class="block text-[11px] app-text-muted mb-0.5">Body Template POST (JSON/teks)</span>
                       <textarea rows="2" data-step-http="bodyTemplate" data-step-idx="${idx}" aria-label="Body Template POST" placeholder='{"rm":"{{rm}}"}' class="app-textarea font-mono text-xs">${escapeHtml(s.http?.bodyTemplate || '')}</textarea>
                     </div>`
                  : `<div>
                       <span class="block text-[11px] app-text-muted mb-0.5">Pesan Fallback Jika API Gagal (errorPrompt)</span>
                       <input type="text" data-step-field="errorPrompt" data-step-idx="${idx}" value="${escapeHtml(s.errorPrompt || '')}" aria-label="Pesan fallback jika HTTP gagal" placeholder="Maaf layanan sedang sibuk." class="app-input text-xs" />
                     </div>`
              }
            </div>
            ${
              (s.http?.method || 'GET').toUpperCase() === 'POST'
                ? `<input type="text" data-step-field="errorPrompt" data-step-idx="${idx}" value="${escapeHtml(s.errorPrompt || '')}" aria-label="Pesan fallback jika HTTP gagal" placeholder="Pesan fallback jika HTTP POST gagal (errorPrompt)" class="app-input text-xs" />`
                : ''
            }
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <span class="block text-[11px] app-text-muted mb-0.5">Jika Sukses Ke:</span>
                ${buildNextSelect(String(s.next || ''), 'data-step-field="next" data-step-idx', idx)}
              </div>
              <div>
                <span class="block text-[11px] app-text-muted mb-0.5">Jika Gagal Ke:</span>
                ${buildNextSelect(String(s.errorNext || ''), 'data-step-field="errorNext" data-step-idx', idx)}
              </div>
            </div>`
              : `
            <textarea rows="2" data-rich-editor="compact" data-step-field="prompt" data-step-idx="${idx}" aria-label="Teks balasan langkah ${idx + 1}" placeholder="Tulis pesan / pertanyaan langkah ini..." class="app-textarea text-xs">${escapeHtml(s.prompt || '')}</textarea>`
          }
          ${
            type === 'question'
              ? `
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input type="text" data-step-field="variable" data-step-idx="${idx}" value="${escapeHtml(s.variable || '')}" aria-label="Simpan jawaban ke variabel" placeholder="Nama variabel (mis. rm)" class="app-input font-mono text-xs" />
              ${buildNextSelect(String(s.next || ''), 'data-step-field="next" data-step-idx', idx)}
            </div>`
              : ''
          }
          ${
            type === 'message'
              ? `<div><span class="block text-[11px] app-text-muted mb-0.5">Lanjut Ke Langkah:</span>${buildNextSelect(String(s.next || ''), 'data-step-field="next" data-step-idx', idx)}</div>`
              : ''
          }
          ${
            type === 'handoff'
              ? `<div><span class="block text-[11px] app-text-muted mb-0.5">Durasi Pause Bot (menit)</span><input type="number" min="1" max="1440" data-step-field="handoffMinutes" data-step-idx="${idx}" value="${Number(s.handoffMinutes || 60)}" aria-label="Durasi eskalasi petugas" class="app-input font-mono text-xs w-32" /></div>`
              : ''
          }
          ${
            type === 'menu'
              ? `
            <div class="space-y-1.5 pt-1 border-t border-[var(--border-subtle)]">
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] font-semibold app-text-secondary">Cabang Pilihan Menu</span>
                <button type="button" data-add-branch="${idx}" class="app-btn app-btn-xs app-btn-secondary">+ Cabang</button>
              </div>
              ${branches
                .map(
                  (br, bIdx) => `
                <div class="flex items-center gap-1.5">
                  <input type="text" data-branch-match="${idx}" data-branch-idx="${bIdx}" value="${escapeHtml(br.match ?? '')}" aria-label="Input pemicu cabang (angka, kata, atau regex:...)" placeholder="1 / ya / regex:^poli" class="app-input font-mono text-xs w-32" />
                  ${buildNextSelect(String(br.next || ''), 'data-branch-next', idx, bIdx)}
                  <button type="button" data-del-branch="${idx}" data-branch-idx="${bIdx}" class="app-btn app-btn-xs app-btn-danger shrink-0">x</button>
                </div>`
                )
                .join('')}
              <input type="text" data-step-field="invalidPrompt" data-step-idx="${idx}" value="${escapeHtml(s.invalidPrompt || '')}" aria-label="Pesan pilihan tidak dikenali" placeholder="Pesan jika input tidak cocok (opsional)" class="app-input text-xs" />
            </div>`
              : ''
          }
        </div>`;
      })
      .join('');
    return steps;
  };

  const readFlowStepsFromJsonSafe = () => {
    try {
      const raw = String(byId('flowStepsJsonInput')?.value || '').trim();
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const writeFlowStepsToJsonAndRender = (steps, { renderVisual = true } = {}) => {
    if (byId('flowStepsJsonInput')) {
      byId('flowStepsJsonInput').value = JSON.stringify(steps, null, 2);
    }
    if (renderVisual) syncFlowJsonToVisual(true);
  };

  const setFlowEditorMode = (mode = 'visual') => {
    const isJson = mode === 'json';
    byId('flowVisualBuilderPanel')?.classList.toggle('hidden', isJson);
    byId('flowJsonEditorWrap')?.classList.toggle('hidden', !isJson);
    byId('btnFlowModeVisual')?.classList.toggle('app-btn-primary', !isJson);
    byId('btnFlowModeVisual')?.classList.toggle('app-btn-secondary', isJson);
    byId('btnFlowModeJson')?.classList.toggle('app-btn-primary', isJson);
    byId('btnFlowModeJson')?.classList.toggle('app-btn-secondary', !isJson);
    if (!isJson) syncFlowJsonToVisual(true);
  };

  byId('btnFlowModeVisual')?.addEventListener('click', () => setFlowEditorMode('visual'));
  byId('btnFlowModeJson')?.addEventListener('click', () => setFlowEditorMode('json'));
  byId('flowStepsJsonInput')?.addEventListener('input', debounce(() => syncFlowJsonToVisual(true), 250));

  byId('flowVisualBuilderPanel')?.addEventListener('click', (e) => {
    const addBtn = e.target.closest('[data-add-flow-step]');
    if (addBtn) {
      const type = addBtn.dataset.addFlowStep;
      const steps = readFlowStepsFromJsonSafe();
      const idx = steps.length + 1;
      const id = `${type === 'http_lookup' ? 'api' : type}_${idx}`;
      const template =
        type === 'question'
          ? { id, type: 'question', variable: `var_${idx}`, prompt: 'Silakan ketik jawaban Anda:', next: '' }
          : type === 'menu'
            ? { id, type: 'menu', prompt: 'Pilih layanan:\n1. Layanan A\n2. Petugas', branches: [{ match: '1', next: '' }] }
            : type === 'http_lookup'
              ? { id, type: 'http_lookup', http: { urlTemplate: 'https://simrs.internal.local/api?q={{input}}', method: 'GET', resultVar: 'simrs' }, next: '', errorNext: '' }
              : type === 'handoff'
                ? { id, type: 'handoff', handoffMinutes: 60, prompt: 'Percakapan diteruskan ke petugas kami.' }
                : { id, type: 'message', prompt: 'Informasi layanan kami...' };
      steps.push(template);
      writeFlowStepsToJsonAndRender(steps);
      return;
    }

    const moveBtn = e.target.closest('[data-step-move]');
    if (moveBtn) {
      const idx = Number(moveBtn.dataset.stepIdx);
      const delta = Number(moveBtn.dataset.stepMove);
      const steps = readFlowStepsFromJsonSafe();
      const nextIdx = idx + delta;
      if (idx >= 0 && nextIdx >= 0 && nextIdx < steps.length) {
        const tmp = steps[idx];
        steps[idx] = steps[nextIdx];
        steps[nextIdx] = tmp;
        writeFlowStepsToJsonAndRender(steps);
      }
      return;
    }

    const delBtn = e.target.closest('[data-step-remove]');
    if (delBtn) {
      const idx = Number(delBtn.dataset.stepRemove);
      const steps = readFlowStepsFromJsonSafe();
      steps.splice(idx, 1);
      writeFlowStepsToJsonAndRender(steps);
      return;
    }

    const addBrBtn = e.target.closest('[data-add-branch]');
    if (addBrBtn) {
      const idx = Number(addBrBtn.dataset.addBranch);
      const steps = readFlowStepsFromJsonSafe();
      if (steps[idx]) {
        if (!Array.isArray(steps[idx].branches)) steps[idx].branches = [];
        steps[idx].branches.push({ match: String(steps[idx].branches.length + 1), next: '' });
        writeFlowStepsToJsonAndRender(steps);
      }
      return;
    }

    const delBrBtn = e.target.closest('[data-del-branch]');
    if (delBrBtn) {
      const idx = Number(delBrBtn.dataset.delBranch);
      const bIdx = Number(delBrBtn.dataset.branchIdx);
      const steps = readFlowStepsFromJsonSafe();
      if (steps[idx] && Array.isArray(steps[idx].branches)) {
        steps[idx].branches.splice(bIdx, 1);
        writeFlowStepsToJsonAndRender(steps);
      }
    }
  });

  const handleVisualStepFieldChange = (e) => {
    const target = e.target;
    const steps = readFlowStepsFromJsonSafe();
    if (target.dataset.stepField) {
      const idx = Number(target.dataset.stepIdx);
      const field = target.dataset.stepField;
      if (!steps[idx]) return;
      if (field === 'handoffMinutes') steps[idx][field] = Math.max(1, Number(target.value || 60));
      else steps[idx][field] = target.value;
      if (field === 'type') {
        if (target.value === 'menu' && !Array.isArray(steps[idx].branches)) steps[idx].branches = [{ match: '1', next: '' }];
        if (target.value === 'http_lookup' && !steps[idx].http) steps[idx].http = { urlTemplate: '', method: 'GET', resultVar: 'simrs' };
        writeFlowStepsToJsonAndRender(steps, { renderVisual: true });
      } else {
        writeFlowStepsToJsonAndRender(steps, { renderVisual: field === 'id' });
      }
      return;
    }
    if (target.dataset.stepHttp) {
      const idx = Number(target.dataset.stepIdx);
      const key = target.dataset.stepHttp;
      if (!steps[idx]) return;
      steps[idx].http = steps[idx].http || { method: 'GET', urlTemplate: '', resultVar: 'simrs' };
      if (key === 'timeoutMs') {
        const n = Number(target.value);
        steps[idx].http.timeoutMs = Number.isFinite(n) && n > 0 ? Math.min(20000, Math.max(1000, Math.floor(n))) : 5000;
      } else {
        steps[idx].http[key] = target.value;
      }
      writeFlowStepsToJsonAndRender(steps, { renderVisual: key === 'method' });
      return;
    }
    if (target.dataset.stepHttpJson) {
      const idx = Number(target.dataset.stepIdx);
      const key = target.dataset.stepHttpJson;
      if (!steps[idx]) return;
      const raw = String(target.value || '').trim();
      steps[idx].http = steps[idx].http || { method: 'GET', urlTemplate: '', resultVar: 'simrs' };
      if (!raw) {
        delete steps[idx].http[key];
        writeFlowStepsToJsonAndRender(steps, { renderVisual: false });
      } else {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            steps[idx].http[key] = parsed;
            writeFlowStepsToJsonAndRender(steps, { renderVisual: false });
          }
        } catch {
          // Wait until valid JSON before syncing headers into JSON steps.
        }
      }
      return;
    }
    if (target.dataset.branchMatch !== undefined) {
      const idx = Number(target.dataset.branchMatch);
      const bIdx = Number(target.dataset.branchIdx);
      if (steps[idx]?.branches?.[bIdx]) {
        steps[idx].branches[bIdx].match = target.value;
        writeFlowStepsToJsonAndRender(steps, { renderVisual: false });
      }
      return;
    }
    if (target.dataset.branchNext !== undefined) {
      const idx = Number(target.dataset.branchNext);
      const bIdx = Number(target.dataset.branchIdx);
      if (steps[idx]?.branches?.[bIdx]) {
        steps[idx].branches[bIdx].next = target.value;
        writeFlowStepsToJsonAndRender(steps, { renderVisual: false });
      }
    }
  };
  byId('flowVisualBuilderPanel')?.addEventListener('change', handleVisualStepFieldChange);
  byId('flowVisualBuilderPanel')?.addEventListener('input', (e) => {
    if (e.target.tagName !== 'SELECT' && e.target.dataset.stepField !== 'id') {
      handleVisualStepFieldChange(e);
    }
  });

  const flowSimState = {
    flowId: null,
    draftFlow: null,
    currentStepId: null,
    context: {},
    logs: [],
  };

  const renderFlowSimulatorModal = () => {
    const transcriptEl = byId('flowSimTranscript');
    const ctxPre = byId('flowSimContextPre');
    if (ctxPre) {
      ctxPre.textContent = JSON.stringify(
        {
          currentStepId: flowSimState.currentStepId || '(awal / trigger)',
          context: flowSimState.context,
        },
        null,
        2
      );
    }
    if (!transcriptEl) return;
    if (flowSimState.logs.length === 0) {
      transcriptEl.innerHTML =
        '<p class="app-text-muted text-center py-4">Masukkan kata kunci pemicu flow untuk memulai simulasi percakapan.</p>';
      return;
    }
    transcriptEl.innerHTML = flowSimState.logs
      .map((item) =>
        item.role === 'user'
          ? `<div class="flex justify-end"><div class="app-bubble-outbound rounded-xl px-3 py-1.5 max-w-[85%] break-words">${escapeHtml(item.text)}</div></div>`
          : `<div class="flex justify-start"><div class="app-bubble-inbound rounded-xl px-3 py-1.5 max-w-[85%] whitespace-pre-wrap break-words">${escapeHtml(item.text)}</div></div>`
      )
      .join('');
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  };

  const openFlowSimulator = ({ flowId = null, title = 'Simulasi Draft Flow', draftFlow = null }) => {
    flowSimState.flowId = flowId;
    flowSimState.draftFlow = draftFlow;
    flowSimState.currentStepId = null;
    flowSimState.context = {};
    flowSimState.logs = [];
    if (byId('flowSimTitle')) byId('flowSimTitle').textContent = `Simulasi: ${title}`;
    if (byId('flowSimMeta')) {
      byId('flowSimMeta').textContent = flowId
        ? `Menguji Flow #${flowId} pada mode dry-run (tanpa mutasi DB & tanpa kirim WA).`
        : 'Menguji susunan langkah draft pada form saat ini (dry-run).';
    }
    if (byId('flowSimMessageInput')) {
      const kw = String(draftFlow?.trigger_keyword || '').split(',')[0]?.trim();
      byId('flowSimMessageInput').value = kw || 'halo';
    }
    renderFlowSimulatorModal();
    openModal('flowSimModal');
  };

  byId('btnFlowSimReset')?.addEventListener('click', () => {
    flowSimState.currentStepId = null;
    flowSimState.context = {};
    flowSimState.logs = [];
    renderFlowSimulatorModal();
  });

  byId('flowSimForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const inputEl = byId('flowSimMessageInput');
    const message = inputEl?.value.trim() || '';
    if (!message) return showToast('Ketik pesan simulasi terlebih dahulu', 'warn');
    flowSimState.logs.push({ role: 'user', text: message });
    if (inputEl) inputEl.value = '';
    renderFlowSimulatorModal();

    const btn = byId('btnFlowSimSend');
    if (btn) btn.disabled = true;
    try {
      const body = flowSimState.flowId
        ? {
            flow_id: flowSimState.flowId,
            message,
            current_step_id: flowSimState.currentStepId,
            context: flowSimState.context,
          }
        : {
            ...(flowSimState.draftFlow || {}),
            message,
            current_step_id: flowSimState.currentStepId,
            context: flowSimState.context,
          };
      const res = await apiFetch('/api/flows/test', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const data = res.data || {};
      const replies = Array.isArray(data.replies) ? data.replies : [];
      if (replies.length > 0) {
        replies.forEach((r) => flowSimState.logs.push({ role: 'bot', text: r }));
      } else {
        flowSimState.logs.push({ role: 'bot', text: '[Tidak ada balasan / Flow selesai]' });
      }
      if (data.handoff) {
        flowSimState.logs.push({ role: 'bot', text: `[Eskalasi Human Handoff aktif ${data.handoff.minutes || 60} menit]` });
      }
      flowSimState.currentStepId = data.waitingStepId || null;
      flowSimState.context = data.context || {};
      renderFlowSimulatorModal();
    } catch (err) {
      flowSimState.logs.push({ role: 'bot', text: `Error simulasi: ${err.message}` });
      renderFlowSimulatorModal();
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  let activeStatesFlowId = null;
  const loadFlowStatesIntoModal = async (flowId, flowName = '') => {
    activeStatesFlowId = flowId;
    if (byId('flowStatesTitle')) byId('flowStatesTitle').textContent = `State Aktif: ${flowName || `Flow #${flowId}`}`;
    const listEl = byId('flowStatesList');
    if (listEl) listEl.innerHTML = '<p class="app-text-muted py-4 text-center">Memuat state aktif...</p>';
    openModal('flowStatesModal');
    try {
      const res = await apiFetch(`/api/flows/${encodeURIComponent(flowId)}/states`);
      const rows = Array.isArray(res.data) ? res.data : [];
      if (!listEl) return;
      if (rows.length === 0) {
        listEl.innerHTML = '<p class="app-text-muted py-4 text-center rounded-xl border border-dashed border-[var(--border-subtle)]">Tidak ada percakapan user yang sedang berjalan pada flow ini.</p>';
        return;
      }
      listEl.innerHTML = rows
        .map(
          (st) => `
          <div class="app-subcard p-3 flex items-start justify-between gap-2">
            <div class="min-w-0 space-y-1">
              <p class="font-mono font-bold app-text-primary">${escapeHtml(st.peer_key)} <span class="app-badge app-badge-amber text-[11px] ml-1">${escapeHtml(st.current_step_id)}</span></p>
              <p class="text-[11px] app-text-muted">Kedaluwarsa: ${escapeHtml(formatTime(st.expires_at))}</p>
              <pre class="app-code-block p-1.5 text-[11px] max-h-20 overflow-auto">${escapeHtml(JSON.stringify(st.context || {}))}</pre>
            </div>
            <button type="button" data-reset-flow-peer="${escapeHtml(st.peer_key)}" class="app-btn app-btn-xs app-btn-danger shrink-0">Reset</button>
          </div>`
        )
        .join('');
    } catch (err) {
      if (listEl) listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
    }
  };

  byId('flowStatesList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-reset-flow-peer]');
    if (!btn || !activeStatesFlowId) return;
    try {
      await apiFetch(`/api/flows/${encodeURIComponent(activeStatesFlowId)}/states?peer=${encodeURIComponent(btn.dataset.resetFlowPeer)}`, {
        method: 'DELETE',
      });
      showToast('State percakapan direset', 'info');
      await loadFlowStatesIntoModal(activeStatesFlowId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnClearAllFlowStates')?.addEventListener('click', () => {
    if (!activeStatesFlowId) return;
    openConfirmModal('Reset Semua State Flow', 'Hapus seluruh sesi aktif pengguna pada flow ini?', async () => {
      try {
        await apiFetch(`/api/flows/${encodeURIComponent(activeStatesFlowId)}/states`, { method: 'DELETE' });
        showToast('Semua state flow direset', 'info');
        await loadFlowStatesIntoModal(activeStatesFlowId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  const scheduleFlowStatesLiveReload = debounce(() => {
    if (activeStatesFlowId && !byId('flowStatesModal')?.classList.contains('hidden')) {
      loadFlowStatesIntoModal(activeStatesFlowId);
    }
  }, 300);

  window.addEventListener('gw:flow-session-updated', (e) => {
    const detail = e?.detail;
    if (!activeStatesFlowId || byId('flowStatesModal')?.classList.contains('hidden')) return;
    if (!detail?.flow_id || Number(detail.flow_id) === Number(activeStatesFlowId)) {
      scheduleFlowStatesLiveReload();
    }
  });

  byId('btnTestDraftFlow')?.addEventListener('click', () => {
    let steps = [];
    try {
      steps = JSON.parse(byId('flowStepsJsonInput')?.value || '[]');
    } catch (err) {
      return showToast(`JSON langkah flow tidak valid: ${err.message}`, 'warn');
    }
    if (!Array.isArray(steps) || steps.length === 0) {
      return showToast('Tambahkan minimal 1 langkah flow terlebih dahulu.', 'warn');
    }
    openFlowSimulator({
      title: byId('flowNameInput')?.value.trim() || 'Draft Flow',
      draftFlow: {
        session_id: byId('flowSessionSelect')?.value || '',
        name: byId('flowNameInput')?.value.trim() || 'Draft Flow',
        trigger_type: byId('flowTriggerTypeSelect')?.value || 'keyword',
        trigger_keyword: byId('flowTriggerKeywordInput')?.value.trim() || '',
        timeout_minutes: Math.max(1, Number(byId('flowTimeoutInput')?.value || 30)),
        steps,
      },
    });
  });

  syncFlowJsonToVisual(true);

  byId('btnFlowPresetMenu')?.addEventListener('click', () => {
    if (byId('flowNameInput') && !byId('flowNameInput').value.trim()) {
      byId('flowNameInput').value = 'Menu Layanan RSUD';
    }
    if (byId('flowTriggerKeywordInput') && !byId('flowTriggerKeywordInput').value.trim()) {
      byId('flowTriggerKeywordInput').value = 'menu,info layanan';
    }
    if (byId('flowStepsJsonInput')) {
      byId('flowStepsJsonInput').value = JSON.stringify(
        [
          {
            id: 'menu_utama',
            type: 'menu',
            prompt: 'Selamat datang di RSUD Pariaman.\nBalas angka:\n1. Info Poli\n2. Hubungi Petugas',
            branches: [
              { match: '1', next: 'info_poli' },
              { match: '2', next: 'eskalasi' },
            ],
          },
          { id: 'info_poli', type: 'message', prompt: 'Poliklinik buka Senin-Jumat pukul 08:00-14:00 WIB.' },
          { id: 'eskalasi', type: 'handoff', handoffMinutes: 60, prompt: 'Baik, percakapan diteruskan ke petugas kami. Mohon tunggu sebentar.' },
        ],
        null,
        2
      );
      syncFlowJsonToVisual(true);
    }
  });

  byId('btnFlowPresetSimrs')?.addEventListener('click', () => {
    if (byId('flowNameInput') && !byId('flowNameInput').value.trim()) {
      byId('flowNameInput').value = 'Cek Antrean SIMRS';
    }
    if (byId('flowTriggerKeywordInput') && !byId('flowTriggerKeywordInput').value.trim()) {
      byId('flowTriggerKeywordInput').value = 'cek antrean,status antrean';
    }
    if (byId('flowStepsJsonInput')) {
      byId('flowStepsJsonInput').value = JSON.stringify(
        [
          {
            id: 'tanya_rm',
            type: 'question',
            variable: 'rm',
            prompt: 'Silakan ketik Nomor Rekam Medis (RM) Anda:',
            next: 'api_simrs',
          },
          {
            id: 'api_simrs',
            type: 'http_lookup',
            http: { urlTemplate: 'https://simrs.internal.local/api/antrean?rm={{rm}}', method: 'GET', resultVar: 'simrs' },
            next: 'hasil_antrean',
            errorNext: 'gagal_antrean',
          },
          { id: 'hasil_antrean', type: 'message', prompt: 'Antrean Anda: {{simrs_nomor}} di {{simrs_poli}} ({{simrs_status}}).' },
          { id: 'gagal_antrean', type: 'message', prompt: 'Maaf, data antrean RM {{rm}} belum ditemukan saat ini.' },
        ],
        null,
        2
      );
      syncFlowJsonToVisual(true);
    }
  });

  byId('btnResetFlowForm')?.addEventListener('click', () => {
    if (byId('flowFormId')) byId('flowFormId').value = '';
    if (byId('flowNameInput')) byId('flowNameInput').value = '';
    if (byId('flowTriggerKeywordInput')) byId('flowTriggerKeywordInput').value = '';
    if (byId('flowTimeoutInput')) byId('flowTimeoutInput').value = '30';
    if (byId('flowIsActiveCheck')) byId('flowIsActiveCheck').checked = true;
    if (byId('flowStepsJsonInput')) byId('flowStepsJsonInput').value = '';
    if (byId('btnFlowSubmit')) byId('btnFlowSubmit').textContent = 'Simpan Flow';
    syncFlowJsonToVisual(true);
  });

  byId('btnRefreshFlows')?.addEventListener('click', () => loadFlows());
  byId('btnRefreshSynonyms')?.addEventListener('click', () => loadSmartSynonyms());

  byId('flowForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = byId('flowFormId')?.value.trim() || '';
    const session_id = byId('flowSessionSelect')?.value || '';
    const name = byId('flowNameInput')?.value.trim() || '';
    const trigger_type = byId('flowTriggerTypeSelect')?.value || 'keyword';
    const trigger_keyword = byId('flowTriggerKeywordInput')?.value.trim() || '';
    const timeout_minutes = Math.max(1, Number(byId('flowTimeoutInput')?.value || 30));
    const is_active = Boolean(byId('flowIsActiveCheck')?.checked);
    let steps = [];
    try {
      steps = JSON.parse(byId('flowStepsJsonInput')?.value || '[]');
    } catch (err) {
      return showToast(`JSON langkah flow tidak valid: ${err.message}`, 'warn');
    }
    try {
      if (editId) {
        await apiFetch(`/api/flows/${encodeURIComponent(editId)}`, {
          method: 'PUT',
          body: JSON.stringify({ name, trigger_type, trigger_keyword, timeout_minutes, is_active, steps }),
        });
        showToast('Chatbot flow diperbarui', 'success');
      } else {
        await apiFetch('/api/flows', {
          method: 'POST',
          body: JSON.stringify({ session_id, name, trigger_type, trigger_keyword, timeout_minutes, is_active, steps }),
        });
        showToast('Chatbot flow ditambahkan', 'success');
      }
      byId('btnResetFlowForm')?.click();
      await loadFlows();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('flowsListContainer')?.addEventListener('click', async (e) => {
    const testBtn = e.target.closest('button[data-flow-test]');
    if (testBtn) {
      const f = (state.flows || []).find((x) => String(x.id) === String(testBtn.dataset.flowTest));
      if (f) openFlowSimulator({ flowId: f.id, title: f.name, draftFlow: f });
      return;
    }
    const statesBtn = e.target.closest('button[data-flow-states]');
    if (statesBtn) {
      const f = (state.flows || []).find((x) => String(x.id) === String(statesBtn.dataset.flowStates));
      loadFlowStatesIntoModal(statesBtn.dataset.flowStates, f?.name || '');
      return;
    }
    const editBtn = e.target.closest('button[data-flow-edit]');
    if (editBtn) {
      const f = (state.flows || []).find((x) => String(x.id) === String(editBtn.dataset.flowEdit));
      if (!f) return;
      if (byId('flowFormId')) byId('flowFormId').value = String(f.id);
      if (byId('flowSessionSelect')) byId('flowSessionSelect').value = f.session_id;
      if (byId('flowNameInput')) byId('flowNameInput').value = f.name || '';
      if (byId('flowTriggerTypeSelect')) byId('flowTriggerTypeSelect').value = f.trigger_type || 'keyword';
      if (byId('flowTriggerKeywordInput')) byId('flowTriggerKeywordInput').value = f.trigger_keyword || '';
      if (byId('flowTimeoutInput')) byId('flowTimeoutInput').value = String(f.timeout_minutes || 30);
      if (byId('flowIsActiveCheck')) byId('flowIsActiveCheck').checked = Boolean(f.is_active);
      if (byId('flowStepsJsonInput')) byId('flowStepsJsonInput').value = JSON.stringify(f.steps || [], null, 2);
      if (byId('btnFlowSubmit')) byId('btnFlowSubmit').textContent = 'Simpan Perubahan Flow';
      syncFlowJsonToVisual(true);
      return;
    }
    const delBtn = e.target.closest('button[data-flow-del]');
    if (delBtn) {
      const fid = delBtn.dataset.flowDel;
      openConfirmModal('Hapus Chatbot Flow', 'Hapus alur chatbot multi-langkah ini?', async () => {
        try {
          await apiFetch(`/api/flows/${encodeURIComponent(fid)}`, { method: 'DELETE' });
          showToast('Flow dihapus', 'info');
          await loadFlows();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }
  });

  const resetSynonymForm = () => {
    if (byId('synFormId')) byId('synFormId').value = '';
    if (byId('synCanonicalInput')) byId('synCanonicalInput').value = '';
    if (byId('synWordsInput')) byId('synWordsInput').value = '';
    if (byId('synSessionSelect')) byId('synSessionSelect').value = '';
    window.LiveSelect?.syncSelect(byId('synSessionSelect'));
    byId('btnCancelEditSynonym')?.classList.add('hidden');
    if (byId('btnSynSubmit')) byId('btnSynSubmit').textContent = 'Simpan Sinonim Cerdas';
  };
  byId('btnCancelEditSynonym')?.addEventListener('click', resetSynonymForm);

  byId('synonymForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = byId('synFormId')?.value.trim() || '';
    const session_id = byId('synSessionSelect')?.value || null;
    const canonical_key = byId('synCanonicalInput')?.value.trim() || '';
    const synonyms = byId('synWordsInput')?.value.trim() || '';
    if (!canonical_key || !synonyms) return showToast('Kunci kanonik dan daftar sinonim wajib diisi', 'warn');
    try {
      if (editId) {
        await apiFetch(`/api/smart-synonyms/${encodeURIComponent(editId)}`, {
          method: 'PUT',
          body: JSON.stringify({ session_id, canonical_key, synonyms }),
        });
        showToast('Kamus sinonim diperbarui', 'success');
      } else {
        await apiFetch('/api/smart-synonyms', {
          method: 'POST',
          body: JSON.stringify({ session_id, canonical_key, synonyms }),
        });
        showToast('Kamus sinonim ditambahkan', 'success');
      }
      resetSynonymForm();
      await loadSmartSynonyms();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('synonymsListContainer')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-syn-edit]');
    if (editBtn) {
      const item = (state.smartSynonyms || []).find((x) => String(x.id) === String(editBtn.dataset.synEdit));
      if (!item) return;
      if (byId('synFormId')) byId('synFormId').value = String(item.id);
      if (byId('synSessionSelect')) {
        byId('synSessionSelect').value = item.session_id || '';
        window.LiveSelect?.syncSelect(byId('synSessionSelect'));
      }
      if (byId('synCanonicalInput')) byId('synCanonicalInput').value = item.canonical_key || '';
      if (byId('synWordsInput')) byId('synWordsInput').value = (item.synonyms || []).join(', ');
      byId('btnCancelEditSynonym')?.classList.remove('hidden');
      if (byId('btnSynSubmit')) byId('btnSynSubmit').textContent = 'Simpan Perubahan';
      byId('synonymForm')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    const delBtn = e.target.closest('button[data-syn-del]');
    if (!delBtn) return;
    try {
      await apiFetch(`/api/smart-synonyms/${encodeURIComponent(delBtn.dataset.synDel)}`, { method: 'DELETE' });
      showToast('Sinonim dihapus', 'info');
      await loadSmartSynonyms();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

export async function loadFlows() {
  const listEl = byId('flowsListContainer');
  if (!listEl) return;
  try {
    const res = await apiFetch('/api/flows');
    const rows = res.data || [];
    state.flows = rows;
    state.dirty.flows = false;
    state.loadedFlags.flows = true;
    if (rows.length === 0) {
      listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada chatbot flow terdaftar.</p>';
      return;
    }
    listEl.innerHTML = rows
      .map(
        (f) => `
        <div class="app-subcard p-3.5 flex flex-wrap items-start justify-between gap-2 text-xs">
          <div class="min-w-0 space-y-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="font-bold app-text-primary">${escapeHtml(f.name)}</span>
              <span class="app-badge ${f.is_active ? 'app-badge-emerald' : 'app-badge-neutral'} text-[11px]">${f.is_active ? 'Aktif' : 'Nonaktif'}</span>
              <span class="app-badge app-badge-neutral font-mono text-[11px]">${escapeHtml(f.session_id)}</span>
            </div>
            <p class="font-mono text-[11px] app-text-muted">Pemicu (${escapeHtml(f.trigger_type)}): ${escapeHtml(f.trigger_keyword || 'fallback')} | ${(f.steps || []).length} langkah | Hit: ${Number(f.hit_count || 0)}</p>
          </div>
          <div class="flex flex-wrap gap-1.5 shrink-0">
            <button type="button" data-flow-test="${f.id}" class="app-btn app-btn-xs app-btn-primary">Simulasi</button>
            <button type="button" data-flow-states="${f.id}" class="app-btn app-btn-xs app-btn-secondary">State Aktif</button>
            <button type="button" data-flow-edit="${f.id}" class="app-btn app-btn-xs app-btn-secondary">Ubah</button>
            <button type="button" data-flow-del="${f.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
          </div>
        </div>`
      )
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

export async function loadSmartSynonyms() {
  const listEl = byId('synonymsListContainer');
  if (!listEl) return;
  try {
    const res = await apiFetch('/api/smart-synonyms');
    const rows = res.data || [];
    state.smartSynonyms = rows;
    state.dirty.synonyms = false;
    state.loadedFlags.synonyms = true;
    if (rows.length === 0) {
      listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada kamus sinonim custom.</p>';
      return;
    }
    listEl.innerHTML = rows
      .map(
        (r) => `
        <div class="app-subcard p-2.5 flex items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <p class="font-mono font-bold app-text-primary">${escapeHtml(r.canonical_key)} <span class="app-badge app-badge-neutral text-[11px] ml-1">${escapeHtml(r.session_id || 'Global')}</span></p>
            <p class="text-[11px] app-text-muted truncate">${escapeHtml((r.synonyms || []).join(', '))}</p>
          </div>
          <div class="flex gap-1.5 shrink-0">
            <button type="button" data-syn-edit="${r.id}" class="app-btn app-btn-xs app-btn-secondary">Ubah</button>
            <button type="button" data-syn-del="${r.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
          </div>
        </div>`
      )
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

const scheduleTemplateOptsLiveReload = debounce(() => loadTemplateOptions(), 350);
const scheduleTokenOptsLiveReload = debounce(() => loadMessageTokenOptions({ force: true }), 350);
const scheduleTemplatesLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'otomasi' && state.activeOtomasiSubtab === 'templates') {
    loadTemplates(state.templatesPagination?.page || 1);
  }
}, 350);
const scheduleTokensLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'otomasi' && state.activeOtomasiSubtab === 'tokens') {
    loadMessageTokens(state.tokensPagination?.page || 1);
  }
}, 350);
const scheduleAutoRepliesLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'otomasi' && state.activeOtomasiSubtab === 'autoreply') {
    loadAutoReplies(state.autoRepliesPagination?.page || 1);
  }
}, 350);
const scheduleFlowsLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'otomasi' && state.activeOtomasiSubtab === 'flows') {
    loadFlows();
  }
}, 350);
const scheduleSynonymsLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'otomasi' && state.activeOtomasiSubtab === 'flows') {
    loadSmartSynonyms();
  }
}, 350);

export function handleAutomationChanged(payload) {
  if (!payload || typeof payload !== 'object') return;
  const kind = payload.type || '';
  const onOtomasi = state.activeView === 'otomasi';
  const onComposer = state.activeView === 'kirim' || onOtomasi;

  if (kind === 'template') {
    if (onComposer) scheduleTemplateOptsLiveReload();
    else state.dirty.templateOptions = true;
    if (onOtomasi && state.activeOtomasiSubtab === 'templates') scheduleTemplatesLiveReload();
    else state.dirty.templates = true;
  } else if (kind === 'token') {
    if (onComposer) scheduleTokenOptsLiveReload();
    else state.dirty.tokenOptions = true;
    if (onOtomasi && state.activeOtomasiSubtab === 'tokens') scheduleTokensLiveReload();
    else state.dirty.tokens = true;
  } else if (kind === 'auto_reply') {
    if (onOtomasi && state.activeOtomasiSubtab === 'autoreply') scheduleAutoRepliesLiveReload();
    else state.dirty.autoReplies = true;
  } else if (kind === 'flow') {
    if (onOtomasi && state.activeOtomasiSubtab === 'flows') scheduleFlowsLiveReload();
    else state.dirty.flows = true;
  } else if (kind === 'synonym') {
    if (onOtomasi && state.activeOtomasiSubtab === 'flows') scheduleSynonymsLiveReload();
    else state.dirty.synonyms = true;
  }
}

export function handleFlowSessionUpdated(payload) {
  if (!payload || typeof payload !== 'object') return;
  window.dispatchEvent(new CustomEvent('gw:flow-session-updated', { detail: payload }));
}
