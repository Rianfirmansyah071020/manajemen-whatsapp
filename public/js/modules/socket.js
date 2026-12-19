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
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1500,
    reconnectionDelayMax: 8000,
  });

  let hasConnectedOnce = false;
  socket.on('connect', () => {
    updateSocketBadge(true, 'Socket Aktif');
    handlers.loadInboxUnreadSummary?.({ force: hasConnectedOnce });
    const hasTransitional = state.sessions.some((s) =>
      ['connecting', 'authenticated', 'qr_ready'].includes(s.runtime_status || s.status)
    );
    if (hasConnectedOnce && state.dirty) {
      Object.keys(state.dirty).forEach((k) => {
        state.dirty[k] = true;
      });
    }
    if (hasConnectedOnce || hasTransitional || state.sessions.length === 0) {
      handlers.loadSessions?.({ silent: true });
    }
    if (hasConnectedOnce) {
      handlers.syncActiveViewOnReconnect?.();
    }
    hasConnectedOnce = true;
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
    if (payload?.session_id && state.lastQrSessionEventAt instanceof Map) {
      state.lastQrSessionEventAt.set(payload.session_id, Date.now());
    }
    if (state.activeQrSessionId === payload.session_id) {
      state.lastQrUiEventAt = Date.now();
      handlers.updateQrModalView?.(payload.session_id, 'qr_ready', payload.qrDataUrl, 0, '', payload);
    }
  });

  socket.on('session:pairing_code', (payload) => {
    if (payload?.session_id && state.lastQrSessionEventAt instanceof Map) {
      state.lastQrSessionEventAt.set(payload.session_id, Date.now());
    }
    if (payload?.session_id && state.activeQrSessionId === payload.session_id) {
      state.lastQrUiEventAt = Date.now();
      handlers.onPairingCodeReceived?.(payload);
    }
  });

  socket.on('session:loading', (payload) => {
    if (payload?.session_id) {
      const idx = state.sessions.findIndex((s) => s.session_id === payload.session_id);
      if (idx !== -1) {
        state.sessions[idx] = {
          ...state.sessions[idx],
          loadingPercent: Number(payload.percent) || 0,
        };
        if (state.activeView === 'dasbor') {
          handlers.renderSessions?.();
        }
      }
    }
    if (state.activeQrSessionId === payload?.session_id) {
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
    if (payload?.session_id && state.lastQrSessionEventAt instanceof Map) {
      state.lastQrSessionEventAt.set(payload.session_id, Date.now());
    }
    handlers.renderSessions?.();
    handlers.renderSessionSelects?.();
    handlers.renderOverviewMetrics?.();
    if (state.activeQrSessionId === payload.session_id) {
      state.lastQrUiEventAt = Date.now();
      if (payload.status === 'connected') {
        closeModal('qrModal');
        return;
      }
      const qrMeta =
        payload.status === 'qr_ready'
          ? {
              attempt: payload.qrAttempt ?? state.sessions[idx]?.qrAttempt ?? 0,
              maxAttempts: payload.qrMaxAttempts ?? state.sessions[idx]?.qrMaxAttempts ?? 0,
              expiresAt: payload.qrExpiresAt || state.sessions[idx]?.qrExpiresAt || 0,
            }
          : null;
      handlers.updateQrModalView?.(
        payload.session_id,
        payload.status,
        payload.status === 'qr_ready' ? state.sessions[idx]?.qrDataUrl : null,
        payload.loadingPercent || 0,
        payload.lastError,
        qrMeta
      );
    }
  });

  socket.on('session:ready', (payload) => {
    if (payload?.session_id) {
      const idx = state.sessions.findIndex((s) => s.session_id === payload.session_id);
      if (idx !== -1) {
        state.sessions[idx] = {
          ...state.sessions[idx],
          status: 'connected',
          runtime_status: 'connected',
          loadingPercent: 100,
          lastError: null,
          ...(payload.phone_number ? { phone_number: payload.phone_number } : {}),
          ...(payload.pushname ? { device_pushname: payload.pushname } : {}),
          ...(payload.platform ? { device_platform: payload.platform } : {}),
        };
        handlers.renderSessions?.();
        handlers.renderSessionSelects?.();
        handlers.renderOverviewMetrics?.();
      } else {
        handlers.loadSessions?.({ silent: true });
      }
    }
    showToast(`Akun ${payload.session_id} terhubung (${payload.phone_number || 'OK'})`, 'success');
    if (state.activeQrSessionId === payload.session_id) {
      if (state.lastQrSessionEventAt instanceof Map) {
        state.lastQrSessionEventAt.set(payload.session_id, Date.now());
      }
      state.lastQrUiEventAt = Date.now();
      closeModal('qrModal');
    }
  });

  socket.on('session:created', (payload) => {
    handlers.handleSessionCreated?.(payload);
  });

  socket.on('session:state', (payload) => {
    handlers.handleSessionStateChanged?.(payload);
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
    if (state.dirty) {
      state.dirty.history = true;
      state.dirty.apiLogs = true;
      state.dirty.campaigns = true;
      state.dirty.schedules = true;
    }
    handlers.renderSessions?.();
    handlers.renderSessionSelects?.();
    handlers.renderOverviewMetrics?.();
    handlers.scheduleTotalMessageSync?.(200);
  });

  socket.on('session:revoked', (payload) => {
    if (!payload?.session_id) return;
    state.sessions = state.sessions.filter((s) => s.session_id !== payload.session_id);
    if (state.activeQrSessionId === payload.session_id) closeModal('qrModal');
    if (state.activeGroupsModalSessionId === payload.session_id) closeModal('groupsModal');
    if (state.activeAccessSessionId === payload.session_id) closeModal('sessionAccessModal');
    handlers.clearActiveInboxSession?.(payload.session_id);
    if (state.dirty) {
      state.dirty.history = true;
      state.dirty.apiLogs = true;
      state.dirty.campaigns = true;
      state.dirty.schedules = true;
    }
    handlers.renderSessions?.();
    handlers.renderSessionSelects?.();
    handlers.renderOverviewMetrics?.();
    if (state.activeView === 'integrasi') handlers.renderIntegrationPanel?.();
    handlers.scheduleTotalMessageSync?.(200);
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

  socket.on('message:received', () => {
    // Personal incoming WhatsApp messages are processed in-memory only and never injected into History UI.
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
      if (state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'main' && state.historyViewMode === 'flat') {
        handlers.renderHistoryTable?.();
      }
    } else {
      handlers.scheduleHistoryRefresh?.();
      handlers.scheduleTotalMessageSync?.(500);
    }
    if (state.historyViewMode !== 'flat') {
      handlers.scheduleHistoryRefresh?.();
    }
    handlers.handleLiveMessageForHistory?.(logRow, false);
    handlers.handleLiveMessageForInbox?.(logRow, false);
    handlers.handleLiveMessageStatusForApiLogs?.(logRow);
  });

  socket.on('api:send_logged', (entry) => {
    if (!entry) return;
    handlers.handleLiveApiSendLogged?.(entry);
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

  socket.on('inbox:handoff', (payload) => {
    if (!payload) return;
    handlers.handleInboxHandoffEvent?.(payload);
  });

  socket.on('inbox:read_updated', (payload) => {
    if (!payload) return;
    handlers.handleInboxReadUpdated?.(payload);
  });

  socket.on('message:deleted', (payload) => {
    if (!payload) return;
    handlers.handleLiveMessageDeleted?.(payload);
  });

  socket.on('message:batch_queued', (payload) => {
    handlers.handleMessageBatchEvent?.('queued', payload || {});
  });

  socket.on('message:batch_failed', (payload) => {
    handlers.handleMessageBatchEvent?.('failed', payload || {});
  });

  socket.on('campaign:updated', (payload) => {
    if (!payload) return;
    handlers.handleCampaignUpdated?.(payload);
  });

  socket.on('schedule:updated', (payload) => {
    if (!payload) return;
    handlers.handleScheduleUpdated?.(payload);
  });

  socket.on('contacts:changed', (payload) => {
    if (!payload) return;
    if (payload.kind === 'global_blocklist') {
      handlers.handleGlobalBlocklistChanged?.(payload);
    } else {
      handlers.handleContactsChanged?.(payload);
    }
  });

  socket.on('automation:changed', (payload) => {
    if (!payload) return;
    handlers.handleAutomationChanged?.(payload);
  });

  socket.on('flow:session_updated', (payload) => {
    if (!payload) return;
    handlers.handleFlowSessionUpdated?.(payload);
  });

  socket.on('webhook:delivery_updated', (payload) => {
    if (!payload) return;
    handlers.handleWebhookDeliveryUpdated?.(payload);
  });

  socket.on('audit:logged', (payload) => {
    if (!payload) return;
    handlers.handleAuditLogged?.(payload);
  });

  socket.on('system:metrics_updated', (payload) => {
    if (!payload) return;
    handlers.handleSystemMetricsUpdated?.(payload);
  });

  socket.on('users:changed', (payload) => {
    handlers.handleUsersChanged?.(payload || {});
  });

  socket.on('apikeys:changed', (payload) => {
    handlers.handleApiKeysChanged?.(payload || {});
  });

  socket.on('settings:changed', (payload) => {
    if (!payload) return;
    handlers.handleSettingsChanged?.(payload);
  });

  state.socket = socket;
}
