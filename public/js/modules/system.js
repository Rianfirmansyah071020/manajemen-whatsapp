import { state } from './state.js';
import {
  animatePanelEntrance,
  byId,
  createRequestTracker,
  initPaginationBar,
  openConfirmModal,
  refreshIcons,
  setTabActive,
  showToast,
  syncPaginationBar,
} from './ui.js';
import { apiFetch, downloadAuthorizedFile, uploadAuthorizedFormData } from './api.js';
import { loadSessions } from './sessions.js';
import { renderRegistrationPolicyUi } from './home.js';
import { loadInboxUnreadSummary } from './history.js';
import { syncDashboardHash } from './router.js';

const { debounce, escapeHtml, formatTime, formatUptime, parseIsoOrSqliteUtc } = window.GwUtils;

const usersTracker = createRequestTracker();
const auditTracker = createRequestTracker();

let tlsOverviewState = {
  envHosts: [],
  dbHosts: [],
  effectiveHosts: [],
  allowAllInternalEnv: false,
  allowAllInternalDb: false,
  trustSystemCa: true,
  customCaConfigured: false,
};

function renderTlsHostsOverview() {
  const summaryBox = byId('tlsTrustStatusSummary');
  const listBox = byId('tlsHostsList');
  if (summaryBox) {
    const badges = [
      `<span class="app-badge ${tlsOverviewState.trustSystemCa ? 'app-badge-emerald' : 'app-badge-neutral'} text-[11px]">System CA: ${tlsOverviewState.trustSystemCa ? 'Aktif' : 'Nonaktif'}</span>`,
      ...(tlsOverviewState.customCaConfigured
        ? ['<span class="app-badge app-badge-indigo text-[11px]">Custom CA (.env): Aktif</span>']
        : []),
      ...(tlsOverviewState.allowAllInternalEnv
        ? ['<span class="app-badge app-badge-amber text-[11px]">.env Bypass Semua IP LAN Aktif</span>']
        : []),
    ];
    summaryBox.innerHTML = badges.join('');
  }
  if (!listBox) return;

  const envSet = new Set(tlsOverviewState.envHosts);
  const dbSet = new Set(tlsOverviewState.dbHosts);
  const rows = tlsOverviewState.effectiveHosts || [];
  if (rows.length === 0) {
    listBox.innerHTML =
      '<p class="text-[11px] app-text-muted">Belum ada IP/host LAN dalam daftar pengecualian TLS (semua memakai System/Custom CA).</p>';
    return;
  }
  listBox.innerHTML = rows
    .map((host) => {
      const fromDb = dbSet.has(host);
      const fromEnv = envSet.has(host);
      return `
        <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
          <div class="min-w-0 flex flex-wrap items-center gap-1.5">
            <span class="font-mono font-bold app-text-primary">${escapeHtml(host)}</span>
            ${fromDb ? '<span class="app-badge app-badge-sky text-[11px]">Dashboard</span>' : ''}
            ${fromEnv ? '<span class="app-badge app-badge-amber text-[11px]">Dari .env</span>' : ''}
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-probe-tls-host="${escapeHtml(host)}" class="app-btn app-btn-xs app-btn-secondary">Uji TLS</button>
            ${
              fromDb
                ? `<button type="button" data-remove-tls-host="${escapeHtml(host)}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>`
                : '<span class="text-[11px] app-text-muted">Ubah di .env</span>'
            }
          </div>
        </div>`;
    })
    .join('');
}

async function loadTlsHostsOverview() {
  try {
    const res = await apiFetch('/api/system/tls-hosts');
    const data = res.data || {};
    tlsOverviewState = {
      envHosts: Array.isArray(data.envHosts) ? data.envHosts : [],
      dbHosts: Array.isArray(data.dbHosts) ? data.dbHosts : [],
      effectiveHosts: Array.isArray(data.effectiveHosts) ? data.effectiveHosts : [],
      allowAllInternalEnv: Boolean(data.allowAllInternalEnv),
      allowAllInternalDb: Boolean(data.allowAllInternalDb),
      trustSystemCa: data.trustSystemCa !== false,
      customCaConfigured: Boolean(data.customCaConfigured),
    };
    if (byId('setAllowInsecureTlsHosts')) {
      byId('setAllowInsecureTlsHosts').value = tlsOverviewState.dbHosts.join(',');
    }
    renderTlsHostsOverview();
  } catch (err) {
    const listBox = byId('tlsHostsList');
    if (listBox) listBox.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

async function saveDbTlsHosts(nextHosts, toastMessage) {
  const res = await apiFetch('/api/system/settings', {
    method: 'PUT',
    body: JSON.stringify({ allow_insecure_tls_hosts: nextHosts.join(',') }),
  });
  const savedStr = String(res.data?.allow_insecure_tls_hosts || '');
  if (byId('setAllowInsecureTlsHosts')) byId('setAllowInsecureTlsHosts').value = savedStr;
  await loadTlsHostsOverview();
  if (toastMessage) showToast(toastMessage, 'success');
}

async function probeTlsHost(rawHost) {
  const host = String(rawHost || '').trim();
  if (!host) return showToast('Masukkan IP atau hostname LAN terlebih dahulu', 'warn');
  const box = byId('tlsProbeResultBox');
  if (box) {
    box.classList.remove('hidden');
    box.innerHTML = '<p class="text-[11px] app-text-muted">Menguji koneksi dan sertifikat TLS ke host tujuan...</p>';
  }
  try {
    const res = await apiFetch('/api/system/tls-hosts/probe', {
      method: 'POST',
      body: JSON.stringify({ host }),
    });
    const d = res.data || {};
    if (!box) return;
    const isTracked = (tlsOverviewState.effectiveHosts || []).includes(d.host);
    const statusBadge = d.trustedByCa
      ? '<span class="app-badge app-badge-emerald text-[11px]">Terpercaya oleh Root CA</span>'
      : d.reachable
        ? `<span class="app-badge app-badge-amber text-[11px]">Perlu Pengecualian / Install CA (${escapeHtml(d.errorCode || 'TLS')})</span>`
        : `<span class="app-badge app-badge-danger text-[11px]">Gagal Terhubung (${escapeHtml(d.errorCode || 'ERR')})</span>`;
    const metaLines = [
      d.issuer ? `Issuer: ${escapeHtml(d.issuer)}` : null,
      d.subject ? `Subject: ${escapeHtml(d.subject)}` : null,
      d.subjectAltName ? `SAN: ${escapeHtml(d.subjectAltName)}` : null,
      d.validTo ? `Berlaku s.d.: ${escapeHtml(d.validTo)}` : null,
    ].filter(Boolean);
    box.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="font-mono font-bold app-text-primary">${escapeHtml(d.host || host)}</span>
          <span class="text-[11px] app-text-muted">(IP: ${escapeHtml(d.resolvedIp || '-')})</span>
          ${statusBadge}
        </div>
        ${
          !d.trustedByCa && d.reachable && !isTracked && d.host
            ? `<button type="button" data-quick-add-tls-host="${escapeHtml(d.host)}" class="app-btn app-btn-xs app-btn-primary">Tambahkan ke Daftar</button>`
            : ''
        }
      </div>
      ${
        d.trustedByCa
          ? '<p class="text-[11px] text-[var(--emerald-text)]">Sertifikat HTTPS host ini sudah dipercaya System/Custom CA dan aman tanpa bypass verifikasi TLS.</p>'
          : d.errorMessage
            ? `<p class="text-[11px] app-text-secondary">${escapeHtml(d.errorMessage)}</p>`
            : ''
      }
      ${metaLines.length > 0 ? `<p class="font-mono text-[11px] app-text-muted break-all">${metaLines.join(' | ')}</p>` : ''}
    `;
  } catch (err) {
    if (box) {
      box.classList.remove('hidden');
      box.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
    } else {
      showToast(err.message, 'error');
    }
  }
}

export function switchSistemSubtab(tab) {
  const valid = ['users', 'settings', 'metrics'].includes(tab) ? tab : 'users';
  state.activeSistemSubtab = valid;
  if (state.activeView === 'sistem') syncDashboardHash('sistem', valid);
  const tabUsers = byId('tabSistemUsers');
  const tabSettings = byId('tabSistemSettings');
  const tabMetrics = byId('tabSistemMetrics');
  const map = { users: tabUsers, settings: tabSettings, metrics: tabMetrics };
  setTabActive([tabUsers, tabSettings, tabMetrics].filter(Boolean), (b) => b === map[valid]);
  const panelMap = {
    users: byId('sistemUsersPanel'),
    settings: byId('sistemSettingsPanel'),
    metrics: byId('sistemMetricsPanel'),
  };
  Object.entries(panelMap).forEach(([k, panel]) => {
    if (!panel) return;
    const show = k === valid;
    const wasHidden = panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !show);
    if (show && wasHidden) animatePanelEntrance(panel);
  });
  if (state.activeView === 'sistem') {
    if (valid === 'users') {
      loadUsersForAdmin(state.usersPagination.page || 1);
    } else {
      loadSystemAdminData();
    }
  }
  window.dispatchEvent(new CustomEvent('gw:subtab-changed'));
}

