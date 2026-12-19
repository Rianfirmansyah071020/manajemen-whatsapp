import { STORAGE_KEY_SNIPPET_LANG, state } from './state.js';
import {
  byId,
  closeModal,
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
import { switchView } from './router.js';
import { loadSessions } from './sessions.js';
import { openInteractiveMapPicker } from './map-picker.js';
import { openVcardContactPicker } from './rich-composer.js';
import { VALID_SNIPPET_LANG_IDS, generateApiCodeSnippet, getSnippetLanguageMeta } from './codeSnippets.js';

const { debounce, escapeHtml, formatTime } = window.GwUtils;

const webhookLogsTracker = createRequestTracker();

const MAX_INTEG_TEST_FILES = 10;
const MAX_INTEG_TOTAL_BYTES = 45 * 1024 * 1024;

function formatIntegFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function getSelectedIntegSession() {
  const sid = byId('integrationSessionSelect')?.value || state.sessions[0]?.session_id || '';
  return state.sessions.find((s) => s.session_id === sid) || null;
}

function formatDefaultLocalDateTime(offsetHours = 24) {
  const dt = new Date(Date.now() + offsetHours * 3600 * 1000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T09:00`;
}

function toIsoDateTimeOrRaw(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  const dt = new Date(clean);
  return Number.isNaN(dt.getTime()) ? clean : dt.toISOString();
}

function readFileAsBase64Pure(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result || '');
      const commaIdx = raw.indexOf(',');
      resolve({
        mediaBase64: commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw,
        mimetype: file.type || 'application/octet-stream',
        filename: file.name || 'attachment.bin',
      });
    };
    reader.onerror = () => reject(new Error(`Gagal membaca berkas "${file.name}"`));
    reader.readAsDataURL(file);
  });
}

export function syncIntegTesterPanels() {
  const activeType = state.activeIntegContentType || 'text';
  const trayButtons = document.querySelectorAll('#integContentTypeTray button[data-integ-type]');
  trayButtons.forEach((btn) => {
    const isActive = btn.dataset.integType === activeType;
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
    btn.classList.toggle('app-btn-primary', isActive);
    btn.classList.toggle('app-btn-secondary', !isActive);
  });

  document.querySelectorAll('#integApiTesterForm [data-integ-panel]').forEach((panel) => {
    panel.classList.toggle('hidden', panel.dataset.integPanel !== activeType);
  });

  const startEl = byId('integEventStart');
  if (activeType === 'event' && startEl && !startEl.value) {
    startEl.value = formatDefaultLocalDateTime(24);
  }
}

export function renderIntegFilesSelection() {
  const bar = byId('integTestFilesBar');
  const list = byId('integTestFilesList');
  if (!bar || !list) return;
  const files = Array.isArray(state.integTesterFiles) ? state.integTesterFiles : [];
  if (files.length === 0) {
    bar.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  list.innerHTML = files
    .map(
      (item, idx) => `
      <span class="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1 text-[11px]">
        <span class="truncate max-w-[180px]" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
        <span class="app-text-muted">(${escapeHtml(formatIntegFileSize(item.size))})</span>
        <button type="button" data-remove-integ-file="${idx}" class="text-[var(--danger-text)] hover:opacity-80 font-bold px-1" aria-label="Hapus ${escapeHtml(item.name)}">&times;</button>
      </span>
    `
    )
    .join('');
}

function collectBoolFlags(mapping) {
  const flags = {};
  for (const [id, apiKey] of mapping) {
    if (byId(id)?.checked) {
      flags[apiKey] = true;
    }
  }
  return flags;
}

function buildIntegPayloadState() {
  const activeType = state.activeIntegContentType || 'text';
  const to = byId('integTestTo')?.value.trim() || '6281234567890';
  const forceQueue = Boolean(byId('integTestForceQueue')?.checked);

  if (activeType === 'file') {
    const fileMode = byId('integFileModeSelect')?.value || state.activeIntegFileMode || 'multipart';
    state.activeIntegFileMode = fileMode;
    const caption = byId('integTestFileCaption')?.value.trim() || '';
    const boolFlags = collectBoolFlags([
      ['integFlagDoc', 'sendMediaAsDocument'],
      ['integFlagHd', 'sendMediaAsHd'],
      ['integFlagViewOnce', 'isViewOnce'],
      ['integFlagVoice', 'sendAudioAsVoice'],
      ['integFlagSticker', 'sendMediaAsSticker'],
      ['integFlagGif', 'sendVideoAsGif'],
    ]);
    const pickedFiles = Array.isArray(state.integTesterFiles) ? state.integTesterFiles : [];
    const snippetFiles =
      pickedFiles.length > 0
        ? pickedFiles
        : [{ name: 'dokumen-pasien.pdf', type: 'application/pdf', size: 0, isPlaceholder: true }];

    if (fileMode === 'multipart') {
      const multipartFields = {
        to,
        ...(forceQueue ? { forceQueue: 'true' } : {}),
        ...(caption ? { caption } : {}),
      };
      for (const [k, v] of Object.entries(boolFlags)) {
        if (v) multipartFields[k] = 'true';
      }
      return {
        activeType,
        isMultipart: true,
        contentType: 'multipart/form-data',
        multipartFields,
        pickedFiles,
        snippetFiles,
        bodyObj: null,
      };
    }

    const mediaPayload =
      snippetFiles.length === 1
        ? {
            mediaBase64: '<BASE64_ENCODED_FILE>',
            mimetype: snippetFiles[0].type || 'application/pdf',
            filename: snippetFiles[0].name || 'dokumen-pasien.pdf',
          }
        : {
            mediaItems: snippetFiles.map((f, idx) => ({
              mediaBase64: `<BASE64_FILE_${idx + 1}>`,
              mimetype: f.type || 'application/octet-stream',
              filename: f.name,
            })),
          };

    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      pickedFiles,
      snippetFiles,
      boolFlags,
      caption,
      to,
      forceQueue,
      bodyObj: {
        to,
        ...mediaPayload,
        ...(caption ? { caption } : {}),
        ...boolFlags,
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'url') {
    const rawLines = (byId('integTestUrls')?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const urls = rawLines.length > 0 ? rawLines : ['https://example.com/lampiran-hasil.pdf'];
    const caption = byId('integTestUrlCaption')?.value.trim() || '';
    const boolFlags = collectBoolFlags([
      ['integUrlFlagDoc', 'sendMediaAsDocument'],
      ['integUrlFlagHd', 'sendMediaAsHd'],
      ['integUrlFlagViewOnce', 'isViewOnce'],
    ]);
    const mediaPart = urls.length === 1 ? { mediaUrl: urls[0] } : { mediaItems: urls.map((u) => ({ mediaUrl: u })) };
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        ...mediaPart,
        ...(caption ? { caption } : {}),
        ...boolFlags,
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'location') {
    const lat = Number(byId('integLocLat')?.value);
    const lng = Number(byId('integLocLng')?.value);
    const name = byId('integLocName')?.value.trim() || '';
    const address = byId('integLocAddress')?.value.trim() || '';
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        location: {
          latitude: Number.isFinite(lat) ? lat : -0.6258,
          longitude: Number.isFinite(lng) ? lng : 100.1204,
          ...(name ? { name } : {}),
          ...(address ? { address } : {}),
        },
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'poll') {
    const title = byId('integPollTitle')?.value.trim() || 'Konfirmasi kehadiran kontrol besok?';
    const rawOpts = (byId('integPollOptions')?.value || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const options = rawOpts.length >= 2 ? rawOpts.slice(0, 12) : ['Hadir Pagi', 'Hadir Siang'];
    const allowMultipleAnswers = Boolean(byId('integPollMulti')?.checked);
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        poll: {
          title,
          options,
          allowMultipleAnswers,
        },
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'contact') {
    const name = byId('integContactName')?.value.trim() || 'Loket Informasi RSUD';
    const phone = byId('integContactPhone')?.value.trim() || '6281234567890';
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        contact: {
          name,
          phone,
        },
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'event') {
    const name = byId('integEventName')?.value.trim() || 'Jadwal Rapat Koordinasi Unit';
    const startRaw = byId('integEventStart')?.value || formatDefaultLocalDateTime(24);
    const endRaw = byId('integEventEnd')?.value || '';
    const loc = byId('integEventLoc')?.value.trim() || '';
    const desc = byId('integEventDesc')?.value.trim() || '';
    const eventObj = {
      name,
      startTime: toIsoDateTimeOrRaw(startRaw),
      ...(endRaw ? { endTime: toIsoDateTimeOrRaw(endRaw) } : {}),
      ...(loc ? { location: loc } : {}),
      ...(desc ? { description: desc } : {}),
      callType: 'none',
    };
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        event: eventObj,
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'template') {
    const name = byId('integTplName')?.value.trim() || 'hello_world';
    const langCode = byId('integTplLang')?.value.trim() || 'id';
    const rawParams = String(byId('integTplParams')?.value || '')
      .split(/[\r\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const tplObj = {
      name,
      language: { code: langCode },
      ...(rawParams.length > 0
        ? {
            components: [
              {
                type: 'body',
                parameters: rawParams.map((text) => ({ type: 'text', text })),
              },
            ],
          }
        : {}),
    };
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        template: tplObj,
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  if (activeType === 'interactive') {
    const iType = byId('integInterType')?.value || 'button';
    const bodyText = byId('integInterBody')?.value.trim() || 'Silakan pilih layanan:';
    let actionObj = {
      buttons: [{ type: 'reply', reply: { id: 'ya', title: 'Ya, Setuju' } }],
    };
    try {
      const parsedAction = JSON.parse(String(byId('integInterActionJson')?.value || '{}'));
      if (parsedAction && typeof parsedAction === 'object' && !Array.isArray(parsedAction)) {
        actionObj = parsedAction;
      }
    } catch {
      // Keep fallback action object for live snippet preview until JSON becomes valid.
    }
    return {
      activeType,
      isMultipart: false,
      contentType: 'application/json',
      bodyObj: {
        to,
        interactive: {
          type: iType,
          body: { text: bodyText },
          action: actionObj,
        },
        ...(forceQueue ? { forceQueue: true } : {}),
      },
    };
  }

  return {
    activeType: 'text',
    isMultipart: false,
    contentType: 'application/json',
    bodyObj: {
      to,
      message: byId('integTestMessage')?.value ?? 'Notifikasi antrean dari sistem eksternal',
      ...(forceQueue ? { forceQueue: true } : {}),
    },
  };
}

export function renderApiSnippet(session) {
  const origin = window.location.origin;
  const key = session?.api_key || 'API_KEY_SESI';
  const box = byId('apiSnippetBox');
  const langLabel = byId('apiSnippetLangLabel');
  const runtimeHint = byId('apiSnippetRuntimeHint');
  const ctBadge = byId('apiSnippetContentTypeBadge');
  const panelEl = byId('apiSnippetPanel');
  if (!box) return;

  const spec = buildIntegPayloadState();
  if (ctBadge) {
    ctBadge.textContent = spec.contentType;
    ctBadge.className = `app-badge font-mono text-[11px] ${spec.isMultipart ? 'app-badge-sky' : 'app-badge-indigo'}`;
  }

  const activeLang = VALID_SNIPPET_LANG_IDS.has(state.activeSnippetLang) ? state.activeSnippetLang : 'curl';
  const { meta, code } = generateApiCodeSnippet({
    lang: activeLang,
    origin,
    apiKey: key,
    spec,
  });

  if (langLabel) langLabel.textContent = meta.title;
  if (runtimeHint) runtimeHint.textContent = meta.runtimeHint;
  if (panelEl && meta.tabId) panelEl.setAttribute('aria-labelledby', meta.tabId);
  box.textContent = code;
}

function refreshActiveIntegSnippet() {
  const session = getSelectedIntegSession();
  if (session) renderApiSnippet(session);
}

export function renderWebhookLogs() {
  const container = byId('webhookLogsContainer');
  syncPaginationBar(
    byId('webhookLogsPaginationBar'),
    state.webhookLogsPagination,
    state.webhookLogs.length,
    'log webhook'
  );
  if (!container) return;

  if (state.webhookLogs.length === 0) {
    container.innerHTML =
      '<p class="text-xs app-text-muted py-4 text-center rounded-2xl border border-dashed border-[var(--border-subtle)]">Belum ada riwayat pengiriman webhook yang sesuai filter.</p>';
    return;
  }

  const rowsHtml = state.webhookLogs
    .map(
      (w) => `
        <tr>
          <td class="whitespace-nowrap">
            <input type="checkbox" data-wh-check="${w.id}" aria-label="Pilih log webhook #${w.id}" class="app-checkbox" />
          </td>
          <td class="font-mono whitespace-nowrap">
            <div class="font-semibold app-text-primary">${escapeHtml(w.event)}</div>
            <div class="text-[11px] app-text-muted tabular-nums">HTTP ${w.http_status || '-'} (coba #${w.attempt || 1})</div>
          </td>
          <td class="font-mono break-all min-w-[160px] max-w-xs">
            <div class="app-text-secondary">${escapeHtml(w.target_url)}</div>
            ${w.status_reason === 'circuit_open' ? '<span class="app-badge app-badge-amber text-[11px] mt-0.5">Circuit Breaker Terbuka</span>' : w.status_reason === 'webhook_queue_saturated' ? '<span class="app-badge app-badge-amber text-[11px] mt-0.5">Antrean Webhook Penuh</span>' : ''}
            ${w.status === 'dead_letter' ? '<span class="app-badge app-badge-danger text-[11px] mt-0.5">Dead-Letter</span>' : ''}
            ${w.error_message ? `<div class="text-[11px] text-[var(--danger-text)] mt-0.5">${escapeHtml(w.error_message)}</div>` : ''}
            ${w.response_snippet ? `<div class="text-[11px] app-text-muted mt-0.5 break-all">Respon: ${escapeHtml(String(w.response_snippet).slice(0, 140))}</div>` : ''}
          </td>
          <td class="whitespace-nowrap">
            <span class="app-badge ${w.success ? 'app-badge-emerald' : 'app-badge-danger'}">${w.success ? 'Sukses' : 'Gagal'}</span>
          </td>
          <td class="font-mono text-[11px] app-text-muted whitespace-nowrap tabular-nums">
            <div>${escapeHtml(formatTime(w.created_at))}</div>
            ${
              !w.success
                ? `<button type="button" data-wh-retry="${w.id}" class="app-btn app-btn-xs app-btn-secondary mt-1">Kirim Ulang</button>`
                : ''
            }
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
            <th class="w-8"><input type="checkbox" id="whCheckAll" aria-label="Pilih semua log webhook di halaman ini" class="app-checkbox" /></th>
            <th>Event &amp; HTTP</th>
            <th>URL Target</th>
            <th>Status</th>
            <th>Waktu</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
  refreshIcons(container);
}

export async function loadWebhookLogs(sessionId, page = 1) {
  const container = byId('webhookLogsContainer');
  if (!sessionId || !container) return;
  const token = webhookLogsTracker.next();
  if (state.webhookLogs.length === 0) {
    container.innerHTML = '<p class="text-xs app-text-muted py-3">Memuat log webhook...</p>';
  }

  const limit = Number(state.webhookLogsPagination.limit) || 25;
  const params = new URLSearchParams({ page: String(page), limit: String(limit) });
  const eventVal = byId('webhookEventFilter')?.value.trim() || '';
  const successVal = byId('webhookSuccessFilter')?.value ?? '';
  if (eventVal) params.set('event', eventVal);
  if (successVal === 'dead_letter') {
    params.set('status', 'dead_letter');
    params.set('success', 'false');
  } else if (successVal !== '') {
    params.set('success', successVal);
  }

  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/webhook-logs?${params.toString()}`, {
      signal: webhookLogsTracker.signal(),
    });
    if (!webhookLogsTracker.isLatest(token)) return;
    state.dirty.webhookLogs = false;
    state.loadedFlags.webhookLogs = true;
    state.webhookLogs = res.data || [];
    state.webhookLogsPagination = res.pagination || {
      page,
      limit,
      total: state.webhookLogs.length,
      totalPages: 1,
    };
    renderWebhookLogs();
  } catch (err) {
    if (err?.isAborted || err?.name === 'AbortError' || !webhookLogsTracker.isLatest(token)) return;
    container.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">Gagal memuat log webhook: ${escapeHtml(err.message)}</p>`;
  }
}

let lastIntegWebhookSessionId = '';
let integWebhookDirty = false;

export async function renderIntegrationPanel() {
  const select = byId('integrationSessionSelect');
  const sid = select?.value || state.sessions[0]?.session_id || '';
  const session = state.sessions.find((s) => s.session_id === sid);
  const copyBtn = byId('btnIntegCopyKey');
  const rotateBtn = byId('btnIntegRotateKey');
  const webhookInput = byId('integWebhookUrlInput');
  const testBtn = byId('btnTestWebhook');

  if (!session) {
    lastIntegWebhookSessionId = '';
    integWebhookDirty = false;
    byId('integApiKeyPreview').textContent = 'Belum ada sesi tersedia';
    if (byId('integWebhookStatusBox')) byId('integWebhookStatusBox').innerHTML = '';
    byId('apiSnippetBox').textContent = 'Buat sesi WhatsApp terlebih dahulu untuk melihat contoh integrasi.';
    if (copyBtn) copyBtn.disabled = true;
    if (rotateBtn) rotateBtn.disabled = true;
    if (webhookInput) {
      webhookInput.disabled = true;
      webhookInput.value = '';
    }
    if (testBtn) testBtn.disabled = true;
    state.webhookLogs = [];
    renderWebhookLogs();
    loadOpenApiExplorer();
    return;
  }

  const isOwnerOrAdmin =
    state.role === 'admin' || state.role === 'master' || session.my_permission === 'owner' || Boolean(session.api_key);
  const hasVisibleKey = Boolean(session.api_key);

  select.value = session.session_id;
  byId('integApiKeyPreview').textContent = hasVisibleKey
    ? session.api_key
    : 'Disembunyikan (hanya Owner sesi atau Administrator)';
  const statusBox = byId('integWebhookStatusBox');
  if (statusBox) {
    const eventsText =
      Array.isArray(session.webhook_events) && session.webhook_events.length > 0
        ? session.webhook_events.map((ev) => `<span class="app-badge app-badge-neutral text-[11px]">${escapeHtml(ev)}</span>`).join(' ')
        : '<span class="app-badge app-badge-neutral text-[11px]">Semua Event</span>';
    statusBox.innerHTML = `
      <p><span class="font-semibold app-text-secondary">Secret HMAC:</span> ${session.webhook_secret_configured ? 'Secret khusus sesi aktif' : 'Menggunakan env / API Key sesi'}</p>
      <div class="flex flex-wrap items-center gap-1 pt-0.5"><span class="font-semibold app-text-secondary mr-1">Event:</span>${eventsText}</div>
    `;
  }
  if (copyBtn) copyBtn.disabled = !hasVisibleKey;
  if (rotateBtn) rotateBtn.disabled = !isOwnerOrAdmin;
  if (webhookInput) {
    webhookInput.disabled = !isOwnerOrAdmin;
    const switchedSession = lastIntegWebhookSessionId !== session.session_id;
    if (switchedSession || !integWebhookDirty || document.activeElement !== webhookInput) {
      webhookInput.value = session.webhook_url || '';
      integWebhookDirty = false;
    }
    lastIntegWebhookSessionId = session.session_id;
  }
  if (testBtn) testBtn.disabled = !isOwnerOrAdmin;
  syncIntegTesterPanels();
  renderIntegFilesSelection();
  renderApiSnippet(session);
  loadMultiWebhookEndpoints(session.session_id);
  loadOpenApiExplorer();
  await loadWebhookLogs(session.session_id, 1);
}

async function loadMultiWebhookEndpoints(sessionId) {
  const listEl = byId('integMultiWebhookList');
  if (!listEl) return;
  if (!sessionId) {
    listEl.innerHTML = '';
    return;
  }
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/webhooks`);
    const rows = res.data || [];
    state.dirty.webhookEndpoints = false;
    state.loadedFlags.webhookEndpoints = true;
    state.webhookEndpoints = rows;
    if (rows.length === 0) {
      listEl.innerHTML = '<p class="text-[11px] app-text-muted">Belum ada endpoint webhook tambahan.</p>';
      return;
    }
    listEl.innerHTML = rows
      .map(
        (ep) => `
        <div class="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px]">
          <div class="min-w-0 space-y-0.5">
            <div class="flex items-center gap-1.5">
              <span class="font-bold app-text-primary truncate">${escapeHtml(ep.name || 'Webhook Tambahan')}</span>
              <span class="app-badge ${ep.is_active !== false ? 'app-badge-emerald' : 'app-badge-neutral'} text-[11px]">${ep.is_active !== false ? 'Aktif' : 'Nonaktif'}</span>
            </div>
            <p class="font-mono app-text-secondary truncate">${escapeHtml(ep.url)}</p>
            <p class="app-text-muted">${ep.secret_configured ? 'Secret HMAC khusus' : 'Secret default sesi'}${Array.isArray(ep.events) && ep.events.length > 0 ? ` | Event: ${escapeHtml(ep.events.join(', '))}` : ''}</p>
          </div>
          <div class="flex gap-1 shrink-0">
            <button type="button" data-edit-wh-endpoint="${ep.id}" class="app-btn app-btn-xs app-btn-secondary">Ubah</button>
            <button type="button" data-del-wh-endpoint="${ep.id}" class="app-btn app-btn-xs app-btn-danger">Hapus</button>
          </div>
        </div>`
      )
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

const OPENAPI_SEND_PRESETS = {
  text: {
    label: 'Teks',
    build: () => ({ to: '6281234567890', message: 'Notifikasi dari sistem eksternal' }),
  },
  url: {
    label: 'URL Media',
    build: () => ({
      to: '6281234567890',
      mediaUrl: 'https://example.com/hasil-lab.pdf',
      caption: 'Lampiran dokumen PDF',
    }),
  },
  multiMedia: {
    label: 'Multi-Media',
    build: () => ({
      to: '6281234567890',
      mediaItems: [
        { mediaUrl: 'https://example.com/foto-1.jpg', caption: 'Foto Halaman 1' },
        { mediaUrl: 'https://example.com/foto-2.jpg', caption: 'Foto Halaman 2' },
      ],
    }),
  },
  base64: {
    label: 'Base64 File',
    build: () => ({
      to: '6281234567890',
      mediaBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      mimetype: 'image/png',
      filename: 'lampiran.png',
      caption: 'Lampiran gambar Base64',
    }),
  },
  location: {
    label: 'Lokasi GPS',
    build: () => ({
      to: '6281234567890',
      location: {
        latitude: -0.6258,
        longitude: 100.1204,
        name: 'RSUD Pariaman',
        address: 'Jl. Prof. M. Yamin SH No. 5, Pariaman',
      },
    }),
  },
  poll: {
    label: 'Polling',
    build: () => ({
      to: '6281234567890',
      poll: {
        title: 'Pilih jadwal layanan Anda?',
        options: ['Pagi (08:00-11:00)', 'Siang (13:00-15:00)'],
        allowMultipleAnswers: false,
      },
    }),
  },
  contact: {
    label: 'Kontak vCard',
    build: () => ({
      to: '6281234567890',
      contact: {
        name: 'Loket Informasi RSUD',
        phone: '6281234567890',
      },
    }),
  },
  event: {
    label: 'Acara',
    build: () => ({
      to: '6281234567890',
      event: {
        name: 'Jadwal Kontrol Poli',
        startTime: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
        location: 'RSUD Pariaman',
        description: 'Mohon hadir 15 menit sebelum jadwal',
        callType: 'none',
      },
    }),
  },
  template: {
    label: 'Template HSM Cloud',
    build: () => ({
      to: '6281234567890',
      template: {
        name: 'hello_world',
        language: { code: 'en_US' },
      },
    }),
  },
  interactive: {
    label: 'Interaktif Cloud',
    build: () => ({
      to: '6281234567890',
      interactive: {
        type: 'button',
        body: { text: 'Konfirmasi kehadiran kontrol poli?' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'hadir', title: 'Ya, Hadir' } },
            { type: 'reply', reply: { id: 'reschedule', title: 'Reschedule' } },
          ],
        },
      },
    }),
  },
};

function resolveOpenApiSchema(schema, specSchemas = {}, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 5) return schema;
  if (schema.$ref && typeof schema.$ref === 'string') {
    const match = schema.$ref.match(/^#\/components\/schemas\/(.+)$/);
    if (match && specSchemas[match[1]]) {
      return resolveOpenApiSchema(specSchemas[match[1]], specSchemas, depth + 1);
    }
  }
  return schema;
}

function extractSampleFromSchema(rawSchema, specSchemas = {}, depth = 0) {
  const schema = resolveOpenApiSchema(rawSchema, specSchemas, depth);
  if (!schema || typeof schema !== 'object' || depth > 4) return {};
  if (schema.example !== undefined) return schema.example;
  if (schema.type === 'array') {
    if (!schema.items) return [];
    return [extractSampleFromSchema(schema.items, specSchemas, depth + 1)];
  }
  const props = schema.properties || {};
  const sample = {};
  for (const [k, rawProp] of Object.entries(props)) {
    const v = resolveOpenApiSchema(rawProp, specSchemas, depth + 1);
    if (v?.example !== undefined) sample[k] = v.example;
    else if (k === 'session_id') sample[k] = '{{sessionId}}';
    else if (v?.type === 'number' || v?.type === 'integer') sample[k] = 0;
    else if (v?.type === 'boolean') sample[k] = Boolean(v.default);
    else if (v?.type === 'array') sample[k] = [];
    else if (v?.type === 'object') sample[k] = extractSampleFromSchema(v, specSchemas, depth + 1);
    else sample[k] = '';
  }
  return sample;
}

function buildSampleBodyFromSpec(op, specSchemas = {}) {
  const rawSchema = op?.requestBody?.content?.['application/json']?.schema;
  const schema = resolveOpenApiSchema(rawSchema, specSchemas, 0);
  if (!schema || typeof schema !== 'object') return '';
  if (schema.example !== undefined) return JSON.stringify(schema.example, null, 2);
  const sample = extractSampleFromSchema(schema, specSchemas, 0);
  return sample && typeof sample === 'object' && Object.keys(sample).length > 0 ? JSON.stringify(sample, null, 2) : '';
}

export function sha256BytesFallback(bytes) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padLen - 4, bitLen >>> 0, false);
  const w = new Int32Array(64);
  const rotr = (n, x) => (x >>> n) | (x << (32 - n));
  for (let i = 0; i < padLen; i += 64) {
    for (let j = 0; j < 16; j += 1) w[j] = view.getInt32(i + j * 4, false);
    for (let j = 16; j < 64; j += 1) {
      const s0 = rotr(7, w[j - 15]) ^ rotr(18, w[j - 15]) ^ (w[j - 15] >>> 3);
      const s1 = rotr(17, w[j - 2]) ^ rotr(19, w[j - 2]) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let j = 0; j < 64; j += 1) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[j] + w[j]) | 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, H[i] >>> 0, false);
  return out;
}

function hmacSha256HexFallback(secret, msg) {
  const enc = new TextEncoder();
  let keyBytes = enc.encode(secret);
  if (keyBytes.length > 64) keyBytes = sha256BytesFallback(keyBytes);
  const oPad = new Uint8Array(64).fill(0x5c);
  const iPad = new Uint8Array(64).fill(0x36);
  for (let i = 0; i < keyBytes.length; i += 1) {
    oPad[i] ^= keyBytes[i];
    iPad[i] ^= keyBytes[i];
  }
  const msgBytes = enc.encode(msg);
  const inner = new Uint8Array(64 + msgBytes.length);
  inner.set(iPad);
  inner.set(msgBytes, 64);
  const outer = new Uint8Array(64 + 32);
  outer.set(oPad);
  outer.set(sha256BytesFallback(inner), 64);
  return Array.from(sha256BytesFallback(outer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function resolveExplorerPathPlaceholders(rawPath, defaultSid) {
  return String(rawPath || '').replace(/\{([^}]+)\}/g, (_m, rawName) => {
    const key = String(rawName || '').trim().toLowerCase();
    if (key === 'sessionid' || key === 'session_id') return defaultSid || 'default-session';
    if (key === 'peer' || key === 'jid' || key === 'groupjid' || key === 'phonenumber') return '6281234567890';
    if (key === 'filename' || key === 'key') return 'sample';
    return '1';
  });
}

function renderOpenApiExplorer() {
  const host = byId('apiExplorerList');
  if (!host) return;
  const spec = state.openApiSpec;
  if (!spec || !spec.paths) {
    host.innerHTML = '<p class="text-xs app-text-muted py-3">Klik "Muat Spec" untuk menampilkan daftar endpoint OpenAPI.</p>';
    return;
  }

  const q = byId('apiExplorerSearchInput')?.value.trim().toLowerCase() || '';
  const mFilter = byId('apiExplorerMethodFilter')?.value || '';
  const items = [];
  for (const [pathStr, methodsObj] of Object.entries(spec.paths)) {
    for (const [methodLower, op] of Object.entries(methodsObj || {})) {
      const method = methodLower.toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) continue;
      if (mFilter && method !== mFilter) continue;
      const summary = String(op?.summary || op?.description || '');
      if (q && !`${method} ${pathStr} ${summary}`.toLowerCase().includes(q)) continue;
      items.push({ method, path: pathStr, op, summary });
    }
  }

  if (items.length === 0) {
    host.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Tidak ada endpoint cocok dengan filter.</p>';
    return;
  }

  const selectedSession = state.sessions.find((s) => s.session_id === byId('integrationSessionSelect')?.value) || state.sessions[0];
  const defaultSid = selectedSession?.session_id || 'default-session';
  const specSchemas = spec?.components?.schemas || {};
  const openExplorerKeys = new Set(
    Array.from(host.querySelectorAll('details[open][data-explorer-key]')).map((d) => d.dataset.explorerKey)
  );

  host.innerHTML = items
    .map((it, idx) => {
      const sampleBody = buildSampleBodyFromSpec(it.op, specSchemas);
      const resolvedDefaultPath = resolveExplorerPathPlaceholders(it.path, defaultSid);
      const explorerKey = `${it.method} ${it.path}`;
      const isOpen = openExplorerKeys.has(explorerKey);
      const hasBody = ['POST', 'PUT', 'PATCH'].includes(it.method);
      const supportsMultipart = Boolean(it.op?.requestBody?.content?.['multipart/form-data']);
      const methodBadgeCls = `app-method-badge app-method-${it.method.toLowerCase()}`;
      const paramsList = Array.isArray(it.op?.parameters) ? it.op.parameters : [];
      const paramsHtml =
        paramsList.length > 0
          ? `<div class="text-[11px] app-text-muted font-mono">Params: ${paramsList.map((p) => `${escapeHtml(p.name)} (${escapeHtml(p.in || 'query')})`).join(', ')}</div>`
          : '';
      const presetBarHtml =
        it.path === '/api/messages/send' && it.method === 'POST'
          ? `<div class="flex flex-wrap items-center gap-1.5">
               <span class="text-[11px] font-semibold app-text-secondary">Preset JSON:</span>
               ${Object.entries(OPENAPI_SEND_PRESETS)
                 .map(
                   ([pKey, pCfg]) =>
                     `<button type="button" data-explorer-preset="${escapeHtml(pKey)}" data-explorer-target="${idx}" class="app-btn app-btn-xs app-btn-secondary">${escapeHtml(pCfg.label)}</button>`
                 )
                 .join('')}
             </div>`
          : '';
      return `
        <details class="app-subcard p-3 space-y-2 group" data-explorer-idx="${idx}" data-explorer-key="${escapeHtml(explorerKey)}"${isOpen ? ' open' : ''}>
          <summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 min-h-[44px]">
            <div class="flex flex-wrap items-center gap-2 min-w-0">
              <span class="${methodBadgeCls}">${escapeHtml(it.method)}</span>
              <code class="font-mono text-xs font-semibold app-text-primary break-all">${escapeHtml(it.path)}</code>
              ${supportsMultipart ? '<span class="app-badge app-badge-sky text-[11px] font-mono">multipart + JSON</span>' : ''}
            </div>
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-xs app-text-secondary truncate">${escapeHtml(it.summary)}</span>
              <i data-lucide="chevron-down" class="w-4 h-4 app-text-muted shrink-0 transition-transform group-open:rotate-180" aria-hidden="true"></i>
            </div>
          </summary>
          <div class="pt-2.5 border-t border-[var(--border-subtle)] space-y-2.5 text-xs">
            ${paramsHtml}
            ${presetBarHtml}
            <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
              <label for="tryPath_${idx}" class="sm:col-span-2 font-semibold app-text-secondary">Path</label>
              <input id="tryPath_${idx}" type="text" data-try-path="${idx}" value="${escapeHtml(resolvedDefaultPath)}" class="sm:col-span-8 app-input font-mono text-xs" />
              <button type="button" data-try-run="${idx}" data-try-method="${it.method}" class="sm:col-span-2 app-btn app-btn-sm app-btn-primary">Uji Kirim</button>
            </div>
            ${
              hasBody
                ? `<div>
                     <label for="tryBody_${idx}" class="app-label">Request JSON Body${supportsMultipart ? ' (atau gunakan multipart/form-data via penguji di atas)' : ''}</label>
                     <textarea id="tryBody_${idx}" rows="5" data-try-body="${idx}" class="app-textarea font-mono text-xs">${escapeHtml(sampleBody || '{}')}</textarea>
                   </div>`
                : ''
            }
            <div data-try-status="${idx}" class="hidden flex items-center gap-2 text-xs font-mono"></div>
            <pre data-try-res="${idx}" class="hidden app-code-block p-3 text-xs overflow-x-auto max-h-56"></pre>
          </div>
        </details>
      `;
    })
    .join('');
  refreshIcons(host);
}

export async function loadOpenApiExplorer({ force = false } = {}) {
  if (!force && state.openApiSpec) {
    renderOpenApiExplorer();
    return;
  }
  const host = byId('apiExplorerList');
  if (host) host.innerHTML = '<p class="text-xs app-text-muted py-3">Memuat spesifikasi OpenAPI...</p>';
  try {
    const spec = await apiFetch('/api/docs/openapi.json', { skipAuthReset: true });
    state.openApiSpec = spec;
    renderOpenApiExplorer();
  } catch (err) {
    if (host) host.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-3">Gagal memuat OpenAPI: ${escapeHtml(err.message)}</p>`;
  }
}

export function bindIntegrationEvents() {
  initPaginationBar(byId('webhookLogsPaginationBar'), {
    idPrefix: 'whLog',
    defaultLimit: state.webhookLogsPagination.limit,
    ariaLabel: 'Navigasi halaman log webhook',
    onPageChange: (page) => loadWebhookLogs(byId('integrationSessionSelect')?.value, page),
    onLimitChange: (limit) => {
      state.webhookLogsPagination.limit = limit;
      loadWebhookLogs(byId('integrationSessionSelect')?.value, 1);
    },
  });

  byId('integrationSessionSelect')?.addEventListener('change', (e) => {
    const session = state.sessions.find((s) => s.session_id === e.target.value);
    lastIntegWebhookSessionId = e.target.value || '';
    integWebhookDirty = false;
    byId('integWebhookUrlInput').value = session?.webhook_url || '';
    byId('webhookTestResult').classList.add('hidden');
    renderIntegrationPanel();
  });

  byId('integWebhookUrlInput')?.addEventListener('input', () => {
    integWebhookDirty = true;
  });

  const debouncedWebhookFilter = debounce(() => {
    loadWebhookLogs(byId('integrationSessionSelect')?.value, 1);
  }, 280);
  byId('webhookEventFilter')?.addEventListener('input', debouncedWebhookFilter);
  byId('webhookSuccessFilter')?.addEventListener('change', () => {
    loadWebhookLogs(byId('integrationSessionSelect')?.value, 1);
  });

  byId('btnIntegCopyKey')?.addEventListener('click', () => {
    copyToClipboard(byId('integApiKeyPreview').textContent, 'API Key Sesi');
  });

  byId('btnIntegRotateKey')?.addEventListener('click', () => {
    const sid = byId('integrationSessionSelect').value;
    if (!sid) return;
    openConfirmModal(
      'Reset API Key Sesi',
      `API Key lama untuk "${sid}" akan langsung tidak berlaku setelah di-reset.`,
      async () => {
        try {
          await apiFetch(`/api/sessions/${encodeURIComponent(sid)}`, {
            method: 'PATCH',
            body: JSON.stringify({ regenerateApiKey: true }),
          });
          showToast(`API Key ${sid} berhasil di-reset`, 'success');
          await loadSessions({ silent: true });
          renderIntegrationPanel();
        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    );
  });

  byId('webhookTestForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('integrationSessionSelect').value;
    const resultEl = byId('webhookTestResult');
    if (!sid) return;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhook-test`, {
        method: 'POST',
        body: JSON.stringify({ webhook_url: byId('integWebhookUrlInput').value.trim() || undefined }),
      });
      resultEl.textContent = JSON.stringify(res.data, null, 2);
      resultEl.classList.remove('hidden');
      await loadWebhookLogs(sid, 1);
    } catch (err) {
      resultEl.textContent = `Error: ${err.message}`;
      resultEl.classList.remove('hidden');
    }
  });

  byId('btnRefreshWebhookLogs')?.addEventListener('click', () => {
    loadWebhookLogs(byId('integrationSessionSelect').value, state.webhookLogsPagination.page);
  });

  byId('btnRetryBulkWebhooks')?.addEventListener('click', async () => {
    const sid = byId('integrationSessionSelect')?.value;
    if (!sid) return;
    const checkedIds = Array.from(document.querySelectorAll('input[data-wh-check]:checked')).map((el) => Number(el.dataset.whCheck)).filter(Boolean);
    const body = checkedIds.length > 0 ? { logIds: checkedIds } : { status: 'dead_letter' };
    const btn = byId('btnRetryBulkWebhooks');
    if (btn) btn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhook-logs/retry-bulk`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const d = res.data || {};
      showToast(`Replay ${d.total || 0} log webhook: ${d.deliveredCount || 0} terkirim, ${d.failedCount || 0} gagal`, d.failedCount ? 'warn' : 'success');
      await loadWebhookLogs(sid, state.webhookLogsPagination.page);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('btnRefreshMultiWebhooks')?.addEventListener('click', () => {
    loadMultiWebhookEndpoints(byId('integrationSessionSelect')?.value);
  });

  byId('integMultiWebhookForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('integrationSessionSelect')?.value;
    const name = byId('integMultiWhName')?.value.trim() || '';
    const url = byId('integMultiWhUrl')?.value.trim() || '';
    const secret = byId('integMultiWhSecret')?.value.trim() || '';
    const eventsRaw = byId('integMultiWhEvents')?.value.trim() || '';
    const events = eventsRaw ? eventsRaw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) : [];
    const maxRetries = Math.min(10, Math.max(0, Number(byId('integMultiWhRetries')?.value ?? 3) || 0));
    const timeoutMs = Math.min(30000, Math.max(1000, Number(byId('integMultiWhTimeout')?.value ?? 8000) || 8000));
    if (!sid || !url) return showToast('Pilih sesi dan masukkan URL endpoint tambahan', 'warn');
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhooks`, {
        method: 'POST',
        body: JSON.stringify({
          ...(name ? { name } : {}),
          url,
          ...(secret ? { secret } : {}),
          ...(events.length > 0 ? { events } : {}),
          max_retries: maxRetries,
          timeout_ms: timeoutMs,
        }),
      });
      if (byId('integMultiWhName')) byId('integMultiWhName').value = '';
      if (byId('integMultiWhUrl')) byId('integMultiWhUrl').value = '';
      if (byId('integMultiWhSecret')) byId('integMultiWhSecret').value = '';
      if (byId('integMultiWhEvents')) byId('integMultiWhEvents').value = '';
      showToast('Endpoint multi-webhook ditambahkan', 'success');
      await loadMultiWebhookEndpoints(sid);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('integMultiWebhookList')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-edit-wh-endpoint]');
    if (editBtn) {
      const sid = byId('integrationSessionSelect')?.value;
      const epId = editBtn.dataset.editWhEndpoint;
      const ep = (state.webhookEndpoints || []).find((x) => String(x.id) === String(epId));
      if (!ep) return;
      if (byId('editWhEpSessionId')) byId('editWhEpSessionId').value = sid || '';
      if (byId('editWhEpId')) byId('editWhEpId').value = String(ep.id);
      if (byId('editWhEpName')) byId('editWhEpName').value = ep.name || '';
      if (byId('editWhEpUrl')) byId('editWhEpUrl').value = ep.url || '';
      if (byId('editWhEpSecret')) byId('editWhEpSecret').value = '';
      if (byId('editWhEpActive')) byId('editWhEpActive').checked = ep.is_active !== false;
      if (byId('editWhEpRetries')) byId('editWhEpRetries').value = String(ep.max_retries ?? 3);
      if (byId('editWhEpTimeout')) byId('editWhEpTimeout').value = String(ep.timeout_ms ?? 8000);
      if (byId('editWhEpEvents')) byId('editWhEpEvents').value = Array.isArray(ep.events) ? ep.events.join(', ') : '';
      openModal('editWebhookEndpointModal');
      return;
    }
    const delBtn = e.target.closest('button[data-del-wh-endpoint]');
    if (!delBtn) return;
    const sid = byId('integrationSessionSelect')?.value;
    const epId = delBtn.dataset.delWhEndpoint;
    if (!sid || !epId) return;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhooks/${encodeURIComponent(epId)}`, {
        method: 'DELETE',
      });
      showToast('Endpoint tambahan dihapus', 'info');
      await loadMultiWebhookEndpoints(sid);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('editWebhookEndpointForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('editWhEpSessionId')?.value || byId('integrationSessionSelect')?.value;
    const epId = byId('editWhEpId')?.value;
    if (!sid || !epId) return;
    const eventsRaw = byId('editWhEpEvents')?.value.trim() || '';
    const events = eventsRaw ? eventsRaw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) : [];
    const patch = {
      name: byId('editWhEpName')?.value.trim() || 'Endpoint Webhook',
      url: byId('editWhEpUrl')?.value.trim() || '',
      is_active: Boolean(byId('editWhEpActive')?.checked),
      max_retries: Number(byId('editWhEpRetries')?.value ?? 3),
      timeout_ms: Number(byId('editWhEpTimeout')?.value ?? 8000),
      events,
    };
    const secret = byId('editWhEpSecret')?.value.trim();
    if (secret) patch.secret = secret;
    const btn = byId('btnSaveWhEp');
    if (btn) btn.disabled = true;
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhooks/${encodeURIComponent(epId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      closeModal('editWebhookEndpointModal');
      showToast('Endpoint webhook diperbarui', 'success');
      await loadMultiWebhookEndpoints(sid);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  byId('webhookLogsContainer')?.addEventListener('change', (e) => {
    if (e.target.id === 'whCheckAll') {
      const checked = Boolean(e.target.checked);
      byId('webhookLogsContainer').querySelectorAll('input[data-wh-check]').forEach((cb) => {
        cb.checked = checked;
      });
    }
  });

  byId('webhookLogsContainer')?.addEventListener('click', async (e) => {
    const retryBtn = e.target.closest('button[data-wh-retry]');
    if (!retryBtn) return;
    const sid = byId('integrationSessionSelect')?.value;
    const logId = retryBtn.dataset.whRetry;
    if (!sid || !logId) return;
    retryBtn.disabled = true;
    try {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhook-logs/${encodeURIComponent(logId)}/retry`, {
        method: 'POST',
      });
      showToast(res.data?.success ? 'Webhook berhasil dikirim ulang' : 'Pengiriman ulang webhook dicatat', res.data?.success ? 'success' : 'warn');
      await loadWebhookLogs(sid, state.webhookLogsPagination.page);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      retryBtn.disabled = false;
    }
  });

  const snippetTabs = document.querySelectorAll('[data-snippet-lang]');
  const syncSnippetTabSelection = () => {
    const safeLang = VALID_SNIPPET_LANG_IDS.has(state.activeSnippetLang) ? state.activeSnippetLang : 'curl';
    state.activeSnippetLang = safeLang;
    setTabActive(snippetTabs, (b) => b.dataset.snippetLang === safeLang);
    const meta = getSnippetLanguageMeta(safeLang);
    byId('apiSnippetPanel')?.setAttribute('aria-labelledby', meta.tabId);
    if (byId('apiSnippetLangLabel')) byId('apiSnippetLangLabel').textContent = meta.title;
    if (byId('apiSnippetRuntimeHint')) byId('apiSnippetRuntimeHint').textContent = meta.runtimeHint;
  };
  syncSnippetTabSelection();
  snippetTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextLang = btn.dataset.snippetLang || 'curl';
      state.activeSnippetLang = VALID_SNIPPET_LANG_IDS.has(nextLang) ? nextLang : 'curl';
      try {
        localStorage.setItem(STORAGE_KEY_SNIPPET_LANG, state.activeSnippetLang);
      } catch {}
      syncSnippetTabSelection();
      refreshActiveIntegSnippet();
    });
  });

  byId('integContentTypeTray')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-integ-type]');
    if (!btn) return;
    state.activeIntegContentType = btn.dataset.integType || 'text';
    syncIntegTesterPanels();
    refreshActiveIntegSnippet();
  });

  const debouncedIntegSnippetRefresh = debounce(() => refreshActiveIntegSnippet(), 100);
  const integForm = byId('integApiTesterForm');
  integForm?.addEventListener('input', (e) => {
    if (e.target?.id === 'integTestFileInput') return;
    debouncedIntegSnippetRefresh();
  });
  integForm?.addEventListener('change', (e) => {
    if (e.target?.id === 'integTestFileInput') return;
    if (e.target?.id === 'integFileModeSelect') {
      state.activeIntegFileMode = e.target.value || 'multipart';
    }
    refreshActiveIntegSnippet();
  });

  byId('integTestFileInput')?.addEventListener('change', (e) => {
    const incoming = Array.from(e.target.files || []);
    e.target.value = '';
    if (incoming.length === 0) return;

    const current = Array.isArray(state.integTesterFiles) ? [...state.integTesterFiles] : [];
    for (const file of incoming) {
      if (current.length >= MAX_INTEG_TEST_FILES) {
        showToast(`Maksimal ${MAX_INTEG_TEST_FILES} berkas per pengiriman.`, 'warn');
        break;
      }
      current.push({
        file,
        name: file.name || 'attachment.bin',
        type: file.type || 'application/octet-stream',
        size: Number(file.size) || 0,
      });
    }

    const totalSize = current.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
    if (totalSize > MAX_INTEG_TOTAL_BYTES) {
      showToast('Total ukuran berkas melebihi batas 45 MB per permintaan.', 'warn');
      return;
    }

    state.integTesterFiles = current;
    renderIntegFilesSelection();
    refreshActiveIntegSnippet();
  });

  byId('integTestFilesList')?.addEventListener('click', (e) => {
    const rmBtn = e.target.closest('button[data-remove-integ-file]');
    if (!rmBtn) return;
    const idx = Number(rmBtn.dataset.removeIntegFile);
    if (!Number.isInteger(idx)) return;
    state.integTesterFiles = (state.integTesterFiles || []).filter((_, i) => i !== idx);
    renderIntegFilesSelection();
    refreshActiveIntegSnippet();
  });

  byId('btnClearIntegFiles')?.addEventListener('click', () => {
    state.integTesterFiles = [];
    renderIntegFilesSelection();
    refreshActiveIntegSnippet();
  });

  byId('btnIntegPickMap')?.addEventListener('click', () => {
    openInteractiveMapPicker({
      initialLat: byId('integLocLat')?.value,
      initialLng: byId('integLocLng')?.value,
      initialName: byId('integLocName')?.value || '',
      initialAddress: byId('integLocAddress')?.value || '',
      onConfirm: (picked) => {
        if (byId('integLocLat')) byId('integLocLat').value = String(picked.latitude);
        if (byId('integLocLng')) byId('integLocLng').value = String(picked.longitude);
        if (byId('integLocName')) byId('integLocName').value = picked.name || '';
        if (byId('integLocAddress')) byId('integLocAddress').value = picked.address || '';
        refreshActiveIntegSnippet();
      },
    });
  });

  byId('btnIntegPickContact')?.addEventListener('click', () => {
    const session = getSelectedIntegSession();
    if (!session) return showToast('Pilih akun sesi terlebih dahulu.', 'warn');
    openVcardContactPicker({
      sessionId: session.session_id,
      onSelect: (picked) => {
        if (byId('integContactName')) byId('integContactName').value = picked.name || '';
        if (byId('integContactPhone')) byId('integContactPhone').value = picked.phone || '';
        refreshActiveIntegSnippet();
      },
    });
  });

  integForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const session = getSelectedIntegSession();
    if (!session) return showToast('Buat atau pilih sesi WhatsApp terlebih dahulu.', 'warn');

    const to = byId('integTestTo')?.value.trim() || '';
    if (!to) return showToast('Nomor tujuan (to) wajib diisi.', 'warn');

    const spec = buildIntegPayloadState();
    const statusEl = byId('integApiTestStatus');
    const resultEl = byId('integApiTestResultBox');
    const submitBtn = byId('btnRunIntegApiSend');

    if (spec.activeType === 'file' && (!spec.pickedFiles || spec.pickedFiles.length === 0)) {
      return showToast('Pilih minimal 1 berkas uji terlebih dahulu.', 'warn');
    }
    if (spec.activeType === 'url') {
      const urls = (byId('integTestUrls')?.value || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (urls.length === 0) return showToast('Masukkan minimal 1 URL media yang valid.', 'warn');
    }
    if (spec.activeType === 'location') {
      const lat = Number(byId('integLocLat')?.value);
      const lng = Number(byId('integLocLng')?.value);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        return showToast('Koordinat latitude/longitude tidak valid.', 'warn');
      }
    }
    if (spec.activeType === 'poll') {
      const title = byId('integPollTitle')?.value.trim() || '';
      const opts = (byId('integPollOptions')?.value || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!title || opts.length < 2) {
        return showToast('Polling wajib memiliki pertanyaan dan minimal 2 opsi jawaban.', 'warn');
      }
    }
    if (spec.activeType === 'contact') {
      const cName = byId('integContactName')?.value.trim() || '';
      const cPhone = byId('integContactPhone')?.value.trim() || '';
      if (!cName || !cPhone) return showToast('Nama dan nomor kontak wajib diisi.', 'warn');
    }
    if (spec.activeType === 'event') {
      const evName = byId('integEventName')?.value.trim() || '';
      const evStart = byId('integEventStart')?.value || '';
      if (!evName || !evStart) return showToast('Nama acara dan waktu mulai wajib diisi.', 'warn');
    }

    if (submitBtn) submitBtn.disabled = true;
    const startedAt = Date.now();
    try {
      let requestBody;
      if (spec.isMultipart) {
        const fd = new FormData();
        fd.append('session_id', session.session_id);
        for (const [k, v] of Object.entries(spec.multipartFields || {})) {
          fd.append(k, String(v));
        }
        const fieldName = spec.pickedFiles.length > 1 ? 'files' : 'file';
        for (const item of spec.pickedFiles) {
          fd.append(fieldName, item.file, item.name);
        }
        requestBody = fd;
      } else if (spec.activeType === 'file') {
        const encoded = await Promise.all(spec.pickedFiles.map((item) => readFileAsBase64Pure(item.file)));
        const mediaJsonPart =
          encoded.length === 1
            ? {
                mediaBase64: encoded[0].mediaBase64,
                mimetype: encoded[0].mimetype,
                filename: encoded[0].filename,
              }
            : { mediaItems: encoded };
        requestBody = JSON.stringify({
          session_id: session.session_id,
          to,
          ...mediaJsonPart,
          ...(spec.caption ? { caption: spec.caption } : {}),
          ...(spec.boolFlags || {}),
          ...(spec.forceQueue ? { forceQueue: true } : {}),
        });
      } else {
        requestBody = JSON.stringify({
          session_id: session.session_id,
          ...(spec.bodyObj || {}),
        });
      }

      const headers = {};
      if (!state.apiKey && session.api_key) {
        headers['X-API-Key'] = session.api_key;
      }
      const data = await apiFetch('/api/messages/send', {
        method: 'POST',
        headers,
        body: requestBody,
        skipAuthReset: true,
      });
      const elapsed = Date.now() - startedAt;
      const statusCode = data?._httpStatus || 202;
      if (statusEl) {
        statusEl.innerHTML = `<span class="app-badge app-badge-emerald">HTTP ${escapeHtml(String(statusCode))}</span> <span class="app-text-muted tabular-nums">${elapsed} ms</span>`;
        statusEl.classList.remove('hidden');
      }
      if (resultEl) {
        resultEl.textContent = JSON.stringify(data, null, 2);
        resultEl.classList.remove('hidden');
      }
      showToast('Permintaan uji API berhasil dikirim', 'success');
    } catch (err) {
      const elapsed = Date.now() - startedAt;
      if (statusEl) {
        statusEl.innerHTML = `<span class="app-badge app-badge-danger">HTTP ${escapeHtml(String(err.status || 'ERR'))}</span> <span class="app-text-muted tabular-nums">${elapsed} ms</span>`;
        statusEl.classList.remove('hidden');
      }
      if (resultEl) {
        resultEl.textContent = err.message;
        resultEl.classList.remove('hidden');
      }
      showToast(err.message, 'error');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  byId('btnCopySnippet')?.addEventListener('click', () => {
    copyToClipboard(byId('apiSnippetBox').textContent, 'Snippet kode');
  });

  byId('btnIntegOpenApiLogs')?.addEventListener('click', () => {
    const sid = byId('integrationSessionSelect')?.value || '';
    const apiLogSessEl = byId('apiLogSessionSelect');
    if (apiLogSessEl) {
      if (sid && Array.from(apiLogSessEl.options).some((opt) => opt.value === sid)) {
        apiLogSessEl.value = sid;
      } else if (!sid) {
        apiLogSessEl.value = '';
      }
    }
    switchView('riwayat', 'api-logs');
  });

  byId('btnOpenApiSpec')?.addEventListener('click', () => {
    downloadAuthorizedFile('/api/docs/openapi.json', 'wa-multi-gateway-openapi.json');
  });

  byId('btnPostmanCollection')?.addEventListener('click', () => {
    downloadAuthorizedFile('/api/docs/postman.json', 'wa-multi-gateway-postman-v2.1.json');
  });

  const WEBHOOK_SAMPLE_PAYLOADS = {
    'message.received': {
      event: 'message.received',
      session_id: 'cs-utama',
      timestamp: '2026-12-02T08:30:00.000Z',
      data: {
        from: '6281234567890@c.us',
        body: 'Halo admin, jadwal poli hari ini jam berapa?',
        type: 'chat',
        waMessageId: 'false_6281234567890@c.us_ABC123',
      },
    },
    'message.status': {
      event: 'message.status',
      session_id: 'cs-utama',
      timestamp: '2026-12-02T08:31:00.000Z',
      data: {
        waMessageId: 'true_6281234567890@c.us_OUT123',
        status: 'read',
        ack: 3,
      },
    },
    'session.disconnected': {
      event: 'session.disconnected',
      session_id: 'cs-utama',
      timestamp: '2026-12-02T08:32:00.000Z',
      data: { reason: 'NAVIGATION' },
    },
    'contact.opted_out': {
      event: 'contact.opted_out',
      session_id: 'cs-utama',
      timestamp: '2026-12-02T08:33:00.000Z',
      data: { phone_number: '6281234567890', keyword: 'STOP' },
    },
  };

  function populateSampleWebhookPayload() {
    const sel = byId('hmacSampleEventSelect');
    const area = byId('hmacVerifyPayload');
    if (!area) return;
    const key = sel?.value || 'message.received';
    const sample = WEBHOOK_SAMPLE_PAYLOADS[key] || WEBHOOK_SAMPLE_PAYLOADS['message.received'];
    area.value = JSON.stringify(sample, null, 2);
  }
  if (byId('hmacVerifyPayload') && !byId('hmacVerifyPayload').value.trim()) {
    populateSampleWebhookPayload();
  }
  byId('hmacSampleEventSelect')?.addEventListener('change', populateSampleWebhookPayload);

  byId('btnVerifyHmacNow')?.addEventListener('click', async () => {
    const secret = byId('hmacVerifySecret')?.value || '';
    const payloadStr = byId('hmacVerifyPayload')?.value || '';
    const givenSig = byId('hmacVerifyInputSig')?.value.trim() || '';
    const resBox = byId('hmacVerifyResultBox');
    if (!resBox) return;
    if (!secret) return showToast('Isi Webhook Secret terlebih dahulu', 'warn');
    try {
      let hex = '';
      if (window.crypto?.subtle) {
        const enc = new TextEncoder();
        const cryptoKey = await window.crypto.subtle.importKey(
          'raw',
          enc.encode(secret),
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          ['sign']
        );
        const mac = await window.crypto.subtle.sign('HMAC', cryptoKey, enc.encode(payloadStr));
        hex = Array.from(new Uint8Array(mac))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      } else {
        hex = hmacSha256HexFallback(secret, payloadStr);
      }
      const formatted = `sha256=${hex}`;
      let matchHtml = '';
      if (givenSig) {
        const cleanGiven = givenSig.toLowerCase();
        const isMatch = cleanGiven === formatted || cleanGiven === hex;
        matchHtml = `<div>Status Cocok: <span class="app-badge ${isMatch ? 'app-badge-emerald' : 'app-badge-danger'}">${isMatch ? 'VALID (Cocok)' : 'TIDAK COCOK'}</span></div>`;
      }
      resBox.innerHTML = `${matchHtml}<div>Expected Header: <strong>X-Webhook-Signature: ${escapeHtml(formatted)}</strong></div>`;
      resBox.classList.remove('hidden');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const debouncedExplorer = debounce(() => renderOpenApiExplorer(), 200);
  byId('apiExplorerSearchInput')?.addEventListener('input', debouncedExplorer);
  byId('apiExplorerMethodFilter')?.addEventListener('change', () => renderOpenApiExplorer());
  byId('btnRefreshApiExplorer')?.addEventListener('click', () => loadOpenApiExplorer({ force: true }));

  byId('apiExplorerList')?.addEventListener('click', async (e) => {
    const presetBtn = e.target.closest('button[data-explorer-preset]');
    if (presetBtn) {
      const presetKey = presetBtn.dataset.explorerPreset;
      const targetIdx = presetBtn.dataset.explorerTarget;
      const preset = OPENAPI_SEND_PRESETS[presetKey];
      const bodyEl = byId('apiExplorerList')?.querySelector(`[data-try-body="${targetIdx}"]`);
      if (preset && bodyEl) {
        bodyEl.value = JSON.stringify(preset.build(), null, 2);
        showToast(`Preset "${preset.label}" diterapkan`, 'info');
      }
      return;
    }

    const runBtn = e.target.closest('button[data-try-run]');
    if (!runBtn) return;
    const idx = runBtn.dataset.tryRun;
    const method = runBtn.dataset.tryMethod || 'GET';
    const pathEl = byId('apiExplorerList')?.querySelector(`[data-try-path="${idx}"]`);
    const bodyEl = byId('apiExplorerList')?.querySelector(`[data-try-body="${idx}"]`);
    const resEl = byId('apiExplorerList')?.querySelector(`[data-try-res="${idx}"]`);
    const statusEl = byId('apiExplorerList')?.querySelector(`[data-try-status="${idx}"]`);
    const pathUrl = pathEl?.value.trim() || '';
    if (!pathUrl || !pathUrl.startsWith('/')) {
      return showToast('Path endpoint harus diawali "/"', 'warn');
    }

    const fetchOpts = { method, skipAuthReset: true };
    if (bodyEl && ['POST', 'PUT', 'PATCH'].includes(method)) {
      const rawJson = bodyEl.value.trim();
      if (rawJson) {
        try {
          JSON.parse(rawJson);
          fetchOpts.body = rawJson;
        } catch (err) {
          return showToast(`JSON body tidak valid: ${err.message}`, 'warn');
        }
      }
    }

    runBtn.disabled = true;
    const startedAt = Date.now();
    try {
      const selectedSession = state.sessions.find((s) => s.session_id === byId('integrationSessionSelect')?.value);
      const headers = {};
      if (!state.apiKey && !state.authType && selectedSession?.api_key) {
        headers['X-API-Key'] = selectedSession.api_key;
      }
      const data = await apiFetch(pathUrl, { ...fetchOpts, headers });
      const elapsed = Date.now() - startedAt;
      const statusCode = data?._httpStatus || 200;
      if (statusEl) {
        statusEl.innerHTML = `<span class="app-badge app-badge-emerald">HTTP ${escapeHtml(String(statusCode))}</span><span class="app-text-muted tabular-nums">${elapsed} ms</span>`;
        statusEl.classList.remove('hidden');
      }
      if (resEl) {
        resEl.textContent = JSON.stringify(data, null, 2);
        resEl.classList.remove('hidden');
      }
    } catch (err) {
      const elapsed = Date.now() - startedAt;
      if (statusEl) {
        statusEl.innerHTML = `<span class="app-badge app-badge-danger">HTTP ${escapeHtml(String(err.status || 'ERR'))}</span><span class="app-text-muted tabular-nums">${elapsed} ms</span>`;
        statusEl.classList.remove('hidden');
      }
      if (resEl) {
        resEl.textContent = err.message;
        resEl.classList.remove('hidden');
      }
    } finally {
      runBtn.disabled = false;
    }
  });
}

const scheduleWebhookLogsLiveReload = debounce((sid) => {
  if (state.authType && state.activeView === 'integrasi') {
    const targetSid = sid || byId('integrationSessionSelect')?.value || '';
    if (targetSid) loadWebhookLogs(targetSid, state.webhookLogsPagination?.page || 1);
  }
}, 400);

const scheduleWebhookEndpointsLiveReload = debounce((sid) => {
  if (state.authType && state.activeView === 'integrasi') {
    const targetSid = sid || byId('integrationSessionSelect')?.value || '';
    if (targetSid) loadMultiWebhookEndpoints(targetSid);
  }
}, 400);

export function handleWebhookDeliveryUpdated(payload) {
  if (!payload || typeof payload !== 'object') return;
  const sid = payload.session_id ? String(payload.session_id) : '';
  const selectedSid = byId('integrationSessionSelect')?.value || '';
  const isEndpointChange =
    payload.kind === 'endpoint' ||
    String(payload.action || '').startsWith('endpoint_') ||
    String(payload.action || '').startsWith('circuit_');

  if (state.activeView === 'integrasi' && (!sid || !selectedSid || sid === selectedSid)) {
    scheduleWebhookLogsLiveReload(selectedSid || sid);
    if (isEndpointChange) {
      scheduleWebhookEndpointsLiveReload(selectedSid || sid);
    }
    return;
  }

  state.dirty.webhookLogs = true;
  if (isEndpointChange) {
    state.dirty.webhookEndpoints = true;
  }
}
