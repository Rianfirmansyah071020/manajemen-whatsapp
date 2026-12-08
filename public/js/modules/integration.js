import { state } from './state.js';
import {
  byId,
  createRequestTracker,
  initPaginationBar,
  openConfirmModal,
  refreshIcons,
  setTabActive,
  showToast,
  syncPaginationBar,
} from './ui.js';
import { apiFetch, copyToClipboard, downloadAuthorizedFile } from './api.js';
import { loadSessions } from './sessions.js';

const { debounce, escapeHtml, formatTime } = window.GwUtils;

const webhookLogsTracker = createRequestTracker();

export function renderApiSnippet(session) {
  const origin = window.location.origin;
  const key = session.api_key || 'API_KEY_SESI';
  const box = byId('apiSnippetBox');
  const langLabel = byId('apiSnippetLangLabel');
  if (!box) return;

  if (state.activeSnippetLang === 'node') {
    if (langLabel) langLabel.textContent = 'Node.js (Fetch)';
    box.textContent = `const res = await fetch('${origin}/api/messages/send', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-API-Key': '${key}'
  },
  body: JSON.stringify({
    to: '6281234567890',
    message: 'Notifikasi antrean dari sistem eksternal'
  })
});
console.log(await res.json());`;
  } else if (state.activeSnippetLang === 'php') {
    if (langLabel) langLabel.textContent = 'PHP (cURL)';
    box.textContent = `$ch = curl_init('${origin}/api/messages/send');
curl_setopt_array($ch, [
  CURLOPT_POST => true,
  CURLOPT_RETURNTRANSFER => true,
  CURLOPT_HTTPHEADER => [
    'Content-Type: application/json',
    'X-API-Key: ${key}'
  ],
  CURLOPT_POSTFIELDS => json_encode([
    'to' => '6281234567890',
    'message' => 'Notifikasi antrean dari SIMRS'
  ])
]);
$response = curl_exec($ch);`;
  } else {
    if (langLabel) langLabel.textContent = 'cURL';
    box.textContent = `curl -X POST "${origin}/api/messages/send" \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: ${key}" \\
  -d '{"to":"6281234567890","message":"Pesan uji dari integrasi cURL"}'`;
  }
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
          <td class="font-mono whitespace-nowrap">
            <div class="font-semibold app-text-primary">${escapeHtml(w.event)}</div>
            <div class="text-[11px] app-text-muted tabular-nums">HTTP ${w.http_status || '-'} (coba #${w.attempt || 1})</div>
          </td>
          <td class="font-mono break-all min-w-[160px] max-w-xs">
            <div class="app-text-secondary">${escapeHtml(w.target_url)}</div>
            ${w.status_reason === 'circuit_open' ? '<span class="app-badge app-badge-amber text-[11px] mt-0.5">Circuit Breaker Terbuka</span>' : w.status_reason === 'webhook_queue_saturated' ? '<span class="app-badge app-badge-amber text-[11px] mt-0.5">Antrean Webhook Penuh</span>' : ''}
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
  if (successVal !== '') params.set('success', successVal);

  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/webhook-logs?${params.toString()}`, {
      signal: webhookLogsTracker.signal(),
    });
    if (!webhookLogsTracker.isLatest(token)) return;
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

export async function renderIntegrationPanel() {
  const select = byId('integrationSessionSelect');
  const sid = select?.value || state.sessions[0]?.session_id || '';
  const session = state.sessions.find((s) => s.session_id === sid);
  const copyBtn = byId('btnIntegCopyKey');
  const rotateBtn = byId('btnIntegRotateKey');
  const webhookInput = byId('integWebhookUrlInput');
  const testBtn = byId('btnTestWebhook');

  if (!session) {
    byId('integApiKeyPreview').textContent = 'Belum ada sesi tersedia';
    if (byId('integWebhookStatusBox')) byId('integWebhookStatusBox').innerHTML = '';
    byId('apiSnippetBox').textContent = 'Buat sesi WhatsApp terlebih dahulu untuk melihat contoh integrasi.';
    if (copyBtn) copyBtn.disabled = true;
    if (rotateBtn) rotateBtn.disabled = true;
    if (webhookInput) webhookInput.disabled = true;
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
    if (!webhookInput.value) {
      webhookInput.value = session.webhook_url || '';
    }
  }
  if (testBtn) testBtn.disabled = !isOwnerOrAdmin;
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
    state.webhookEndpoints = rows;
    if (rows.length === 0) {
      listEl.innerHTML = '<p class="text-[11px] app-text-muted">Belum ada endpoint webhook tambahan.</p>';
      return;
    }
    listEl.innerHTML = rows
      .map(
        (ep) => `
        <div class="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]">
          <div class="min-w-0">
            <p class="font-mono app-text-primary truncate">${escapeHtml(ep.url)}</p>
            <p class="app-text-muted">${ep.secret_configured ? 'Secret HMAC khusus' : 'Secret default sesi'}</p>
          </div>
          <button type="button" data-del-wh-endpoint="${ep.id}" class="app-btn app-btn-xs app-btn-danger shrink-0">Hapus</button>
        </div>`
      )
      .join('');
  } catch (err) {
    listEl.innerHTML = `<p class="text-[11px] text-[var(--danger-text)]">${escapeHtml(err.message)}</p>`;
  }
}

function buildSampleBodyFromSpec(op) {
  const schema = op?.requestBody?.content?.['application/json']?.schema;
  if (!schema || typeof schema !== 'object') return '';
  if (schema.example !== undefined) return JSON.stringify(schema.example, null, 2);
  const props = schema.properties || {};
  const sample = {};
  for (const [k, v] of Object.entries(props)) {
    if (v?.example !== undefined) sample[k] = v.example;
    else if (v?.type === 'number' || v?.type === 'integer') sample[k] = 0;
    else if (v?.type === 'boolean') sample[k] = true;
    else if (v?.type === 'array') sample[k] = [];
    else if (v?.type === 'object') sample[k] = {};
    else sample[k] = '';
  }
  return Object.keys(sample).length > 0 ? JSON.stringify(sample, null, 2) : '';
}

export function renderOpenApiExplorer() {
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

  host.innerHTML = items
    .map((it, idx) => {
      const sampleBody = buildSampleBodyFromSpec(it.op);
      const resolvedDefaultPath = it.path.replace(/\{sessionId\}/g, defaultSid);
      const hasBody = ['POST', 'PUT', 'PATCH'].includes(it.method);
      const methodBadgeCls = `app-method-badge app-method-${it.method.toLowerCase()}`;
      const paramsList = Array.isArray(it.op?.parameters) ? it.op.parameters : [];
      const paramsHtml =
        paramsList.length > 0
          ? `<div class="text-[11px] app-text-muted font-mono">Params: ${paramsList.map((p) => `${escapeHtml(p.name)} (${escapeHtml(p.in || 'query')})`).join(', ')}</div>`
          : '';
      return `
        <details class="app-subcard p-3 space-y-2 group" data-explorer-idx="${idx}">
          <summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 min-h-[44px]">
            <div class="flex flex-wrap items-center gap-2 min-w-0">
              <span class="${methodBadgeCls}">${escapeHtml(it.method)}</span>
              <code class="font-mono text-xs font-semibold app-text-primary break-all">${escapeHtml(it.path)}</code>
            </div>
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-xs app-text-secondary truncate">${escapeHtml(it.summary)}</span>
              <i data-lucide="chevron-down" class="w-4 h-4 app-text-muted shrink-0 transition-transform group-open:rotate-180" aria-hidden="true"></i>
            </div>
          </summary>
          <div class="pt-2.5 border-t border-[var(--border-subtle)] space-y-2.5 text-xs">
            ${paramsHtml}
            <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
              <label class="sm:col-span-2 font-semibold app-text-secondary">Path</label>
              <input type="text" data-try-path="${idx}" value="${escapeHtml(resolvedDefaultPath)}" class="sm:col-span-8 app-input font-mono text-xs" />
              <button type="button" data-try-run="${idx}" data-try-method="${it.method}" class="sm:col-span-2 app-btn app-btn-sm app-btn-primary">Uji Kirim</button>
            </div>
            ${
              hasBody
                ? `<div>
                     <label class="app-label">Request JSON Body</label>
                     <textarea rows="4" data-try-body="${idx}" class="app-textarea font-mono text-xs">${escapeHtml(sampleBody || '{}')}</textarea>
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
    byId('integWebhookUrlInput').value = session?.webhook_url || '';
    byId('webhookTestResult').classList.add('hidden');
    renderIntegrationPanel();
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

  byId('btnRefreshMultiWebhooks')?.addEventListener('click', () => {
    loadMultiWebhookEndpoints(byId('integrationSessionSelect')?.value);
  });

  byId('integMultiWebhookForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const sid = byId('integrationSessionSelect')?.value;
    const url = byId('integMultiWhUrl')?.value.trim() || '';
    const secret = byId('integMultiWhSecret')?.value.trim() || '';
    if (!sid || !url) return showToast('Pilih sesi dan masukkan URL endpoint tambahan', 'warn');
    try {
      await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/webhooks`, {
        method: 'POST',
        body: JSON.stringify({ url, ...(secret ? { secret } : {}) }),
      });
      if (byId('integMultiWhUrl')) byId('integMultiWhUrl').value = '';
      if (byId('integMultiWhSecret')) byId('integMultiWhSecret').value = '';
      showToast('Endpoint multi-webhook ditambahkan', 'success');
      await loadMultiWebhookEndpoints(sid);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  byId('integMultiWebhookList')?.addEventListener('click', async (e) => {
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
  snippetTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSnippetLang = btn.dataset.snippetLang;
      setTabActive(snippetTabs, (b) => b.dataset.snippetLang === state.activeSnippetLang);
      const session = state.sessions.find((s) => s.session_id === byId('integrationSessionSelect').value);
      if (session) renderApiSnippet(session);
    });
  });

  byId('btnCopySnippet')?.addEventListener('click', () => {
    copyToClipboard(byId('apiSnippetBox').textContent, 'Snippet kode');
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
    if (!window.crypto?.subtle) {
      resBox.classList.remove('hidden');
      resBox.textContent = 'Web Crypto SubtleCrypto hanya aktif pada konteks aman (HTTPS / localhost).';
      return;
    }
    try {
      const enc = new TextEncoder();
      const cryptoKey = await window.crypto.subtle.importKey(
        'raw',
        enc.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const mac = await window.crypto.subtle.sign('HMAC', cryptoKey, enc.encode(payloadStr));
      const hex = Array.from(new Uint8Array(mac))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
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
      if (!state.apiKey && state.authType !== 'user' && selectedSession?.api_key) {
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