function renderUserAssignmentOptions(currentAssignments = []) {
  const box = byId('userSessionAssignmentsBox');
  if (!box) return;
  if (state.sessions.length === 0) {
    box.innerHTML = '<p class="text-xs app-text-muted">Belum ada sesi WhatsApp tersedia.</p>';
    return;
  }
  const assignedMap = new Map(currentAssignments.map((item) => [item.session_id, item.permission || 'operator']));
  box.innerHTML = state.sessions
    .map((s) => {
      const perm = assignedMap.get(s.session_id) || 'none';
      return `
        <div class="flex items-center justify-between gap-2 text-xs">
          <label for="assignSess_${escapeHtml(s.session_id)}" class="font-medium app-text-primary truncate cursor-pointer">${escapeHtml(s.account_name)} <span class="font-mono app-text-muted">(${escapeHtml(s.session_id)})</span></label>
          <select id="assignSess_${escapeHtml(s.session_id)}" data-assign-session="${escapeHtml(s.session_id)}" class="app-input w-44 text-xs shrink-0">
            <option value="none" ${perm === 'none' ? 'selected' : ''}>Tidak ada akses</option>
            <option value="viewer" ${perm === 'viewer' ? 'selected' : ''}>Viewer (Baca)</option>
            <option value="agent" ${perm === 'agent' ? 'selected' : ''}>Agent (Inbox)</option>
            <option value="operator" ${perm === 'operator' ? 'selected' : ''}>Operator</option>
            <option value="owner" ${perm === 'owner' ? 'selected' : ''}>Owner</option>
          </select>
        </div>
      `;
    })
    .join('');
}

export function resetUserForm() {
  byId('userFormId').value = '';
  byId('userFormTitle').textContent = 'Tambah Pengguna Baru';
  const uname = byId('userInputUsername');
  uname.value = '';
  uname.disabled = false;
  byId('userInputFullName').value = '';
  byId('userInputPassword').value = '';
  byId('userPasswordHint').textContent = '(min. 6 karakter)';
  byId('userInputRole').value = 'user';
  byId('userInputCanCreate').checked = true;
  byId('userInputMaxSessions').value = '3';
  byId('userInputIsActive').checked = true;
  byId('userFormError').classList.add('hidden');
  byId('btnUserFormSubmit').textContent = 'Simpan Pengguna';
  renderUserAssignmentOptions([]);
}

function populateUserFormForEdit(userId) {
  const user = state.users.find((u) => u.id === Number(userId));
  if (!user) return;
  byId('userFormId').value = String(user.id);
  byId('userFormTitle').textContent = `Ubah Pengguna: ${user.username}`;
  const uname = byId('userInputUsername');
  uname.value = user.username;
  uname.disabled = true;
  byId('userInputFullName').value = user.full_name;
  byId('userInputPassword').value = '';
  byId('userPasswordHint').textContent = '(kosongkan jika tidak diubah)';
  byId('userInputRole').value = user.role;
  byId('userInputCanCreate').checked = Boolean(user.can_create_sessions);
  byId('userInputMaxSessions').value = String(user.max_sessions ?? 3);
  byId('userInputIsActive').checked = Boolean(user.is_active);
  byId('userFormError').classList.add('hidden');
  byId('btnUserFormSubmit').textContent = 'Perbarui Pengguna';
  renderUserAssignmentOptions(user.sessions || []);
  byId('userForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderUsersList() {
  syncPaginationBar(byId('usersPaginationBar'), state.usersPagination, state.users.length, 'pengguna');
  const container = byId('usersListContainer');
  if (!container) return;
  if (state.users.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Tidak ada pengguna yang cocok dengan filter.</p>';
    return;
  }

  container.innerHTML = state.users
    .map((u) => {
      const lockedDt = parseIsoOrSqliteUtc(u.locked_until);
      const isLocked = Boolean(lockedDt && lockedDt.getTime() > Date.now());
      const badgeCls = u.role === 'admin' ? 'app-badge app-badge-emerald' : 'app-badge app-badge-neutral';
      const quotaText =
        u.role === 'admin'
          ? 'Akses penuh semua sesi'
          : u.can_create_sessions
            ? `Pola A + Pola B (kuota: ${u.max_sessions === 0 ? 'bebas' : u.max_sessions})`
            : 'Hanya Pola A (ditugaskan Admin)';

      const rawName = String(u.full_name || u.username || '?').trim();
      const initials = rawName
        .split(/\s+/)
        .slice(0, 2)
        .map((p) => p.charAt(0).toUpperCase())
        .join('') || 'OP';
      return `
        <div class="app-subcard p-3.5 space-y-2.5">
          <div class="flex items-start justify-between gap-2">
            <div class="flex items-center gap-2.5 min-w-0">
              <span class="w-9 h-9 rounded-full ${u.role === 'admin' ? 'bg-[var(--brand-surface)] text-[var(--brand-surface-text)] border-[var(--brand-border-soft)]' : 'bg-[var(--bg-surface)] app-text-primary border-[var(--border-subtle)]'} border flex items-center justify-center font-mono font-bold text-xs shrink-0" aria-hidden="true">${escapeHtml(initials)}</span>
              <div class="min-w-0">
                <p class="text-sm font-bold app-text-primary break-words">${escapeHtml(u.full_name)} <span class="font-mono text-xs font-normal app-text-muted">(@${escapeHtml(u.username)})</span></p>
                <p class="text-xs app-text-secondary">${escapeHtml(quotaText)}</p>
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 shrink-0">
              ${isLocked ? '<span class="app-badge app-badge-danger text-[11px]">Terkunci</span>' : ''}
              <span class="${badgeCls} text-[11px]">${u.role === 'admin' ? 'Admin' : 'Pengguna'}${u.is_active ? '' : ' (Nonaktif)'}</span>
            </div>
          </div>
          <p class="text-xs app-text-muted break-words">
            Sesi ditugaskan: ${u.sessions && u.sessions.length > 0 ? u.sessions.map((s) => `${escapeHtml(s.session_id)} (${escapeHtml(s.permission)})`).join(', ') : 'Belum ada'}
          </p>
          <div class="flex flex-wrap gap-2">
            <button type="button" data-user-edit="${u.id}" class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="pencil" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Ubah</span></button>
            ${
              u.totp_enabled
                ? `<button type="button" data-user-reset-2fa="${u.id}" data-user-name="${escapeHtml(u.username)}" class="app-btn app-btn-xs app-btn-secondary"><i data-lucide="shield-off" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Reset 2FA</span></button>`
                : ''
            }
            ${
              isLocked
                ? `<button type="button" data-user-unlock="${u.id}" data-user-name="${escapeHtml(u.username)}" class="app-btn app-btn-xs app-btn-amber"><i data-lucide="unlock" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Buka Kunci</span></button>`
                : ''
            }
            <button type="button" data-user-delete="${u.id}" data-user-name="${escapeHtml(u.username)}" class="app-btn app-btn-xs app-btn-danger"><i data-lucide="trash-2" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i><span>Hapus</span></button>
          </div>
        </div>
      `;
    })
    .join('');
  refreshIcons(container);
}

export async function loadUsersForAdmin(page = 1) {
  const token = usersTracker.next();
  const container = byId('usersListContainer');
  if (container && state.users.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat daftar pengguna...</p>';
  }

  const limit = Number(state.usersPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('userSearchInput')?.value.trim() || '';
  const roleVal = byId('userRoleFilter')?.value || '';
  const activeVal = byId('userActiveFilter')?.value ?? '';
  if (qVal) params.set('q', qVal);
  if (roleVal) params.set('role', roleVal);
  if (activeVal !== '') params.set('isActive', activeVal);

  try {
    const res = await apiFetch(`/api/users?${params.toString()}`, {
      signal: usersTracker.signal(),
    });
    if (!usersTracker.isLatest(token)) return;
    state.dirty.users = false;
    state.loadedFlags.users = true;
    state.users = res.data || [];
    state.usersPagination = res.pagination || {
      page,
      limit,
      total: state.users.length,
      totalPages: 1,
    };
    renderUsersList();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !usersTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)]">Gagal memuat pengguna: ${escapeHtml(err.message)}</p>`;
    }
  }
}

