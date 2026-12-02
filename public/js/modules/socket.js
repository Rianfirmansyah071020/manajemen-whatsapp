import { state } from './state.js';
import { closeModal, showToast, updateSocketBadge } from './ui.js';

let handlers = {};

export function initSocketCallbacks(cbMap) {
  handlers = { ...cbMap };
}

export function disconnectSocket() {
  if (state.socket) {
    state.socket.disconnect();
    state.socket = null;
  }
}

export function connectSocket() {
  disconnectSocket();

  if (!state.authType || typeof window.io !== 'function') {
    updateSocketBadge(false, 'Belum Masuk');
    return;
  }

  const socket = window.io({
    ...(state.apiKey ? { auth: { apiKey: state.apiKey } } : {}),
    reconnectionAttempts: 10,
    reconnectionDelay: 2000,
  });

  socket.on('connect', () => {
    updateSocketBadge(true, 'Socket Aktif');
    handlers.loadInboxUnreadSummary?.();
  });
  socket.on('disconnect', () =>
    updateSocketBadge(false, state.authType ? 'Socket Terputus' : 'Belum Masuk')
  );
  socket.on('connect_error', (err) => {
    updateSocketBadge(false, 'Socket Ditolak');
    handlers.addLiveLog?.({
      session_id: 'system',
      level: 'error',
      message: `Socket ditolak: ${err.message}`,
      timestamp: new Date().toISOString(),
    });
  });

  socket.on('gateway:hello', (info) => {
    state.queueMode = info.queueMode || state.queueMode;
    handlers.renderOverviewMetrics?.();
  });

  socket.on('session:qr', (payload) => {
    const target = state.sessions.find((s) => s.session_id === payload.session_id);
    if (target) {
      target.status = 'qr_ready';
      target.runtime_status = 'qr_ready';
      target.qrDataUrl = payload.qrDataUrl;
      target.hasQr = Boolean(payload.qrDataUrl);
      target.qrExpiresAt = payload.expiresAt || 0;
      handlers.renderSessions?.();
    }
    if (state.activeQrSessionId === payload.session_id) {
      handlers.updateQrModalView?.(payload.session_id, 'qr_ready', payload.qrDataUrl, 0, '', payload);
    }
  });

  socket.on('session:pairing_code', (payload) => {
    if (payload?.session_id && state.activeQrSessionId === payload.session_id) {
      handlers.onPairingCodeReceived?.(payload);
    }
  });

  socket.on('session:loading', (payload) => {
    if (state.activeQrSessionId === payload.session_id) {
      handlers.updateQrLoadingText?.(payload.percent, payload.message);
    }
  });

  socket.on('session:status', (payload) => {
    const idx = state.sessions.findIndex((s) => s.session_id === payload.session_id);
    if (idx !== -1) {
      state.sessions[idx] = { ...state.sessions[idx], ...payload, runtime_status: payload.status };
    } else {
      handlers.loadSessions?.({ silent: true });
    }
    handlers.renderSessions?.();
    handlers.renderSessionSelects?.();
    handlers.renderOverviewMetrics?.();
    if (state.activeQrSessionId === payload.session_id) {
      handlers.updateQrModalView?.(
        payload.session_id,
        payload.status,
        payload.status === 'qr_ready' ? state.sessions[idx]?.qrDataUrl : null,
        payload.loadingPercent || 0,
        payload.lastError
      );
    }
  });

  socket.on('session:ready', (payload) => {
    showToast(`Akun ${payload.session_id} terhubung (${payload.phone_number || 'OK'})`, 'success');
    if (state.activeQrSessionId === payload.session_id) closeModal('qrModal');
  });

  socket.on('session:updated', (payload) => {
    const idx = state.sessions.findIndex((s) => s.session_id === payload.session_id);
    if (idx !== -1) {
      state.sessions[idx] = { ...state.sessions[idx], ...payload };
      handlers.renderSessions?.();
      handlers.renderOverviewMetrics?.();
      if (state.activeView === 'integrasi') handlers.renderIntegrationPanel?.();
    }
  });

  socket.on('session:deleted', (payload) => {
    state.sessions = state.sessions.filter((s) => s.session_id !== payload.session_id);
    if (state.activeQrSessionId === payload.session_id) closeModal('qrModal');
    if (state.activeGroupsModalSessionId === payload.session_id) closeModal('groupsModal');
    if (state.activeAccessSessionId === payload.session_id) closeModal('sessionAccessModal');
    handlers.clearActiveInboxSession?.(payload.session_id);
    handlers.renderSessions?.();
    handlers.renderSessionSelects?.();
    handlers.renderOverviewMetrics?.();
  });

  socket.on('session:revoked', (payload) => {
    if (!payload?.session_id) return;
    state.sessions = state.sessions.filter((s) => s.session_id !== payload.session_id);
    if (state.activeQrSessionId === payload.session_id) closeModal('qrModal');
    if (state.activeGroupsModalSessionId === payload.session_id) closeModal('groupsModal');
    if (state.activeAccessSessionId === payload.session_id) closeModal('sessionAccessModal');
    handlers.clearActiveInboxSession?.(payload.session_id);
    handlers.renderSessions?.();
    handlers.renderSessionSelects?.();
    handlers.renderOverviewMetrics?.();
    if (state.activeView === 'integrasi') handlers.renderIntegrationPanel?.();
    showToast(`Akses sesi "${payload.session_id}" dicabut oleh administrator`, 'warn');
  });

  socket.on('auth:revoked', (payload) => {
    handlers.onAuthExpired?.(payload?.message || 'Sesi login Anda diperbarui atau dicabut.');
  });

  socket.on('queue:updated', (payload) => {
    if (!payload?.queues) return;
    state.queueMode = payload.mode || state.queueMode;
    let patchedAll = true;
    for (const [sid, q] of Object.entries(payload.queues)) {
      const s = state.sessions.find((item) => item.session_id === sid);
      if (s) {
        s.queue = q;
        if (!handlers.patchSessionQueueUi?.(sid)) patchedAll = false;
      }
    }
    if (!patchedAll) handlers.renderSessions?.();
    handlers.renderOverviewMetrics?.();
    if (state.activeView === 'riwayat') handlers.renderQueueControls?.();
  });

  socket.on('session:log', (entry) => handlers.addLiveLog?.(entry));

  socket.on('message:received', (logRow) => {
    if (!logRow) return;
    handlers.prependDbLog?.(logRow);
    handlers.scheduleHistoryRefresh?.();
    handlers.handleLiveMessageForInbox?.(logRow, true);
  });

  socket.on('message:status', (logRow) => {
    if (!logRow) return;
    handlers.upsertDbLog?.(logRow);
    if (logRow.session_id && (logRow.status === 'sent' || logRow.status === 'failed')) {
      handlers.patchSessionActivityUi?.(logRow);
    }
    const hIdx = state.historyRows.findIndex((r) => r.id === logRow.id);
    if (hIdx !== -1) {
      state.historyRows[hIdx] = { ...state.historyRows[hIdx], ...logRow };
      if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'main') {
        handlers.renderHistoryTable?.();
      }
    } else {
      handlers.scheduleHistoryRefresh?.();
    }
    handlers.handleLiveMessageForInbox?.(logRow, false);
  });

  socket.on('poll:vote', (payload) => {
    if (!payload) return;
    handlers.handlePollVoteEvent?.(payload);
  });

  socket.on('inbox:presence', (payload) => {
    if (!payload) return;
    handlers.handleInboxPresenceEvent?.(payload);
  });

  socket.on('inbox:meta_updated', (payload) => {
    if (!payload) return;
    handlers.handleInboxMetaUpdatedEvent?.(payload);
  });

  socket.on('inbox:note_added', (payload) => {
    if (!payload) return;
    handlers.handleInboxNoteEvent?.('added', payload);
  });

  socket.on('inbox:note_deleted', (payload) => {
    if (!payload) return;
    handlers.handleInboxNoteEvent?.('deleted', payload);
  });

  state.socket = socket;
}
