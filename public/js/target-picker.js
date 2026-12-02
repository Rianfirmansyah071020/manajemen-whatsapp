(() => {
  const PAGE_LIMIT = 50;

  function createPickerState() {
    return {
      sessionId: '',
      search: '',
      type: 'all',
      tagId: '',
      selectedOnly: false,
      contacts: [],
      tags: [],
      groups: [],
      groupsNote: '',
      page: 1,
      totalContacts: 0,
      totalPages: 1,
      allContactsLoaded: false,
      loadingMore: false,
      reqSeq: 0,
      lastSessions: [],
      lastApiFetch: null,
      lastOnCounterChange: null,
      selectedContactIds: new Set(),
      selectedContactsMap: new Map(),
      selectedGroupJids: new Set(),
      selectedGroupsMap: new Map(),
      refs: null,
    };
  }

  function rememberContact(picker, c) {
    if (!c) return;
    const cid = Number(c.id);
    if (picker.selectedContactIds.has(cid)) {
      picker.selectedContactsMap.set(cid, c);
    }
  }

  function rememberGroup(picker, g) {
    if (!g) return;
    if (picker.selectedGroupJids.has(g.id)) {
      picker.selectedGroupsMap.set(g.id, g);
    }
  }

  function getSelectedSampleVariables(picker) {
    if (!picker) return null;
    for (const cid of picker.selectedContactIds) {
      const c =
        picker.selectedContactsMap?.get(Number(cid)) ||
        picker.contacts.find((x) => Number(x.id) === Number(cid));
      if (c) {
        return {
          targetLabel: `${c.name || c.phone_number} (${c.phone_number})`,
          variables: {
            nama: c.name || '',
            nomor: c.phone_number,
            keterangan: c.notes || '',
            ...(c.custom_fields || {}),
          },
        };
      }
    }
    for (const jid of picker.selectedGroupJids) {
      const g =
        picker.selectedGroupsMap?.get(jid) ||
        picker.groups.find((x) => x.id === jid);
      const gName = g?.name || jid;
      return {
        targetLabel: `${gName} (${jid})`,
        variables: { nama: gName, nomor: jid, keterangan: 'Grup WhatsApp' },
      };
    }
    return null;
  }

  function getFilteredItems(picker) {
    const tokens = String(picker.search || '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const matchesSearch = (text) => {
      if (tokens.length === 0) return true;
      const lower = String(text || '').toLowerCase();
      return tokens.every((t) => lower.includes(t));
    };

    const sourceGroups = picker.selectedOnly
      ? Array.from(picker.selectedGroupsMap.values())
      : picker.groups;
    const visibleGroups =
      picker.type === 'contacts'
        ? []
        : sourceGroups.filter((g) => {
            if (picker.selectedOnly && !picker.selectedGroupJids.has(g.id)) return false;
            return matchesSearch(`${g.name || ''} ${g.id}`);
          });

    const sourceContacts = picker.selectedOnly
      ? Array.from(picker.selectedContactsMap.values())
      : picker.contacts;
    const visibleContacts =
      picker.type === 'groups'
        ? []
        : sourceContacts.filter((c) => {
            if (picker.selectedOnly && !picker.selectedContactIds.has(Number(c.id))) return false;
            if (picker.allContactsLoaded || picker.selectedOnly) {
              if (picker.tagId && !(c.tags || []).some((t) => String(t.id) === String(picker.tagId))) {
                return false;
              }
              const cfText = Object.entries(c.custom_fields || {})
                .map(([k, v]) => `${k} ${v}`)
                .join(' ');
              const tagText = (c.tags || []).map((t) => t.name).join(' ');
              return matchesSearch(`${c.name || ''} ${c.phone_number || ''} ${c.notes || ''} ${cfText} ${tagText}`);
            }
            return true;
          });

    return { visibleContacts, visibleGroups };
  }

  function updateCounter(picker, onCounterChange) {
    if (!picker?.refs) return;
    const cCount = picker.selectedContactIds.size;
    const gCount = picker.selectedGroupJids.size;
    picker.refs.summary.textContent = `${cCount + gCount} target dipilih (${cCount} kontak, ${gCount} grup WA)`;
    if (typeof onCounterChange === 'function') onCounterChange();
  }

  function renderList(picker, onCounterChange) {
    if (!picker?.refs) return;
    const { escapeHtml } = window.GwUtils;
    const { visibleContacts, visibleGroups } = getFilteredItems(picker);
    const { list, groupsNotice } = picker.refs;

    if (picker.groupsNote && picker.type !== 'contacts') {
      groupsNotice.textContent = picker.groupsNote;
      groupsNotice.classList.remove('hidden');
    } else {
      groupsNotice.textContent = '';
      groupsNotice.classList.add('hidden');
    }

    if (visibleGroups.length === 0 && visibleContacts.length === 0) {
      const emptyMsg = !picker.sessionId
        ? 'Pilih akun WhatsApp pengirim terlebih dahulu.'
        : picker.search || picker.tagId || picker.selectedOnly || picker.type !== 'all'
          ? 'Tidak ada kontak atau grup yang cocok dengan filter pencarian.'
          : 'Belum ada kontak tersimpan pada akun ini. Tambah lewat menu Kontak & Segmen atau pilih mode CSV.';
      list.innerHTML = `<p class="text-xs app-text-muted py-6 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">${escapeHtml(emptyMsg)}</p>`;
      updateCounter(picker, onCounterChange);
      return;
    }

    const parts = [];
    if (visibleGroups.length > 0) {
      parts.push(
        `<p class="text-xs font-bold text-[var(--brand-surface-text)] px-1 pt-0.5">Grup WhatsApp (${visibleGroups.length})</p>`
      );
      visibleGroups.forEach((g) => {
        const isChecked = picker.selectedGroupJids.has(g.id);
        const checked = isChecked ? 'checked' : '';
        const members = g.participantCount ?? g.participantsCount ?? 0;
        const activeCard = isChecked
          ? 'border-[var(--brand-primary)] bg-[var(--brand-surface)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-control)]';
        parts.push(`
          <label class="min-h-[44px] flex items-center gap-2.5 p-2.5 rounded-lg border ${activeCard} cursor-pointer text-xs transition-colors">
            <input type="checkbox" data-pick-group="${escapeHtml(g.id)}" ${checked} class="app-checkbox shrink-0" />
            <span class="w-7 h-7 rounded-lg bg-[var(--brand-surface)] text-[var(--brand-surface-text)] border border-[var(--border-subtle)] flex items-center justify-center shrink-0" aria-hidden="true">
              <i data-lucide="users" class="w-3.5 h-3.5"></i>
            </span>
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="font-semibold app-text-primary break-words">${escapeHtml(g.name || g.id)}</span>
                <span class="app-badge app-badge-emerald text-xs tabular-nums">Grup (${members})</span>
              </div>
              <p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(g.id)}</p>
            </div>
          </label>
        `);
      });
    }

    if (visibleContacts.length > 0) {
      const headerCount = picker.selectedOnly
        ? `${visibleContacts.length} dipilih`
        : `${visibleContacts.length}${picker.totalContacts > visibleContacts.length ? ` / ${picker.totalContacts}` : ''}`;
      parts.push(
        `<p class="text-xs font-bold app-text-secondary px-1 pt-1">Kontak Akun (${escapeHtml(headerCount)})</p>`
      );
      visibleContacts.forEach((c) => {
        const cid = Number(c.id);
        const isChecked = picker.selectedContactIds.has(cid);
        const checked = isChecked ? 'checked' : '';
        const activeCard = isChecked
          ? 'border-[var(--brand-primary)] bg-[var(--brand-surface)]'
          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-control)]';
        const displayName = String(c.name || c.phone_number || '?').trim();
        const initial = displayName.charAt(0).toUpperCase() || '?';
        const tagsStr = (c.tags || []).map((t) => escapeHtml(t.name)).join(', ');
        const cfStr = Object.entries(c.custom_fields || {})
          .slice(0, 3)
          .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`)
          .join(' | ');
        parts.push(`
          <label class="min-h-[44px] flex items-center gap-2.5 p-2.5 rounded-lg border ${activeCard} cursor-pointer text-xs transition-colors">
            <input type="checkbox" data-pick-contact="${cid}" ${checked} class="app-checkbox shrink-0" />
            <span class="w-7 h-7 rounded-lg bg-[var(--bg-subtle)] border border-[var(--border-subtle)] flex items-center justify-center font-mono font-bold text-[11px] app-text-primary shrink-0" aria-hidden="true">${escapeHtml(initial)}</span>
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="font-semibold app-text-primary break-words">${escapeHtml(c.name || c.phone_number)}</span>
                <span class="font-mono text-[11px] app-text-muted">${escapeHtml(c.phone_number)}</span>
              </div>
              ${
                tagsStr || cfStr
                  ? `<p class="text-[11px] app-text-muted truncate">${tagsStr ? `Tag: ${tagsStr}` : ''}${tagsStr && cfStr ? ' | ' : ''}${cfStr}</p>`
                  : ''
              }
            </div>
          </label>
        `);
      });

      const remaining = !picker.selectedOnly ? Math.max(0, picker.totalContacts - picker.contacts.length) : 0;
      if (remaining > 0 && picker.page < picker.totalPages) {
        parts.push(
          `<button type="button" data-picker-show-more ${picker.loadingMore ? 'disabled' : ''} class="app-btn app-btn-sm app-btn-secondary w-full">${
            picker.loadingMore
              ? 'Memuat halaman berikutnya...'
              : `Muat ${Math.min(remaining, PAGE_LIMIT)} kontak lagi (${remaining} tersisa)`
          }</button>`
        );
      }
    }

    list.innerHTML = parts.join('');
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
    updateCounter(picker, onCounterChange);
  }

  async function fetchContactsPage(picker, { page = 1, append = false } = {}) {
    if (!picker.sessionId || !picker.lastApiFetch) return;
    const seq = ++picker.reqSeq;
    if (append) picker.loadingMore = true;

    try {
      const params = new URLSearchParams({
        optedOut: 'false',
        page: String(page),
        limit: String(PAGE_LIMIT),
      });
      if (String(picker.search || '').trim()) params.set('q', String(picker.search).trim());
      if (picker.tagId) params.set('tagId', String(picker.tagId));

      const res = await picker.lastApiFetch(
        `/api/sessions/${encodeURIComponent(picker.sessionId)}/contacts?${params.toString()}`
      );
      if (seq !== picker.reqSeq) return;

      const rows = res.data || [];
      const pg = res.pagination || { page: 1, limit: PAGE_LIMIT, total: rows.length, totalPages: 1 };
      picker.contacts = append ? [...picker.contacts, ...rows] : rows;
      picker.contacts.forEach((c) => rememberContact(picker, c));
      picker.page = pg.page || page;
      picker.totalContacts = pg.total ?? picker.contacts.length;
      picker.totalPages = pg.totalPages || 1;
      picker.allContactsLoaded =
        !String(picker.search || '').trim() &&
        !picker.tagId &&
        picker.page >= picker.totalPages &&
        picker.totalContacts <= PAGE_LIMIT;
    } catch {
      if (seq === picker.reqSeq) {
        picker.contacts = [];
        picker.totalContacts = 0;
        picker.totalPages = 1;
      }
    } finally {
      if (seq === picker.reqSeq) {
        picker.loadingMore = false;
        renderList(picker, picker.lastOnCounterChange);
      }
    }
  }

  function initPanel({ scope, picker, hostEl, onRefreshClick, onCounterChange }) {
    if (!hostEl || !picker || picker.refs) return;
    const { debounce } = window.GwUtils;
    const wrapperCls = scope === 'camp' ? 'app-card p-3.5 space-y-3' : 'app-subcard p-3.5 space-y-3';
    picker.lastOnCounterChange = onCounterChange;

    hostEl.innerHTML = `
      <div class="${wrapperCls}">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p data-picker-summary class="text-xs font-bold app-text-primary tabular-nums">0 target dipilih (0 kontak, 0 grup WA)</p>
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" data-picker-select-all class="app-btn app-btn-xs app-btn-secondary text-[var(--brand-surface-text)] border-[var(--brand-primary)]">Pilih Tampil</button>
            <button type="button" data-picker-clear class="app-btn app-btn-xs app-btn-secondary">Kosongkan</button>
            <button type="button" data-picker-refresh class="app-btn app-btn-xs app-btn-secondary">Muat Ulang</button>
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
          <div class="relative sm:col-span-5">
            <i data-lucide="search" class="w-3.5 h-3.5 app-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true"></i>
            <input type="search" data-picker-search placeholder="Cari nama, nomor kontak, atau nama grup..." class="app-input pl-8 text-xs" />
          </div>
          <select data-picker-type aria-label="Filter tipe target" class="app-input sm:col-span-3 text-xs">
            <option value="all">Kontak &amp; Grup</option>
            <option value="contacts">Kontak Saja</option>
            <option value="groups">Grup WA Saja</option>
          </select>
          <select data-picker-tag aria-label="Filter tag kontak" class="app-input sm:col-span-4 text-xs">
            <option value="">Semua Tag</option>
          </select>
        </div>
        <label class="min-h-[44px] inline-flex items-center gap-2 text-xs font-medium app-text-secondary cursor-pointer">
          <input type="checkbox" data-picker-selected-only class="app-checkbox" />
          <span>Hanya tampilkan target yang dipilih</span>
        </label>
        <p data-picker-groups-notice class="hidden app-alert-amber px-3 py-2 text-xs font-medium"></p>
        <div data-picker-list class="app-scroll-thin max-h-64 overflow-y-auto space-y-1.5 pr-1"></div>
      </div>
    `;

    const refs = {
      summary: hostEl.querySelector('[data-picker-summary]'),
      searchInput: hostEl.querySelector('[data-picker-search]'),
      typeSelect: hostEl.querySelector('[data-picker-type]'),
      tagSelect: hostEl.querySelector('[data-picker-tag]'),
      selectedOnlyCheck: hostEl.querySelector('[data-picker-selected-only]'),
      groupsNotice: hostEl.querySelector('[data-picker-groups-notice]'),
      list: hostEl.querySelector('[data-picker-list]'),
    };
    picker.refs = refs;

    if (window.LiveSelect) window.LiveSelect.enhanceAll(hostEl);

    const runFilterQuery = () => {
      if (picker.allContactsLoaded || picker.selectedOnly || picker.type === 'groups') {
        renderList(picker, onCounterChange);
      } else {
        fetchContactsPage(picker, { page: 1, append: false });
      }
    };
    const debouncedSearch = debounce(runFilterQuery, 280);

    refs.searchInput.addEventListener('input', () => {
      picker.search = refs.searchInput.value;
      debouncedSearch();
    });
    refs.typeSelect.addEventListener('change', () => {
      picker.type = refs.typeSelect.value || 'all';
      if (picker.type !== 'groups' && !picker.allContactsLoaded && picker.contacts.length === 0 && picker.sessionId) {
        fetchContactsPage(picker, { page: 1, append: false });
      } else {
        renderList(picker, onCounterChange);
      }
    });
    refs.tagSelect.addEventListener('change', () => {
      picker.tagId = refs.tagSelect.value || '';
      runFilterQuery();
    });
    refs.selectedOnlyCheck.addEventListener('change', () => {
      picker.selectedOnly = Boolean(refs.selectedOnlyCheck.checked);
      renderList(picker, onCounterChange);
    });

    hostEl.querySelector('[data-picker-select-all]').addEventListener('click', () => {
      const { visibleContacts, visibleGroups } = getFilteredItems(picker);
      visibleContacts.forEach((c) => {
        const cid = Number(c.id);
        picker.selectedContactIds.add(cid);
        picker.selectedContactsMap.set(cid, c);
      });
      visibleGroups.forEach((g) => {
        picker.selectedGroupJids.add(g.id);
        picker.selectedGroupsMap.set(g.id, g);
      });
      renderList(picker, onCounterChange);
    });
    hostEl.querySelector('[data-picker-clear]').addEventListener('click', () => {
      picker.selectedContactIds.clear();
      picker.selectedContactsMap.clear();
      picker.selectedGroupJids.clear();
      picker.selectedGroupsMap.clear();
      renderList(picker, onCounterChange);
    });
    hostEl.querySelector('[data-picker-refresh]').addEventListener('click', onRefreshClick);

    refs.list.addEventListener('click', (e) => {
      const moreBtn = e.target.closest('button[data-picker-show-more]');
      if (moreBtn && !picker.loadingMore && picker.page < picker.totalPages) {
        fetchContactsPage(picker, { page: picker.page + 1, append: true });
      }
    });

    refs.list.addEventListener('change', (e) => {
      const contactCb = e.target.closest('input[data-pick-contact]');
      if (contactCb) {
        const cid = Number(contactCb.dataset.pickContact);
        if (contactCb.checked) {
          picker.selectedContactIds.add(cid);
          const item = picker.contacts.find((c) => Number(c.id) === cid);
          if (item) picker.selectedContactsMap.set(cid, item);
        } else {
          picker.selectedContactIds.delete(cid);
          picker.selectedContactsMap.delete(cid);
        }
        updateCounter(picker, onCounterChange);
        return;
      }
      const groupCb = e.target.closest('input[data-pick-group]');
      if (groupCb) {
        const jid = groupCb.dataset.pickGroup;
        if (groupCb.checked) {
          picker.selectedGroupJids.add(jid);
          const item = picker.groups.find((g) => g.id === jid);
          if (item) picker.selectedGroupsMap.set(jid, item);
        } else {
          picker.selectedGroupJids.delete(jid);
          picker.selectedGroupsMap.delete(jid);
        }
        updateCounter(picker, onCounterChange);
      }
    });
  }

  async function loadData({ picker, sid, sessions, apiFetch, keepSelection = false, onCounterChange }) {
    const { escapeHtml } = window.GwUtils;
    if (!picker) return;
    if (!keepSelection || picker.sessionId !== sid) {
      picker.selectedContactIds.clear();
      picker.selectedContactsMap.clear();
      picker.selectedGroupJids.clear();
      picker.selectedGroupsMap.clear();
      picker.search = '';
      picker.tagId = '';
      picker.type = 'all';
      picker.selectedOnly = false;
      if (picker.refs) {
        picker.refs.searchInput.value = '';
        picker.refs.typeSelect.value = 'all';
        picker.refs.tagSelect.value = '';
        picker.refs.selectedOnlyCheck.checked = false;
      }
    }
    picker.sessionId = sid || '';
    picker.lastSessions = sessions || [];
    picker.lastApiFetch = apiFetch;
    picker.lastOnCounterChange = onCounterChange;
    picker.page = 1;
    picker.allContactsLoaded = false;

    if (!sid) {
      picker.contacts = [];
      picker.tags = [];
      picker.groups = [];
      picker.totalContacts = 0;
      picker.totalPages = 1;
      picker.groupsNote = '';
      if (picker.refs) picker.refs.tagSelect.innerHTML = '<option value="">Semua Tag</option>';
      renderList(picker, onCounterChange);
      return;
    }

    const seq = ++picker.reqSeq;
    const targetSession = (sessions || []).find((s) => s.session_id === sid);
    const isConnected = targetSession && (targetSession.runtime_status || targetSession.status) === 'connected';

    try {
      const contactParams = new URLSearchParams({
        optedOut: 'false',
        page: '1',
        limit: String(PAGE_LIMIT),
      });
      if (String(picker.search || '').trim()) contactParams.set('q', String(picker.search).trim());
      if (picker.tagId) contactParams.set('tagId', String(picker.tagId));

      const [tagsRes, contactsPage1, groupsRes] = await Promise.all([
        apiFetch(`/api/sessions/${encodeURIComponent(sid)}/tags`),
        apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts?${contactParams.toString()}`),
        apiFetch(`/api/sessions/${encodeURIComponent(sid)}/groups?limit=100`).catch(() => ({ data: [], failed: true })),
      ]);
      if (seq !== picker.reqSeq) return;

      const pg = contactsPage1.pagination || {
        page: 1,
        limit: PAGE_LIMIT,
        total: (contactsPage1.data || []).length,
        totalPages: 1,
      };
      picker.tags = tagsRes.data || [];
      picker.contacts = contactsPage1.data || [];
      picker.page = pg.page || 1;
      picker.totalContacts = pg.total ?? picker.contacts.length;
      picker.totalPages = pg.totalPages || 1;
      picker.allContactsLoaded =
        !String(picker.search || '').trim() &&
        !picker.tagId &&
        picker.page >= picker.totalPages &&
        picker.totalContacts <= PAGE_LIMIT;

      picker.contacts.forEach((c) => rememberContact(picker, c));

      if (groupsRes.failed) {
        picker.groups = [];
        picker.groupsNote = 'Gagal mengambil daftar grup WA dari sesi.';
      } else {
        picker.groups = groupsRes.data || [];
        picker.groups.forEach((g) => rememberGroup(picker, g));
        if (picker.groups.length === 0) {
          picker.groupsNote = groupsRes.synced
            ? 'Semua grup WA tersinkron telah dihapus (atau akun belum tergabung ke grup). Klik Sinkron Grup WA untuk menyinkronkan ulang.'
            : isConnected
              ? 'Akun belum tergabung di grup WhatsApp manapun.'
              : 'Belum ada grup tersinkron. Hubungkan akun lalu klik Sinkron Grup WA di menu Kontak & Segmen.';
        } else {
          picker.groupsNote = '';
        }
      }

      if (picker.refs) {
        const prevTag = picker.tagId;
        picker.refs.tagSelect.innerHTML =
          '<option value="">Semua Tag</option>' +
          picker.tags
            .map((t) => `<option value="${t.id}">${escapeHtml(t.name)} (${t.contact_count || 0})</option>`)
            .join('');
        if (picker.tags.some((t) => String(t.id) === String(prevTag))) {
          picker.refs.tagSelect.value = prevTag;
        } else {
          picker.tagId = '';
        }
      }
    } catch {
      if (seq !== picker.reqSeq) return;
      picker.contacts = [];
      picker.tags = [];
      picker.groups = [];
      picker.totalContacts = 0;
      picker.totalPages = 1;
      picker.groupsNote = 'Gagal memuat kontak/grup akun.';
    }
    if (seq === picker.reqSeq) renderList(picker, onCounterChange);
  }

  window.GwTargetPicker = {
    createPickerState,
    getSelectedSampleVariables,
    getFilteredItems,
    updateCounter,
    renderList,
    initPanel,
    loadData,
  };
})();