export function renderAuditLogs() {
  syncPaginationBar(
    byId('auditLogsPaginationBar'),
    state.auditLogsPagination,
    state.auditLogs.length,
    'log audit'
  );

  const container = byId('auditLogsContainer');
  if (!container) return;
  if (state.auditLogs.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-6 text-center rounded-lg border border-dashed border-[var(--border-subtle)]">Belum ada aktivitas audit sesuai filter.</p>';
    return;
  }

  const rowsHtml = state.auditLogs
    .map(
      (a) => `
        <tr>
          <td class="font-mono text-[11px] app-text-muted whitespace-nowrap tabular-nums">${escapeHtml(formatTime(a.created_at))}</td>
          <td class="min-w-[140px]">
            <div class="font-mono font-semibold app-text-primary">${escapeHtml(a.action)}</div>
            <div class="text-[11px] app-text-muted">Aktor: ${escapeHtml(a.actor)}${a.ip_address ? ` | IP: ${escapeHtml(a.ip_address)}` : ''}</div>
          </td>
          <td class="min-w-[180px] max-w-md break-words">
            ${a.target ? `<span class="font-mono font-medium app-text-primary">${escapeHtml(a.target)}</span>` : ''}
            ${a.detail ? `<span class="app-text-secondary">${a.target ? ' | ' : ''}${escapeHtml(a.detail)}</span>` : !a.target ? '-' : ''}
          </td>
        </tr>
      `
    )
    .join('');

  container.innerHTML = `
    <div class="app-table-wrap app-scroll-thin">
      <table class="app-table">
        <thead>
          <tr>
            <th>Waktu</th>
            <th>Aksi &amp; Aktor</th>
            <th>Target &amp; Keterangan</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}

export async function loadAuditLogs(page = 1) {
  const token = auditTracker.next();
  const container = byId('auditLogsContainer');
  if (container && state.auditLogs.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-4">Memuat log audit...</p>';
  }

  const limit = Number(state.auditLogsPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('auditSearchInput')?.value.trim() || '';
  const actVal = byId('auditActionFilter')?.value.trim() || '';
  const actorVal = byId('auditActorFilter')?.value.trim() || '';
  const dfVal = byId('auditDateFrom')?.value || '';
  const dtVal = byId('auditDateTo')?.value || '';
  if (qVal) params.set('q', qVal);
  if (actVal) params.set('action', actVal);
  if (actorVal) params.set('actor', actorVal);
  if (dfVal) params.set('dateFrom', dfVal);
  if (dtVal) params.set('dateTo', dtVal);

  try {
    const res = await apiFetch(`/api/system/audit-logs?${params.toString()}`, {
      signal: auditTracker.signal(),
    });
    if (!auditTracker.isLatest(token)) return;
    state.dirty.auditLogs = false;
    state.loadedFlags.auditLogs = true;
    state.auditLogs = res.data || [];
    state.auditLogsPagination = res.pagination || {
      page,
      limit,
      total: state.auditLogs.length,
      totalPages: 1,
    };
    renderAuditLogs();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !auditTracker.isLatest(token)) return;
    if (container) {
      container.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">Gagal memuat log audit: ${escapeHtml(err.message)}</p>`;
    }
  }
}

async function loadBackupHistory() {
  const container = byId('backupHistoryContainer');
  if (!container) return;
  try {
    const res = await apiFetch('/api/system/backups?limit=15');
    const rows = res.data?.backups || [];
    state.systemBackups = rows;
    if (rows.length === 0) {
      container.innerHTML = '<p class="text-[11px] app-text-muted">Belum ada arsip backup tersimpan di server.</p>';
      return;
    }
    container.innerHTML = rows
      .map((b) => {
        const kb = Math.max(1, Math.round(Number(b.size_bytes || 0) / 1024));
        const fmt = b.format || (b.encrypted ? 'db.gz.enc' : 'db.gz');
        const fmtBadge =
          fmt === 'db.gz.enc' || b.encrypted
            ? '<span class="app-badge app-badge-emerald text-[11px]">AES-256</span>'
            : fmt === 'db'
              ? '<span class="app-badge app-badge-indigo text-[11px]">SQLite</span>'
              : '<span class="app-badge app-badge-neutral text-[11px]">GZIP</span>';
        const triggerBadge =
          b.trigger_type === 'pre_import'
            ? '<span class="app-badge app-badge-amber text-[11px]">Safety Pre-Import</span>'
            : b.trigger_type === 'pre_restore'
              ? '<span class="app-badge app-badge-amber text-[11px]">Safety Pre-Restore</span>'
              : '';
        const statusBadge =
          b.status === 'completed'
            ? ''
            : '<span class="app-badge app-badge-danger text-[11px]">Gagal</span>';
        const shaShort = b.sha256 ? ` | SHA-256 ${escapeHtml(String(b.sha256).slice(0, 12))}` : '';
        const schemaTag = b.schema_version ? ` | Skema v${escapeHtml(b.schema_version)}` : '';
        return `
          <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
            <div class="min-w-0 flex-1">
              <p class="font-mono text-[11px] font-semibold app-text-primary truncate">${escapeHtml(b.filename)}</p>
              <p class="text-[11px] app-text-muted tabular-nums" title="${b.sha256 ? `SHA-256: ${escapeHtml(b.sha256)}` : ''}">${escapeHtml(formatTime(b.created_at))} | ${kb} KB | ${escapeHtml(b.trigger_type)}${schemaTag}${shaShort} ${fmtBadge} ${triggerBadge} ${statusBadge}</p>
            </div>
            <div class="flex items-center gap-1 shrink-0">
              ${
                b.status === 'completed'
                  ? b.file_available === false
                    ? '<span class="app-badge app-badge-amber text-[11px]">File hilang dari disk</span>'
                    : `<button type="button" data-download-backup-id="${b.id}" data-backup-name="${escapeHtml(b.filename)}" class="app-btn app-btn-xs app-btn-secondary">Unduh</button>
                       <button type="button" data-restore-backup-id="${b.id}" data-restore-backup-name="${escapeHtml(b.filename)}" class="app-btn app-btn-xs app-btn-amber">Restore</button>`
                  : ''
              }
              <button type="button" data-delete-backup-id="${b.id}" data-backup-name="${escapeHtml(b.filename)}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
            </div>
          </div>`;
      })
      .join('');
  } catch (err) {
    container.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

const importWizardState = {
  step: 1,
  selectedFile: null,
  prepareData: null,
  commitData: null,
};

function setImportWizardError(stepNum, message = '') {
  const errEl = byId(stepNum === 2 ? 'backupImportStep2Error' : 'backupImportStep1Error');
  if (!errEl) return;
  if (message) {
    errEl.textContent = message;
    errEl.classList.remove('hidden');
  } else {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function setImportWizardStep(stepNum) {
  importWizardState.step = stepNum;
  byId('backupImportStep1')?.classList.toggle('hidden', stepNum !== 1);
  byId('backupImportStep2')?.classList.toggle('hidden', stepNum !== 2);
  byId('backupImportStep3')?.classList.toggle('hidden', stepNum !== 3);

  const pills = [
    byId('importWizardStepPill1'),
    byId('importWizardStepPill2'),
    byId('importWizardStepPill3'),
  ];
  pills.forEach((pill, idx) => {
    if (!pill) return;
    const n = idx + 1;
    const active = n === stepNum;
    const completed = n < stepNum;
    pill.className = active
      ? 'rounded-lg border border-[var(--brand-primary)] bg-[var(--brand-surface)] text-[var(--brand-surface-text)] px-3 py-2 font-semibold'
      : completed
        ? 'rounded-lg border border-[var(--emerald-text)] bg-[var(--emerald-surface)] text-[var(--emerald-text)] px-3 py-2 font-semibold'
        : 'rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] app-text-muted px-3 py-2 font-medium';
  });

  const expBadge = byId('backupImportExpiresLabel');
  if (expBadge) {
    if (stepNum === 2 && importWizardState.prepareData?.expiresAt) {
      expBadge.textContent = `Staging aktif s.d. ${formatTime(importWizardState.prepareData.expiresAt)}`;
      expBadge.classList.remove('hidden');
    } else {
      expBadge.classList.add('hidden');
    }
  }
  refreshIcons();
}

function updateSelectedImportFileMeta(file) {
  importWizardState.selectedFile = file || null;
  const metaEl = byId('backupImportFileMeta');
  if (!metaEl) return;
  if (!file) {
    metaEl.textContent = 'Mendukung .db (SQLite), .db.gz (GZIP), dan .db.gz.enc (WABK1 AES-256-GCM)';
    return;
  }
  const sizeKb = Math.max(1, Math.round(Number(file.size || 0) / 1024));
  metaEl.textContent = `Terpilih: ${file.name} (${sizeKb} KB)`;
}

function renderImportPreview(preview) {
  importWizardState.prepareData = preview;
  const badgesEl = byId('backupImportPreviewBadges');
  if (badgesEl) {
    const schemaInfo = preview.schema || {};
    const pendingCount = Array.isArray(schemaInfo.pendingMigrations) ? schemaInfo.pendingMigrations.length : 0;
    const schemaLabel = pendingCount > 0
      ? `Skema v${schemaInfo.candidateVersion || '-'} -> v${schemaInfo.appVersion || '-'} (+${pendingCount} migrasi)`
      : `Skema v${schemaInfo.candidateVersion || '-'} (Cocok)`;
    badgesEl.innerHTML = [
      `<span class="app-badge app-badge-emerald text-[11px]">Integritas: ${escapeHtml(preview.integrity || 'ok')}</span>`,
      `<span class="app-badge app-badge-indigo text-[11px]">Format: .${escapeHtml(preview.detectedFormat || 'db')}</span>`,
      `<span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(schemaLabel)}</span>`,
      `<span class="app-badge app-badge-neutral text-[11px] font-mono" title="Archive SHA-256: ${escapeHtml(preview.archiveSha256 || '')}">SHA-256: ${escapeHtml(String(preview.archiveSha256 || '').slice(0, 16))}</span>`,
    ].join('');
  }

  const tbody = byId('backupImportComparisonBody');
  if (tbody) {
    const rows = Array.isArray(preview.comparison) ? preview.comparison : [];
    tbody.innerHTML = rows
      .map((row) => {
        const delta = Number(row.delta || 0);
        const deltaText = delta > 0 ? `+${delta}` : String(delta);
        const deltaClass =
          delta > 0
            ? 'text-[var(--emerald-text)] font-semibold'
            : delta < 0
              ? 'text-[var(--amber-text)] font-semibold'
              : 'app-text-muted';
        return `
          <tr>
            <td class="px-3 py-2 font-medium app-text-primary">${escapeHtml(row.label || row.table)} <span class="font-mono text-[11px] app-text-muted">(${escapeHtml(row.table)})</span></td>
            <td class="px-3 py-2 text-right font-mono app-text-secondary">${Number(row.currentCount || 0)}</td>
            <td class="px-3 py-2 text-right font-mono font-semibold app-text-primary">${Number(row.importCount || 0)}</td>
            <td class="px-3 py-2 text-right font-mono ${deltaClass}">${escapeHtml(deltaText)}</td>
          </tr>`;
      })
      .join('');
  }

  const confirmInput = byId('backupImportConfirmInput');
  if (confirmInput) confirmInput.value = '';
  setImportWizardError(2, '');
  setImportWizardStep(2);
}

function renderImportCommitResult(result) {
  importWizardState.commitData = result;
  const summaryEl = byId('backupImportResultSummary');
  if (summaryEl) {
    const migratedCount = Array.isArray(result.pendingMigrationsApplied) ? result.pendingMigrationsApplied.length : 0;
    summaryEl.innerHTML = `
      <p class="font-bold">Impor database selesai dan aktif: ${escapeHtml(result.importedFrom || 'database.db')}</p>
      <p class="text-[11px]">Format terverifikasi: <span class="font-mono">${escapeHtml(result.detectedFormat || '-')}</span> | Versi skema aktif: <span class="font-mono">v${escapeHtml(result.schemaVersionAfter || '-')}</span> | Migrasi tambahan diterapkan: ${migratedCount}</p>
    `;
  }
  const safety = result.safetyBackup || {};
  const safetyNameEl = byId('backupImportSafetyFilename');
  const safetyShaEl = byId('backupImportSafetySha');
  if (safetyNameEl) safetyNameEl.textContent = safety.filename || '-';
  if (safetyShaEl) safetyShaEl.textContent = safety.sha256 || '-';

  const dlBtn = byId('btnDownloadSafetyBackup');
  const rbBtn = byId('btnRollbackSafetyBackup');
  const hasSafetyId = Number.isInteger(Number(safety.id)) && Number(safety.id) > 0;
  if (dlBtn) {
    dlBtn.disabled = !hasSafetyId;
    dlBtn.dataset.safetyId = hasSafetyId ? String(safety.id) : '';
    dlBtn.dataset.safetyFilename = safety.filename || 'pre-import-safety.db.gz';
  }
  if (rbBtn) {
    rbBtn.disabled = !safety.filename;
    rbBtn.dataset.safetyId = hasSafetyId ? String(safety.id) : '';
    rbBtn.dataset.safetyFilename = safety.filename || '';
  }
  setImportWizardStep(3);
}

function resetImportWizard() {
  importWizardState.prepareData = null;
  importWizardState.commitData = null;
  updateSelectedImportFileMeta(null);
  const fileInput = byId('backupImportFileInput');
  if (fileInput) fileInput.value = '';
  const keyInput = byId('backupImportDecryptKey');
  if (keyInput) keyInput.value = '';
  const confirmInput = byId('backupImportConfirmInput');
  if (confirmInput) confirmInput.value = '';
  byId('backupImportProgressWrap')?.classList.add('hidden');
  setImportWizardError(1, '');
  setImportWizardError(2, '');
  setImportWizardStep(1);
}

export async function loadGlobalBlocklist(page = 1) {
  const container = byId('globalBlocklistList');
  if (!container) return;
  const limit = Number(state.blocklistPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const qVal = byId('globalBlocklistSearch')?.value.trim() || '';
  if (qVal) params.set('q', qVal);
  try {
    const res = await apiFetch(`/api/system/blocklist?${params.toString()}`);
    const rows = Array.isArray(res.data) ? res.data : [];
    state.dirty.blocklist = false;
    state.loadedFlags.blocklist = true;
    state.blocklistPagination = res.pagination || { page, limit, total: rows.length, totalPages: 1 };
    syncPaginationBar(byId('globalBlocklistPaginationBar'), state.blocklistPagination, rows.length, 'nomor diblokir');
    if (rows.length === 0) {
      container.innerHTML = '<p class="text-[11px] app-text-muted">Belum ada nomor dalam Global Blocklist.</p>';
      return;
    }
    container.innerHTML = rows
      .map(
        (r) => `
        <div class="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
          <div class="min-w-0">
            <span class="font-mono font-bold app-text-primary">${escapeHtml(r.phone_number)}</span>
            <span class="app-badge app-badge-neutral text-[11px] ml-1.5">${escapeHtml(r.source || 'manual')}</span>
            ${r.reason ? `<span class="text-[11px] app-text-muted ml-1.5">${escapeHtml(r.reason)}</span>` : ''}
          </div>
          <button type="button" data-remove-blocklist="${escapeHtml(r.phone_number)}" class="app-btn app-btn-xs app-btn-secondary shrink-0">Hapus</button>
        </div>`
      )
      .join('');
  } catch (err) {
    container.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

async function loadGatewayLogFiles() {
  const box = byId('systemLogFilesContainer');
  if (!box) return;
  try {
    const res = await apiFetch('/api/system/logs/files');
    const files = res.data?.files || [];
    if (files.length === 0) {
      box.innerHTML = '<p class="text-[11px] app-text-muted">Belum ada berkas log teks tersimpan.</p>';
      return;
    }
    box.innerHTML = files
      .map((f) => {
        const kb = Math.max(1, Math.round(Number(f.sizeBytes || 0) / 1024));
        return `
          <div class="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
            <div class="min-w-0">
              <p class="font-mono text-[11px] font-semibold app-text-primary truncate">${escapeHtml(f.filename)}</p>
              <p class="text-[11px] app-text-muted tabular-nums">${kb} KB | ${escapeHtml(formatTime(f.modifiedAt))}</p>
            </div>
            <button type="button" data-download-sys-log="${escapeHtml(f.filename)}" class="app-btn app-btn-xs app-btn-secondary shrink-0">Unduh</button>
          </div>`;
      })
      .join('');
  } catch (err) {
    box.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

export async function loadSystemAdminData() {
  try {
    const [settingsRes, metricsRes] = await Promise.all([
      apiFetch('/api/system/settings'),
      apiFetch('/api/system/metrics'),
    ]);

    const cfg = settingsRes.data || {};
    state.dirty.settings = false;
    state.loadedFlags.settings = true;
    state.systemSettings = cfg;
    byId('setMinDelay').value = cfg.queue_min_delay_ms ?? '2500';
    byId('setMaxDelay').value = cfg.queue_max_delay_ms ?? '5500';
    byId('setRetentionDays').value = cfg.log_retention_days ?? '90';
    byId('setAutoPrune').checked = cfg.auto_prune_enabled === 'true';
    byId('setMaxMediaDiskMb').value = cfg.max_media_disk_mb ?? '0';
    byId('setAdminAlertDiskMb').value = cfg.admin_alert_disk_mb ?? '0';
    byId('setAdminAlertWebhookUrl').value = cfg.admin_alert_webhook_url ?? '';
    if (byId('setAdminAlertWaNumber')) byId('setAdminAlertWaNumber').value = cfg.admin_alert_wa_number ?? '';
    if (byId('setAdminAlertWaSessionId')) byId('setAdminAlertWaSessionId').value = cfg.admin_alert_wa_session_id ?? '';
    byId('setStrictMediaMagic').checked = cfg.strict_media_magic === 'true';
    byId('setBatchEvery').value = cfg.batch_cooldown_every ?? '0';
    byId('setBatchCooldownMs').value = cfg.batch_cooldown_ms ?? '30000';
    byId('setQuietHoursEnabled').checked = cfg.quiet_hours_enabled === 'true';
    byId('setQuietStart').value = cfg.quiet_hours_start ?? '21:00';
    byId('setQuietEnd').value = cfg.quiet_hours_end ?? '07:00';
    byId('setTypingSim').checked = cfg.typing_simulation_enabled !== 'false';
    byId('setAutoOptOutEnabled').checked = cfg.auto_optout_enabled !== 'false';
    byId('setGlobalOptOutEnabled').checked = cfg.global_optout_enabled === 'true';
    byId('setAutoOptOutKeywords').value = cfg.auto_optout_keywords ?? 'STOP,BERHENTI,UNSUB,UNSUBSCRIBE';
    if (byId('setAutoOptOutResubKeywords')) {
      byId('setAutoOptOutResubKeywords').value = cfg.auto_optout_resubscribe_keywords ?? 'MULAI,AKTIFKAN,SUBSCRIBE';
    }
    if (byId('setAutoOptOutReply')) byId('setAutoOptOutReply').value = cfg.auto_optout_reply ?? '';
    if (byId('setAutoResubReply')) byId('setAutoResubReply').value = cfg.auto_resubscribe_reply ?? '';
    if (byId('setHumanHandoffMinutes')) byId('setHumanHandoffMinutes').value = cfg.human_handoff_minutes ?? '60';
    if (byId('setHumanHandoffOnManualReply')) {
      byId('setHumanHandoffOnManualReply').checked = cfg.human_handoff_on_manual_reply === 'true';
    }
    if (byId('setAiFallbackEnabled')) byId('setAiFallbackEnabled').checked = cfg.ai_fallback_enabled === 'true';
    if (byId('setAiFallbackUrl')) byId('setAiFallbackUrl').value = cfg.ai_fallback_webhook_url ?? '';
    if (byId('setAutoBackupEnabled')) byId('setAutoBackupEnabled').checked = cfg.auto_backup_enabled === 'true';
    if (byId('setAutoBackupEncrypt')) byId('setAutoBackupEncrypt').checked = cfg.auto_backup_encrypt === 'true';
    if (byId('setAutoBackupIntervalHours')) byId('setAutoBackupIntervalHours').value = cfg.auto_backup_interval_hours ?? '24';
    if (byId('setAutoBackupKeepCount')) byId('setAutoBackupKeepCount').value = cfg.auto_backup_keep_count ?? '14';
    if (byId('setAutoBackupCron')) byId('setAutoBackupCron').value = cfg.auto_backup_cron ?? '';
    if (byId('setMaxBrowserRssMb')) byId('setMaxBrowserRssMb').value = cfg.max_browser_rss_mb ?? '0';
    if (byId('setChromiumCachePruneEnabled')) byId('setChromiumCachePruneEnabled').checked = cfg.chromium_cache_prune_enabled !== 'false';
    if (byId('setAllowInsecureTlsHosts')) byId('setAllowInsecureTlsHosts').value = cfg.allow_insecure_tls_hosts ?? '';
    if (byId('setAllowInsecureInternalTls')) byId('setAllowInsecureInternalTls').checked = cfg.allow_insecure_internal_tls === 'true';
    loadBackupHistory();
    loadGatewayLogFiles();
    loadGlobalBlocklist(1);
    loadTlsHostsOverview();
    byId('setDefaultDailyLimit').value = cfg.default_daily_limit ?? '0';
    byId('setAllowRegistration').checked = cfg.allow_public_registration !== 'false';
    byId('setRegCanCreate').checked = cfg.registration_default_can_create !== 'false';
    byId('setRegMaxSessions').value = cfg.registration_default_max_sessions ?? '3';

    const m = metricsRes.data || {};
    const chart = Array.isArray(m.dailyChart) ? m.dailyChart : [];
    const maxBar = Math.max(
      1,
      ...chart.map((d) => Number(d.sent || 0) + Number(d.failed || 0) + Number(d.inbound || 0))
    );
    const chartRows =
      chart.length === 0
        ? '<p class="app-text-muted pt-2">Belum ada lalu lintas pesan 7 hari terakhir.</p>'
        : `<div class="space-y-2.5 pt-3 border-t border-[var(--border-subtle)]"><div class="flex flex-wrap items-center justify-between gap-2"><p class="font-bold app-text-primary">Tren Lalu Lintas Pesan 7 Hari Terakhir</p><div class="flex flex-wrap items-center gap-2.5 text-[11px] font-mono app-text-muted"><span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-[var(--brand-primary)]" aria-hidden="true"></span>K: Keluar</span><span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-[var(--brand-cyan)]" aria-hidden="true"></span>M: Masuk</span><span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-[var(--danger-solid)]" aria-hidden="true"></span>G: Gagal</span></div></div>${chart
            .map((d) => {
              const sentCount = Number(d.sent || 0);
              const inboundCount = Number(d.inbound || 0);
              const failedCount = Number(d.failed || 0);
              const total = sentCount + inboundCount + failedCount;
              let sentPct = total > 0 ? Math.round((sentCount / maxBar) * 100) : 0;
              let inboundPct = total > 0 ? Math.round((inboundCount / maxBar) * 100) : 0;
              let failedPct = total > 0 ? Math.round((failedCount / maxBar) * 100) : 0;
              const sumPct = sentPct + inboundPct + failedPct;
              if (sumPct > 100) {
                const over = sumPct - 100;
                if (sentPct >= inboundPct && sentPct >= failedPct) sentPct = Math.max(0, sentPct - over);
                else if (inboundPct >= failedPct) inboundPct = Math.max(0, inboundPct - over);
                else failedPct = Math.max(0, failedPct - over);
              }
              return `<div class="grid grid-cols-12 items-center gap-2 font-mono text-[11px] tabular-nums"><span class="col-span-3 app-text-secondary truncate">${escapeHtml(d.day)}</span><div class="col-span-5 h-3 app-horizon-capsule-track overflow-hidden flex"><div class="h-full bg-[var(--brand-primary)] app-bar-grow" style="width:${sentPct}%"></div><div class="h-full bg-[var(--brand-cyan)]" style="width:${inboundPct}%"></div><div class="h-full bg-[var(--danger-solid)]" style="width:${failedPct}%"></div></div><span class="col-span-4 text-right app-text-muted">K:${sentCount} M:${inboundCount} G:${failedCount}</span></div>`;
            })
            .join('')}</div>`;

    byId('systemMetricsDetailBox').innerHTML = `
      <dl class="grid grid-cols-2 gap-3 pb-2 tabular-nums">
        <div>
          <dt class="app-text-muted">Node.js &amp; Uptime</dt>
          <dd class="font-mono font-semibold app-text-primary">${escapeHtml(m.nodeVersion || '-')} | ${escapeHtml(formatUptime(m.uptimeSeconds))}</dd>
        </div>
        <div>
          <dt class="app-text-muted">Memori RSS / Heap</dt>
          <dd class="font-mono font-semibold app-text-primary">${m.memoryUsageMB?.rss ?? 0} MB / ${m.memoryUsageMB?.heapUsed ?? 0} MB</dd>
        </div>
        <div>
          <dt class="app-text-muted">Browser &amp; SQLite</dt>
          <dd class="font-mono font-semibold app-text-primary">${m.activeBrowsers ?? 0} aktif | ${m.database?.sizeMB ?? 0} MB</dd>
        </div>
        <div>
          <dt class="app-text-muted">Disk Media &amp; Auth</dt>
          <dd class="font-mono font-semibold app-text-primary">Media ${m.disk?.mediaMB ?? 0} MB (${m.disk?.mediaFileCount ?? 0} file) | Auth/Cache ${(Number(m.disk?.authMB || 0) + Number(m.disk?.cacheMB || 0)).toFixed(2)} MB | Total ${m.disk?.totalMB ?? 0} MB</dd>
        </div>
        <div>
          <dt class="app-text-muted">Mesin Antrean</dt>
          <dd class="font-mono font-semibold app-text-primary">${escapeHtml(m.queueMode || '-')} (${escapeHtml(m.redis?.reason || '-')})</dd>
        </div>
        <div>
          <dt class="app-text-muted">Webhook &amp; Circuit Breaker</dt>
          <dd class="font-mono font-semibold app-text-primary">Sukses ${m.webhooks?.deliveredTotal ?? m.webhooks?.delivered ?? 0} | Gagal ${m.webhooks?.failedTotal ?? m.webhooks?.failed ?? 0} | Circuit Open ${m.webhooks?.openCircuits ?? 0}</dd>
        </div>
      </dl>
      ${chartRows}
    `;

    await loadAuditLogs(state.auditLogsPagination.page);
  } catch (err) {
    byId('systemMetricsDetailBox').innerHTML = `<p class="text-xs text-[var(--danger-text)]">Gagal memuat metrik: ${escapeHtml(err.message)}</p>`;
  }
}

export function bindSystemEvents() {
  initPaginationBar(byId('usersPaginationBar'), {
    idPrefix: 'users',
    defaultLimit: state.usersPagination.limit,
    ariaLabel: 'Navigasi halaman daftar pengguna',
    onPageChange: (page) => loadUsersForAdmin(page),
    onLimitChange: (limit) => {
      state.usersPagination.limit = limit;
      loadUsersForAdmin(1);
    },
  });

  initPaginationBar(byId('auditLogsPaginationBar'), {
    idPrefix: 'audit',
    defaultLimit: state.auditLogsPagination.limit,
    ariaLabel: 'Navigasi halaman log audit',
    onPageChange: (page) => loadAuditLogs(page),
    onLimitChange: (limit) => {
      state.auditLogsPagination.limit = limit;
      loadAuditLogs(1);
    },
  });

  initPaginationBar(byId('globalBlocklistPaginationBar'), {
    idPrefix: 'blocklist',
    defaultLimit: state.blocklistPagination.limit,
    ariaLabel: 'Navigasi halaman blocklist global',
    onPageChange: (page) => loadGlobalBlocklist(page),
    onLimitChange: (limit) => {
      state.blocklistPagination.limit = limit;
      loadGlobalBlocklist(1);
    },
  });

  byId('globalBlocklistSearch')?.addEventListener('input', debounce(() => loadGlobalBlocklist(1), 300));
  byId('btnRefreshGatewayLogs')?.addEventListener('click', loadGatewayLogFiles);
  byId('systemLogFilesContainer')?.addEventListener('click', (e) => {
    const dlBtn = e.target.closest('button[data-download-sys-log]');
    if (!dlBtn) return;
    const fname = dlBtn.dataset.downloadSysLog;
    if (fname) downloadAuthorizedFile(`/api/system/logs/files/${encodeURIComponent(fname)}`, fname);
  });

  byId('tabSistemUsers')?.addEventListener('click', () => switchSistemSubtab('users'));
  byId('tabSistemSettings')?.addEventListener('click', () => switchSistemSubtab('settings'));
  byId('tabSistemMetrics')?.addEventListener('click', () => switchSistemSubtab('metrics'));

  const debouncedUsersFilter = debounce(() => loadUsersForAdmin(1), 300);
  byId('userSearchInput')?.addEventListener('input', debouncedUsersFilter);
  byId('userRoleFilter')?.addEventListener('change', () => loadUsersForAdmin(1));
  byId('userActiveFilter')?.addEventListener('change', () => loadUsersForAdmin(1));

  const debouncedAuditFilter = debounce(() => loadAuditLogs(1), 300);
  byId('auditSearchInput')?.addEventListener('input', debouncedAuditFilter);
  byId('auditActionFilter')?.addEventListener('input', debouncedAuditFilter);
  byId('auditActorFilter')?.addEventListener('input', debouncedAuditFilter);
  byId('auditDateFrom')?.addEventListener('change', () => loadAuditLogs(1));
  byId('auditDateTo')?.addEventListener('change', () => loadAuditLogs(1));

  byId('btnResetUserForm')?.addEventListener('click', resetUserForm);

  byId('usersListContainer')?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('button[data-user-edit]');
    if (editBtn) return populateUserFormForEdit(editBtn.dataset.userEdit);
    const unlockBtn = e.target.closest('button[data-user-unlock]');
    if (unlockBtn) {
      const uid = unlockBtn.dataset.userUnlock;
      const uname = unlockBtn.dataset.userName;
      openConfirmModal('Buka Kunci Akun', `Reset penguncian login akun "${uname}" sekarang?`, async () => {
        try {
          await apiFetch(`/api/users/${encodeURIComponent(uid)}/unlock`, { method: 'POST' });
          showToast(`Kunci akun ${uname} dibuka`, 'success');
          await loadUsersForAdmin(state.usersPagination.page);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      return;
    }
    const reset2faBtn = e.target.closest('button[data-user-reset-2fa]');
    if (reset2faBtn) {
      const uid = reset2faBtn.dataset.userReset2fa;
      const uname = reset2faBtn.dataset.userName;
      openConfirmModal(
        'Reset Autentikasi 2FA',
        `Nonaktifkan 2FA (TOTP) akun "${uname}"? Pengguna harus mengaktifkan ulang jika diperlukan.`,
        async () => {
          try {
            await apiFetch(`/api/users/${encodeURIComponent(uid)}/reset-2fa`, { method: 'POST' });
            showToast(`2FA akun ${uname} di-reset`, 'success');
            await loadUsersForAdmin(state.usersPagination.page);
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
      return;
    }
    const delBtn = e.target.closest('button[data-user-delete]');
    if (delBtn) {
      const uid = delBtn.dataset.userDelete;
      const uname = delBtn.dataset.userName;
      openConfirmModal(
        'Hapus Pengguna',
        `Hapus akun pengguna "${uname}"? Aksesnya ke semua sesi WhatsApp akan dicabut.`,
        async () => {
          try {
            await apiFetch(`/api/users/${uid}`, { method: 'DELETE' });
            showToast(`Pengguna ${uname} dihapus`, 'success');
            await loadUsersForAdmin(state.usersPagination.page);
            await loadSessions({ silent: true });
          } catch (err) {
            showToast(err.message, 'error');
          }
        }
      );
    }
  });

  byId('userForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = byId('userFormError');
    const submitBtn = byId('btnUserFormSubmit');
    errEl.classList.add('hidden');
    const editingId = byId('userFormId').value;
    const username = byId('userInputUsername').value.trim();
    const full_name = byId('userInputFullName').value.trim();
    const password = byId('userInputPassword').value;
    const role = byId('userInputRole').value;
    const can_create_sessions = byId('userInputCanCreate').checked;
    const max_sessions = Number(byId('userInputMaxSessions').value || 0);
    const is_active = byId('userInputIsActive').checked;

    const session_assignments = [];
    byId('userSessionAssignmentsBox')
      .querySelectorAll('select[data-assign-session]')
      .forEach((sel) => {
        if (sel.value !== 'none') {
          session_assignments.push({ session_id: sel.dataset.assignSession, permission: sel.value });
        }
      });

    submitBtn.disabled = true;
    try {
      if (!editingId) {
        await apiFetch('/api/users', {
          method: 'POST',
          body: JSON.stringify({
            username,
            full_name,
            password,
            role,
            can_create_sessions,
            max_sessions,
            is_active,
            session_assignments,
          }),
        });
        showToast(`Pengguna ${username} berhasil dibuat`, 'success');
      } else {
        await apiFetch(`/api/users/${editingId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            full_name,
            ...(password ? { password } : {}),
            role,
            can_create_sessions,
            max_sessions,
            is_active,
            session_assignments,
          }),
        });
        showToast(`Data pengguna ${username} diperbarui`, 'success');
      }
      resetUserForm();
      await loadUsersForAdmin(1);
      await loadSessions({ silent: true });
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      showToast(err.message, 'error');
    } finally {
      submitBtn.disabled = false;
    }
  });

  byId('settingsForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const allowReg = byId('setAllowRegistration').checked;
      const regCanCreate = byId('setRegCanCreate').checked;
      const regMaxSessions = Math.max(0, Number(byId('setRegMaxSessions').value || 0));
      await apiFetch('/api/system/settings', {
        method: 'PUT',
        body: JSON.stringify({
          queue_min_delay_ms: Number(byId('setMinDelay').value),
          queue_max_delay_ms: Number(byId('setMaxDelay').value),
          log_retention_days: Number(byId('setRetentionDays').value),
          auto_prune_enabled: byId('setAutoPrune').checked,
          max_media_disk_mb: Math.max(0, Number(byId('setMaxMediaDiskMb').value || 0)),
          admin_alert_disk_mb: Math.max(0, Number(byId('setAdminAlertDiskMb').value || 0)),
          admin_alert_webhook_url: byId('setAdminAlertWebhookUrl').value.trim(),
          admin_alert_wa_number: byId('setAdminAlertWaNumber')?.value.trim() || '',
          admin_alert_wa_session_id: byId('setAdminAlertWaSessionId')?.value || '',
          strict_media_magic: byId('setStrictMediaMagic').checked,
          batch_cooldown_every: Number(byId('setBatchEvery').value || 0),
          batch_cooldown_ms: Number(byId('setBatchCooldownMs').value || 0),
          quiet_hours_enabled: byId('setQuietHoursEnabled').checked,
          quiet_hours_start: byId('setQuietStart').value || '21:00',
          quiet_hours_end: byId('setQuietEnd').value || '07:00',
          typing_simulation_enabled: byId('setTypingSim').checked,
          auto_optout_enabled: byId('setAutoOptOutEnabled').checked,
          global_optout_enabled: byId('setGlobalOptOutEnabled').checked,
          auto_optout_keywords: byId('setAutoOptOutKeywords').value.trim() || 'STOP,BERHENTI',
          auto_optout_resubscribe_keywords: byId('setAutoOptOutResubKeywords')?.value.trim() || 'MULAI,AKTIFKAN,SUBSCRIBE',
          auto_optout_reply: byId('setAutoOptOutReply')?.value.trim() || '',
          auto_resubscribe_reply: byId('setAutoResubReply')?.value.trim() || '',
          human_handoff_minutes: Math.max(1, Number(byId('setHumanHandoffMinutes')?.value || 60)),
          human_handoff_on_manual_reply: Boolean(byId('setHumanHandoffOnManualReply')?.checked),
          ai_fallback_enabled: Boolean(byId('setAiFallbackEnabled')?.checked),
          ai_fallback_webhook_url: byId('setAiFallbackUrl')?.value.trim() || '',
          auto_backup_enabled: Boolean(byId('setAutoBackupEnabled')?.checked),
          auto_backup_encrypt: Boolean(byId('setAutoBackupEncrypt')?.checked),
          auto_backup_interval_hours: Math.max(1, Number(byId('setAutoBackupIntervalHours')?.value || 24)),
          auto_backup_keep_count: Math.max(1, Number(byId('setAutoBackupKeepCount')?.value || 14)),
          auto_backup_cron: byId('setAutoBackupCron')?.value.trim() || '',
          max_browser_rss_mb: Math.max(0, Number(byId('setMaxBrowserRssMb')?.value || 0)),
          chromium_cache_prune_enabled: byId('setChromiumCachePruneEnabled') ? Boolean(byId('setChromiumCachePruneEnabled').checked) : true,
          allow_insecure_tls_hosts: byId('setAllowInsecureTlsHosts')?.value.trim() || '',
          allow_insecure_internal_tls: Boolean(byId('setAllowInsecureInternalTls')?.checked),
          default_daily_limit: Math.max(0, Number(byId('setDefaultDailyLimit').value || 0)),
          allow_public_registration: allowReg,
          registration_default_can_create: regCanCreate,
          registration_default_max_sessions: regMaxSessions,
        }),
      });
      state.registrationEnabled = allowReg;
      state.registrationDefaults = { canCreateSessions: regCanCreate, maxSessions: regMaxSessions };
      renderRegistrationPolicyUi();
      showToast('Pengaturan gateway disimpan', 'success');
      await loadSystemAdminData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnDownloadBackup')?.addEventListener('click', () => {
    const fmt = byId('backupFormatSelect')?.value || 'db';
    downloadAuthorizedFile(`/api/system/backup?format=${encodeURIComponent(fmt)}`, `wa-gateway-backup.${fmt}`);
  });

  byId('btnRunBackupNow')?.addEventListener('click', async () => {
    const btn = byId('btnRunBackupNow');
    const format = byId('backupFormatSelect')?.value || 'db.gz';
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch('/api/system/backups/run', { method: 'POST', body: JSON.stringify({ format }) });
      showToast(`Backup tersimpan: ${res.data?.filename}`, 'success');
      await loadBackupHistory();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('backupImportFileInput')?.addEventListener('change', (e) => {
    const file = e.target?.files?.[0] || null;
    updateSelectedImportFileMeta(file);
    setImportWizardError(1, '');
  });

  const dropzone = byId('backupImportDropzone');
  if (dropzone) {
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        byId('backupImportFileInput')?.click();
      }
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('border-[var(--brand-primary)]');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('border-[var(--brand-primary)]');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('border-[var(--brand-primary)]');
      const file = e.dataTransfer?.files?.[0] || null;
      if (file) {
        updateSelectedImportFileMeta(file);
        setImportWizardError(1, '');
      }
    });
  }

  byId('btnPrepareBackupImport')?.addEventListener('click', async () => {
    const file = importWizardState.selectedFile || byId('backupImportFileInput')?.files?.[0] || null;
    if (!file) {
      setImportWizardError(1, 'Pilih file backup (.db, .db.gz, atau .db.gz.enc) terlebih dahulu.');
      return;
    }

    const btn = byId('btnPrepareBackupImport');
    const progWrap = byId('backupImportProgressWrap');
    const progBar = byId('backupImportProgressBar');
    const progText = byId('backupImportProgressText');
    const decryptKey = byId('backupImportDecryptKey')?.value.trim() || '';

    setImportWizardError(1, '');
    if (btn) btn.disabled = true;
    progWrap?.classList.remove('hidden');
    if (progBar) progBar.style.width = '5%';
    if (progText) progText.textContent = '5%';

    try {
      const formData = new FormData();
      if (decryptKey) formData.append('decryption_key', decryptKey);
      formData.append('file', file, file.name);

      const res = await uploadAuthorizedFormData('/api/system/backups/import/prepare', formData, {
        onProgress: (pct) => {
          if (progBar) progBar.style.width = `${pct}%`;
          if (progText) progText.textContent = `${pct}%`;
        },
      });
      renderImportPreview(res.data || {});
      showToast('Berkas lulus validasi staging. Tinjau preview sebelum commit.', 'info');
    } catch (err) {
      setImportWizardError(1, err.message || 'Tahap prepare gagal');
    } finally {
      if (btn) btn.disabled = false;
      progWrap?.classList.add('hidden');
    }
  });

  byId('btnCancelBackupImport')?.addEventListener('click', async () => {
    const token = importWizardState.prepareData?.prepareToken;
    const btn = byId('btnCancelBackupImport');
    if (btn) btn.disabled = true;
    try {
      if (token) {
        await apiFetch(`/api/system/backups/import/${encodeURIComponent(token)}`, { method: 'DELETE' });
      }
      resetImportWizard();
      showToast('Sesi staging import dibatalkan dan file sementara dihapus.', 'info');
    } catch (err) {
      resetImportWizard();
      showToast(err.message, 'warn');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnCommitBackupImport')?.addEventListener('click', async () => {
    const prepare = importWizardState.prepareData;
    if (!prepare?.prepareToken) {
      setImportWizardError(2, 'Token staging hilang. Ulangi dari tahap Prepare.');
      return;
    }
    const confirmText = byId('backupImportConfirmInput')?.value.trim() || '';
    if (confirmText.toUpperCase() !== 'IMPORT') {
      setImportWizardError(2, 'Ketik kata kunci IMPORT secara eksplisit untuk melanjutkan.');
      return;
    }

    const btn = byId('btnCommitBackupImport');
    setImportWizardError(2, '');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch('/api/system/backups/import/commit', {
        method: 'POST',
        body: JSON.stringify({
          prepare_token: prepare.prepareToken,
          confirm_text: confirmText,
          confirm_filename: prepare.originalFilename || '',
        }),
      });
      renderImportCommitResult(res.data || {});
      showToast(`Impor database berhasil dari ${res.data?.importedFrom || 'backup'}`, 'success');
      if (res.data?.requiresRelogin) {
        showToast('Sesi admin berbeda pada database baru. Silakan masuk ulang.', 'warn');
      } else {
        await Promise.allSettled([loadSystemAdminData(), loadSessions()]);
      }
    } catch (err) {
      const extraNote = err?.data?.rollbackPerformed ? ' Database otomatis dikembalikan ke snapshot aman.' : '';
      setImportWizardError(2, `${err.message || 'Gagal menjalankan commit impor'}${extraNote}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnDownloadSafetyBackup')?.addEventListener('click', () => {
    const btn = byId('btnDownloadSafetyBackup');
    const id = btn?.dataset?.safetyId;
    const fname = btn?.dataset?.safetyFilename || 'pre-import-safety.db.gz';
    if (!id) {
      showToast('Arsip safety backup belum tercatat di database', 'error');
      return;
    }
    downloadAuthorizedFile(`/api/system/backups/${encodeURIComponent(id)}/download`, fname);
  });

  byId('btnRollbackSafetyBackup')?.addEventListener('click', () => {
    const btn = byId('btnRollbackSafetyBackup');
    const backupId = btn?.dataset?.safetyId ? Number(btn.dataset.safetyId) : null;
    const filename = btn?.dataset?.safetyFilename || '';
    if (!backupId && !filename) return;
    openConfirmModal(
      'Rollback ke Auto Pre-Import Safety Backup',
      `Kembalikan database aktif ke snapshot aman "${filename}"?`,
      async () => {
        try {
          const res = await apiFetch('/api/system/backups/restore', {
            method: 'POST',
            body: JSON.stringify(backupId ? { backup_id: backupId } : { filename }),
          });
          showToast(`Database dikembalikan ke ${res.data?.restoredFrom}`, 'success');
          resetImportWizard();
          await Promise.allSettled([loadSystemAdminData(), loadSessions()]);
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnResetImportWizard')?.addEventListener('click', () => {
    resetImportWizard();
  });

  byId('backupHistoryContainer')?.addEventListener('click', (e) => {
    const dlBtn = e.target.closest('button[data-download-backup-id]');
    if (dlBtn) {
      const id = dlBtn.dataset.downloadBackupId;
      const fname = dlBtn.dataset.backupName || `backup-${id}.gz`;
      downloadAuthorizedFile(`/api/system/backups/${encodeURIComponent(id)}/download`, fname);
      return;
    }
    const delBtn = e.target.closest('button[data-delete-backup-id]');
    if (delBtn) {
      const id = delBtn.dataset.deleteBackupId;
      const fname = delBtn.dataset.backupName || `#${id}`;
      openConfirmModal('Hapus Arsip Backup', `Hapus file & catatan backup "${fname}"?`, async () => {
        try {
          await apiFetch(`/api/system/backups/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast('Arsip backup dihapus', 'info');
          await loadBackupHistory();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      return;
    }
    const restoreBtn = e.target.closest('button[data-restore-backup-id]');
    if (!restoreBtn) return;
    const backupId = Number(restoreBtn.dataset.restoreBackupId);
    const fname = restoreBtn.dataset.restoreBackupName || '';
    openConfirmModal(
      'Pulihkan Database dari Backup',
      `Pulihkan seluruh database dari "${fname}"? Snapshot pra-restore akan otomatis disimpan terlebih dahulu.`,
      async () => {
        try {
          const res = await apiFetch('/api/system/backups/restore', {
            method: 'POST',
            body: JSON.stringify({ backup_id: backupId }),
          });
          showToast(`Database dipulihkan dari ${res.data?.restoredFrom}`, 'success');
          await loadBackupHistory();
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnVacuumDatabase')?.addEventListener('click', () => {
    openConfirmModal('Vacuum Database SQLite', 'Rapikan halaman kosong SQLite & lakukan WAL checkpoint truncate?', async () => {
      try {
        const res = await apiFetch('/api/system/database/vacuum', { method: 'POST', body: JSON.stringify({}) });
        const freedKb = Math.round(Number(res.data?.freedBytes || 0) / 1024);
        showToast(`Vacuum selesai (${freedKb} KB dihemat)`, 'success');
        await loadSystemAdminData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });

  byId('btnPruneSystemCaches')?.addEventListener('click', async () => {
    const btn = byId('btnPruneSystemCaches');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch('/api/system/cache/prune', { method: 'POST', body: JSON.stringify({}) });
      const d = res.data || {};
      const mb = (Number(d.freedBytes || 0) / (1024 * 1024)).toFixed(2);
      showToast(`Bersihkan ${d.removedFiles || 0} berkas cache (${mb} MB)`, 'success');
      await loadSystemAdminData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnResetWebhookCircuits')?.addEventListener('click', async () => {
    try {
      const res = await apiFetch('/api/system/webhooks/reset-circuits', { method: 'POST', body: JSON.stringify({}) });
      showToast(`Circuit breaker webhook di-reset (${res.data?.cleared || 0} entri)`, 'success');
      await loadSystemAdminData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('btnPruneLogsNow')?.addEventListener('click', () => {
    const days = Number(byId('setRetentionDays').value || 90);
    openConfirmModal(
      'Bersihkan Log Lama',
      `Hapus log pesan, webhook, dan audit yang lebih lama dari ${days} hari?`,
      async () => {
        try {
          const res = await apiFetch('/api/system/logs/prune', {
            method: 'POST',
            body: JSON.stringify({ days }),
          });
          showToast(
            `Dihapus: ${res.data.messageLogsDeleted} log pesan, ${res.data.webhookLogsDeleted} webhook`,
            'success'
          );
          await loadAuditLogs(1);
          await loadInboxUnreadSummary({ force: true });
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('btnRefreshAuditLogs')?.addEventListener('click', () => loadAuditLogs(state.auditLogsPagination.page));

  byId('btnExportAuditCsv')?.addEventListener('click', () => {
    const params = new URLSearchParams();
    const qVal = byId('auditSearchInput')?.value.trim() || '';
    const actVal = byId('auditActionFilter')?.value.trim() || '';
    const actorVal = byId('auditActorFilter')?.value.trim() || '';
    const dfVal = byId('auditDateFrom')?.value || '';
    const dtVal = byId('auditDateTo')?.value || '';
    if (qVal) params.set('q', qVal);
    if (actVal) params.set('action', actVal);
    if (actorVal) params.set('actor', actorVal);
    if (dfVal) params.set('dateFrom', dfVal);
    if (dtVal) params.set('dateTo', dtVal);
    downloadAuthorizedFile(`/api/system/audit-logs/export?${params.toString()}`, 'audit-logs.csv');
  });

  byId('globalBlocklistForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const phone = byId('globalBlocklistPhone')?.value.trim() || '';
    const reason = byId('globalBlocklistReason')?.value.trim() || '';
    if (!phone) return showToast('Masukkan nomor telepon yang ingin diblokir', 'warn');
    try {
      await apiFetch('/api/system/blocklist', {
        method: 'POST',
        body: JSON.stringify({ phone_number: phone, reason }),
      });
      if (byId('globalBlocklistPhone')) byId('globalBlocklistPhone').value = '';
      if (byId('globalBlocklistReason')) byId('globalBlocklistReason').value = '';
      showToast('Nomor ditambahkan ke Global Blocklist', 'success');
      await loadGlobalBlocklist();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('globalBlocklistList')?.addEventListener('click', async (e) => {
    const rmBtn = e.target.closest('button[data-remove-blocklist]');
    if (!rmBtn) return;
    const phone = rmBtn.dataset.removeBlocklist;
    rmBtn.disabled = true;
    try {
      await apiFetch(`/api/system/blocklist/${encodeURIComponent(phone)}`, { method: 'DELETE' });
      showToast(`${phone} dihapus dari Global Blocklist`, 'info');
      await loadGlobalBlocklist();
    } catch (err) {
      showToast(err.message, 'error');
      rmBtn.disabled = false;
    }
  });

  const handleAddTlsHost = async (candidateRaw) => {
    const hostInput = byId('tlsHostAddInput');
    const hostVal = String(candidateRaw !== undefined ? candidateRaw : hostInput?.value || '').trim();
    if (!hostVal) return showToast('Masukkan IP/host LAN privat terlebih dahulu', 'warn');
    if (hostVal.includes(',') || hostVal.includes(';')) {
      return showToast('Tambahkan satu IP/host per langkah agar mudah dikelola', 'warn');
    }
    const nextList = Array.from(new Set([...(tlsOverviewState.dbHosts || []), hostVal]));
    try {
      await saveDbTlsHosts(nextList, `Host TLS "${hostVal}" ditambahkan`);
      if (candidateRaw === undefined && hostInput) hostInput.value = '';
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  byId('btnAddTlsHost')?.addEventListener('click', () => {
    handleAddTlsHost();
  });

  byId('tlsHostAddInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddTlsHost();
    }
  });

  byId('btnProbeTlsHost')?.addEventListener('click', () => {
    const rawHost = byId('tlsHostAddInput')?.value.trim() || tlsOverviewState.effectiveHosts?.[0] || '';
    probeTlsHost(rawHost);
  });

  byId('tlsHostsList')?.addEventListener('click', async (e) => {
    const probeBtn = e.target.closest('button[data-probe-tls-host]');
    if (probeBtn) {
      await probeTlsHost(probeBtn.dataset.probeTlsHost);
      return;
    }
    const rmBtn = e.target.closest('button[data-remove-tls-host]');
    if (!rmBtn) return;
    const targetHost = rmBtn.dataset.removeTlsHost;
    const nextList = (tlsOverviewState.dbHosts || []).filter((h) => h !== targetHost);
    rmBtn.disabled = true;
    try {
      await saveDbTlsHosts(nextList, `${targetHost} dihapus dari daftar pengecualian TLS Dashboard`);
    } catch (err) {
      showToast(err.message, 'error');
      rmBtn.disabled = false;
    }
  });

  byId('tlsProbeResultBox')?.addEventListener('click', (e) => {
    const addBtn = e.target.closest('button[data-quick-add-tls-host]');
    if (addBtn) {
      handleAddTlsHost(addBtn.dataset.quickAddTlsHost);
    }
  });
}

const scheduleAuditLogsLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'sistem' && state.activeSistemSubtab === 'metrics') {
    loadAuditLogs(state.auditLogsPagination?.page || 1);
  }
}, 400);

const scheduleUsersLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'sistem' && state.activeSistemSubtab === 'users') {
    loadUsersForAdmin(state.usersPagination?.page || 1);
  }
}, 350);

const scheduleSystemAdminLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'sistem') {
    loadSystemAdminData();
  }
}, 450);

const scheduleGlobalBlocklistLiveReload = debounce(() => {
  if (state.authType && state.activeView === 'sistem' && state.activeSistemSubtab === 'settings') {
    loadGlobalBlocklist(state.blocklistPagination?.page || 1);
  }
}, 350);

export function handleAuditLogged(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (!(state.activeView === 'sistem' && state.activeSistemSubtab === 'metrics')) {
    state.dirty.auditLogs = true;
    return;
  }

  const qVal = (byId('auditSearchInput')?.value || '').trim();
  const actVal = (byId('auditActionFilter')?.value || '').trim();
  const actorVal = (byId('auditActorFilter')?.value || '').trim();
  const dfVal = byId('auditDateFrom')?.value || '';
  const dtVal = byId('auditDateTo')?.value || '';
  const onPageOneClean =
    Number(state.auditLogsPagination?.page || 1) === 1 && !qVal && !actVal && !actorVal && !dfVal && !dtVal;

  if (onPageOneClean && payload.latest && Number(payload.count || 1) === 1) {
    const limit = Number(state.auditLogsPagination?.limit) || 25;
    const latestId = payload.latest.id != null ? Number(payload.latest.id) : null;
    const cur = Array.isArray(state.auditLogs) ? state.auditLogs : [];
    const exists = latestId != null && cur.some((r) => Number(r.id) === latestId);
    if (!exists) {
      state.auditLogs = [payload.latest, ...cur].slice(0, limit);
      const nextTotal = Number(state.auditLogsPagination?.total || 0) + 1;
      state.auditLogsPagination = {
        ...(state.auditLogsPagination || { page: 1, limit }),
        total: nextTotal,
        totalPages: Math.max(1, Math.ceil(nextTotal / limit)),
      };
    }
    state.dirty.auditLogs = false;
    state.loadedFlags.auditLogs = true;
    renderAuditLogs();
    return;
  }

  state.dirty.auditLogs = true;
  scheduleAuditLogsLiveReload();
}

export function handleUsersChanged(payload) {
  state.dirty.users = true;
  if (state.activeView === 'sistem' && state.activeSistemSubtab === 'users') {
    scheduleUsersLiveReload();
  }
  if (
    payload?.action === 'sessions_updated' &&
    state.currentUser?.id != null &&
    Number(payload.userId) === Number(state.currentUser.id)
  ) {
    loadSessions({ silent: true });
  }
}

export function handleSettingsChanged(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.settings && typeof payload.settings === 'object') {
    state.systemSettings = { ...(state.systemSettings || {}), ...payload.settings };
  }
  if (payload.registrationPolicyChanged && payload.settings) {
    if (payload.settings.allow_public_registration !== undefined) {
      state.registrationEnabled = Boolean(payload.settings.allow_public_registration);
    }
    state.registrationDefaults = {
      canCreateSessions:
        payload.settings.registration_default_can_create !== undefined
          ? Boolean(payload.settings.registration_default_can_create)
          : Boolean(state.registrationDefaults?.canCreateSessions ?? true),
      maxSessions:
        payload.settings.registration_default_max_sessions !== undefined
          ? Math.max(0, Number(payload.settings.registration_default_max_sessions || 0))
          : Math.max(0, Number(state.registrationDefaults?.maxSessions || 0)),
    };
    renderRegistrationPolicyUi();
  }

  if (payload.action === 'database_restored') {
    state.dirty.settings = true;
    state.dirty.auditLogs = true;
    state.dirty.blocklist = true;
    loadSessions({ silent: true });
    loadInboxUnreadSummary({ force: true });
    if (state.activeView === 'sistem') scheduleSystemAdminLiveReload();
    return;
  }

  const editingSettings =
    state.activeView === 'sistem' &&
    state.activeSistemSubtab === 'settings' &&
    Boolean(byId('settingsForm')?.contains(document.activeElement));

  if (state.activeView === 'sistem' && !editingSettings) {
    scheduleSystemAdminLiveReload();
  } else {
    state.dirty.settings = true;
  }
}

export function handleGlobalBlocklistChanged() {
  state.dirty.blocklist = true;
  if (state.activeView === 'sistem' && state.activeSistemSubtab === 'settings') {
    scheduleGlobalBlocklistLiveReload();
  }
}
