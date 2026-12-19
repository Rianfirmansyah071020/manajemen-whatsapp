import { state } from './modules/state.js';
import { apiFetch, registerOnUnauthorized } from './modules/api.js';
import { bindTablistKeyboardNavigation, byId, closeFloatingMenus, closeModal, openModal, refreshIcons, syncThemeUI, toggleTheme } from './modules/ui.js';
import {
  applyDashboardHashState,
  bindDashboardQuickSearch,
  isAdminRole,
  navigateRoute,
  normalizeRoutePath,
  registerPolicyUiRenderer,
  registerViewLoader,
  switchView,
  toggleUserAccountMenu,
  updateAuthChrome,
} from './modules/router.js';
import { initSocketCallbacks } from './modules/socket.js';
import { bindHomeEvents, renderRegistrationPolicyUi, setHomeWorkflowStep } from './modules/home.js';
import { bindAuthEvents, bootstrapAuthAndLoad, registerPostAuthCallback, resetAuthToLogin } from './modules/auth.js';
import {
  addLiveLog,
  bindSessionEvents,
  loadDashboardAnalytics,
  loadDbLogs,
  loadHealthMetrics,
  loadSessions,
  onPairingCodeReceived,
  patchSessionActivityUi,
  patchSessionQueueUi,
  prependDbLog,
  registerSessionCallbacks,
  renderDbLogs,
  renderLiveLogs,
  renderOverviewMetrics,
  renderSessions,
  renderSessionSelects,
  handleApiKeysChanged,
  handleSessionCreated,
  handleSessionStateChanged,
  handleSystemMetricsUpdated,
  updateQrLoadingText,
  updateQrModalView,
  upsertDbLog,
} from './modules/sessions.js';
import {
  applySinglePickedTarget,
  bindMessagingEvents,
  handleCampaignUpdated,
  handleScheduleUpdated,
  loadBulkTagsForSession,
  loadCampaigns,
  loadCampaignSessionTargets,
  loadSchedules,
  loadSingleTargetMeta,
  switchSendSubtab,
  syncBulkTargetModeUi,
  syncCampTargetModeUi,
} from './modules/messaging.js';
import {
  bindContactEvents,
  handleContactsChanged,
  loadContactsViewData,
  loadSyncedGroupsDirectory,
  refreshTargetPickersIfSessionMatches,
  switchKontakSubtab,
} from './modules/contacts.js';
import {
  bindHistoryEvents,
  clearActiveInboxSession,
  handleInboxMetaUpdatedEvent,
  handleInboxNoteEvent,
  handleInboxPresenceEvent,
  handleLiveApiSendLogged,
  handleInboxHandoffEvent,
  handleInboxReadUpdated,
  handleLiveMessageDeleted,
  handleLiveMessageForHistory,
  handleLiveMessageForInbox,
  handleLiveMessageStatusForApiLogs,
  handleMessageBatchEvent,
  handlePollVoteEvent,
  loadHistoryTable,
  loadInboxConversations,
  loadInboxUnreadSummary,
  loadQueueControls,
  renderHistoryTable,
  renderQueueControls,
  scheduleTotalMessageSync,
  switchRiwayatSubtab,
} from './modules/history.js';
import {
  bindAutomationEvents,
  handleAutomationChanged,
  handleFlowSessionUpdated,
  loadAutoReplies,
  loadFlows,
  loadMessageTokenOptions,
  loadMessageTokens,
  loadSmartSynonyms,
  loadTemplateOptions,
  loadTemplates,
  renderTokenChipBars,
  switchOtomasiSubtab,
} from './modules/automation.js';
import { bindIntegrationEvents, handleWebhookDeliveryUpdated, renderIntegrationPanel } from './modules/integration.js';
import {
  bindSystemEvents,
  handleAuditLogged,
  handleGlobalBlocklistChanged,
  handleSettingsChanged,
  handleUsersChanged,
  loadSystemAdminData,
  loadUsersForAdmin,
  resetUserForm,
  switchSistemSubtab,
} from './modules/system.js';
import { RichTextEditor } from './modules/richTextEditor.js';

const { debounce } = window.GwUtils;

const MODAL_IDS = [
  'termsModal',
  'qrModal',
  'singleTargetModal',
  'groupsModal',
  'waStatusProfileModal',
  'inboxContactModal',
  'inboxRichModal',
  'mapPickerModal',
  'vcardPickerModal',
  'duplicateContactsModal',
  'flowSimModal',
  'flowStatesModal',
  'cloudTemplatesModal',
  'editWebhookEndpointModal',
  'campaignRunsModal',
  'messageDetailModal',
  'apiLogDetailModal',
  'queueJobsModal',
  'sessionAccessModal',
  'sessionModal',
  'profileModal',
  'columnMapperModal',
  'mobileNavDrawer',
];

const scheduleSessionsRefresh = debounce(() => {
  if (state.authType) loadSessions({ silent: true });
}, 1200);

const scheduleHistoryRefresh = debounce(() => {
  if (state.authType && state.activeView === 'riwayat' && state.activeRiwayatSubtab === 'main') {
    const activePage =
      state.historyViewMode === 'flat'
        ? state.historyPagination.page
        : state.historyGroupedPagination.page;
    loadHistoryTable(activePage);
  }
}, 1100);

function onResetAuth(toastMsg = null, nextRoute = null) {
  resetAuthToLogin(toastMsg, nextRoute, [renderLiveLogs, renderDbLogs]);
}

function wireModuleBridges() {
  let handlingUnauthorized = false;
  registerOnUnauthorized((msg) => {
    if (handlingUnauthorized || !state.authType) return;
    handlingUnauthorized = true;
    onResetAuth(msg, '/login');
    setTimeout(() => {
      handlingUnauthorized = false;
    }, 1000);
  });

  registerPolicyUiRenderer(renderRegistrationPolicyUi);

  const isStale = (key) => !state.socket?.connected || state.dirty?.[key] || !state.loadedFlags?.[key];

  registerViewLoader('dasbor', () => {
    const hasTransitional = state.sessions.some((s) =>
      ['connecting', 'authenticated', 'qr_ready'].includes(s.runtime_status || s.status)
    );
    const shouldRefreshSessions = state.sessions.length === 0 || hasTransitional || isStale('sessions');
    if (shouldRefreshSessions) {
      loadSessions({ silent: true });
    } else if (isStale('analytics')) {
      loadDashboardAnalytics();
    }
  });

  registerViewLoader('kirim', () => {
    switchSendSubtab(state.activeSendTab || 'single');
    const hasTransitional = state.sessions.some((s) =>
      ['connecting', 'authenticated', 'qr_ready'].includes(s.runtime_status || s.status)
    );
    if (state.sessions.length === 0 || hasTransitional || isStale('sessions')) {
      loadSessions({ silent: true });
    }
    syncBulkTargetModeUi();
    syncCampTargetModeUi();
    if (isStale('templateOptions')) loadTemplateOptions();
    if (isStale('tokenOptions')) loadMessageTokenOptions();
    if (!state.loadedFlags?.targetPickers || state.dirty?.contacts || state.dirty?.groups) {
      state.loadedFlags.targetPickers = true;
      loadSingleTargetMeta();
      loadBulkTagsForSession();
      loadCampaignSessionTargets();
    }
    if (isStale('campaigns')) loadCampaigns(state.campaignsPagination?.page || 1);
    if (isStale('schedules')) loadSchedules(state.schedulesPagination?.page || 1);
  });

  registerViewLoader('kontak', () => {
    switchKontakSubtab(state.activeKontakSubtab);
  });

  registerViewLoader('riwayat', () => {
    if (state.templateOptions.length === 0 || isStale('templateOptions')) loadTemplateOptions();
    loadQueueControls();
    switchRiwayatSubtab(state.activeRiwayatSubtab, {
      skipInboxLoad: !isStale('inbox') && Boolean(state.loadedFlags?.inbox),
      skipApiLogsLoad: !isStale('apiLogs') && Boolean(state.loadedFlags?.apiLogs),
    });
  });

  registerViewLoader('otomasi', () => {
    switchOtomasiSubtab(state.activeOtomasiSubtab);
  });

  registerViewLoader('integrasi', () => {
    renderIntegrationPanel();
  });

  registerViewLoader('sistem', () => {
    if (!isAdminRole()) return;
    resetUserForm();
    switchSistemSubtab(state.activeSistemSubtab);
  });

  registerSessionCallbacks({
    applySinglePickedTarget,
    loadSingleTargetMeta,
    loadBulkTagsForSession,
    loadCampaignSessionTargets,
    loadContactsViewData,
    loadInboxConversations,
    renderQueueControls,
    renderIntegrationPanel,
    loadSyncedGroupsDirectory,
    refreshTargetPickersIfSessionMatches,
    renderTokenChipBars,
    onSystemMetricsRealtime: () => {
      if (isAdminRole() && state.activeView === 'sistem' && state.activeSistemSubtab === 'metrics') {
        loadSystemAdminData();
      }
    },
    onAuthExpired: (msg) => onResetAuth(msg),
  });

  const syncActiveViewOnReconnect = () => {
    if (!state.authType || state.currentRoute !== '/dashboard') return;
    loadHealthMetrics();
    const view = state.activeView;
    if (view === 'dasbor') {
      loadDashboardAnalytics();
    } else if (view === 'kirim') {
      if (state.dirty?.templateOptions) loadTemplateOptions();
      if (state.dirty?.tokenOptions) loadMessageTokenOptions({ force: true });
      if (state.activeSendTab === 'bulk') loadCampaigns(state.campaignsPagination?.page || 1);
      else if (state.activeSendTab === 'schedule') loadSchedules(state.schedulesPagination?.page || 1);
    } else if (view === 'kontak') {
      switchKontakSubtab(state.activeKontakSubtab);
    } else if (view === 'riwayat') {
      loadQueueControls();
      switchRiwayatSubtab(state.activeRiwayatSubtab);
    } else if (view === 'otomasi') {
      switchOtomasiSubtab(state.activeOtomasiSubtab);
    } else if (view === 'integrasi') {
      renderIntegrationPanel();
    } else if (view === 'sistem' && isAdminRole()) {
      switchSistemSubtab(state.activeSistemSubtab);
    }
  };

  initSocketCallbacks({
    addLiveLog,
    prependDbLog,
    upsertDbLog,
    renderOverviewMetrics,
    renderSessions,
    renderSessionSelects,
    patchSessionQueueUi,
    patchSessionActivityUi,
    onPairingCodeReceived,
    updateQrModalView,
    updateQrLoadingText,
    loadSessions,
    renderIntegrationPanel,
    renderQueueControls,
    renderHistoryTable,
    scheduleSessionsRefresh,
    scheduleHistoryRefresh,
    handleSessionCreated,
    handleSessionStateChanged,
    handleSystemMetricsUpdated,
    handleApiKeysChanged,
    handleLiveMessageForHistory,
    handleLiveMessageForInbox,
    handleLiveApiSendLogged,
    handleLiveMessageStatusForApiLogs,
    handleLiveMessageDeleted,
    handleMessageBatchEvent,
    handlePollVoteEvent,
    handleInboxPresenceEvent,
    handleInboxMetaUpdatedEvent,
    handleInboxNoteEvent,
    handleInboxHandoffEvent,
    handleInboxReadUpdated,
    handleCampaignUpdated,
    handleScheduleUpdated,
    handleContactsChanged,
    handleAutomationChanged,
    handleFlowSessionUpdated,
    handleWebhookDeliveryUpdated,
    handleAuditLogged,
    handleUsersChanged,
    handleSettingsChanged,
    handleGlobalBlocklistChanged,
    clearActiveInboxSession,
    loadInboxUnreadSummary,
    scheduleTotalMessageSync,
    syncActiveViewOnReconnect,
    onAuthExpired: (msg) => onResetAuth(msg, '/login'),
  });

  registerPostAuthCallback(async () => {
    const tasks = [loadHealthMetrics(), loadSessions(), loadDbLogs(), loadInboxUnreadSummary(), loadMessageTokenOptions()];
    if (isAdminRole()) {
      tasks.push(
        apiFetch('/api/system/settings')
          .then((r) => {
            if (r?.data) state.systemSettings = r.data;
          })
          .catch(() => {})
      );
    }
    await Promise.all(tasks);
  });
}

function bindGlobalShellEvents() {
  byId('btnThemeToggle')?.addEventListener('click', toggleTheme);

  byId('btnUserAccountMenu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleUserAccountMenu();
  });

  byId('btnAccountApiAccess')?.addEventListener('click', () => {
    closeFloatingMenus();
    switchView('integrasi');
  });

  byId('btnMobileMenu')?.addEventListener('click', () => {
    byId('btnMobileMenu').setAttribute('aria-expanded', 'true');
    openModal('mobileNavDrawer');
  });
  byId('btnCloseMobileMenu')?.addEventListener('click', () => closeModal('mobileNavDrawer'));

  window.addEventListener('popstate', () => {
    state.currentRoute = normalizeRoutePath(window.location.pathname);
    updateAuthChrome();
    if (state.authType && state.currentRoute === '/dashboard') {
      const hashState = applyDashboardHashState();
      switchView(hashState.view || state.activeView, hashState.sub);
    }
  });

  document.addEventListener('click', (e) => {
    const routeLink = e.target.closest('a[data-route]');
    if (routeLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
      e.preventDefault();
      navigateRoute(routeLink.dataset.route);
      return;
    }
    const stepBtn = e.target.closest('button[data-home-step]');
    if (stepBtn) {
      setHomeWorkflowStep(stepBtn.dataset.homeStep);
      return;
    }
    const navBtn = e.target.closest('button[data-nav-view]');
    if (navBtn) {
      switchView(navBtn.dataset.navView);
      if (navBtn.dataset.mobileNav === 'true') closeModal('mobileNavDrawer');
      return;
    }
    const drawerAction = e.target.closest('button[data-drawer-action]');
    if (drawerAction) {
      closeModal('mobileNavDrawer');
      if (drawerAction.dataset.drawerAction === 'profile') {
        byId('btnProfileModal')?.click();
      } else if (drawerAction.dataset.drawerAction === 'integrasi') {
        switchView('integrasi');
      } else if (drawerAction.dataset.drawerAction === 'logout') {
        byId('btnLogoutAuth')?.click();
      }
      return;
    }
    if (!e.target.closest('#userAccountDropdownWrap')) {
      toggleUserAccountMenu(false);
    }
    const shortcut = e.target.closest('button[data-nav-target]');
    if (shortcut) {
      switchView(shortcut.dataset.navTarget);
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  MODAL_IDS.forEach((id) => {
    const el = byId(id);
    if (el) {
      el.addEventListener('click', (e) => {
        if (e.target === el) closeModal(id);
      });
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const accMenu = byId('userAccountMenuPanel');
    if (accMenu && !accMenu.classList.contains('hidden')) {
      toggleUserAccountMenu(false);
      byId('btnUserAccountMenu')?.focus();
      return;
    }
    if (window.Swal && window.Swal.isVisible?.()) {
      const popup = typeof window.Swal.getPopup === 'function' ? window.Swal.getPopup() : null;
      if (popup && !popup.classList.contains('swal2-toast')) return;
    }
    // Close only the topmost open modal so nested modals dismiss one layer at a time.
    const stack = state.modalFocusStack || [];
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const modal = byId(stack[i].modalId);
      if (modal && !modal.classList.contains('hidden')) {
        closeModal(stack[i].modalId);
        return;
      }
    }
    MODAL_IDS.forEach((id) => {
      const modal = byId(id);
      if (modal && !modal.classList.contains('hidden')) closeModal(id);
    });
  });
}

async function init() {
  state.currentRoute = normalizeRoutePath(window.location.pathname);
  syncThemeUI();
  if (window.LiveSelect) window.LiveSelect.init();
  RichTextEditor.registerTokenProvider((textareaEl) => {
    const id = textareaEl?.id || '';
    let sid = '';
    if (id === 'singleMessageBody') sid = byId('singleSessionSelect')?.value || '';
    else if (id === 'bulkMessageBody') sid = byId('bulkSessionSelect')?.value || '';
    else if (id === 'campMessageBody') sid = byId('campSessionSelect')?.value || '';
    else if (id === 'schedMessageBody') sid = byId('schedSessionSelect')?.value || '';
    else if (id === 'templateBodyInput' || id === 'templateVariantsInput') sid = byId('templateSessionSelect')?.value || '';
    else if (id === 'arReplyInput') sid = byId('arSessionSelect')?.value || '';
    else if (id === 'inboxReplyInput') sid = state.inboxActiveConv?.session_id || '';
    else if (id === 'integTestMessage') sid = byId('integrationSessionSelect')?.value || '';
    else if (textareaEl?.dataset?.stepField === 'prompt') sid = byId('flowSessionSelect')?.value || '';
    return (state.messageTokenOptions || [])
      .filter((t) => !t.session_id || (sid && t.session_id === sid))
      .sort((a, b) => (Number(a.sort_order ?? 100) - Number(b.sort_order ?? 100)) || (Number(a.id) - Number(b.id)));
  });
  RichTextEditor.init();
  bindTablistKeyboardNavigation(document);

  wireModuleBridges();
  bindGlobalShellEvents();
  bindDashboardQuickSearch();
  bindHomeEvents();
  bindAuthEvents(onResetAuth);
  bindSessionEvents();
  bindMessagingEvents();
  bindContactEvents();
  bindHistoryEvents();
  bindAutomationEvents();
  bindIntegrationEvents();
  bindSystemEvents();

  refreshIcons();
  await bootstrapAuthAndLoad(() => onResetAuth());

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.authType && state.currentRoute === '/dashboard') {
      const metricsStale = !state.socket?.connected || Date.now() - (state.lastMetricsEventAt || 0) > 45000;
      if (metricsStale) {
        loadHealthMetrics();
        loadSessions({ silent: true });
      } else if (state.dirty?.sessions) {
        loadSessions({ silent: true });
      }
    }
  });

  setInterval(() => {
    if (state.authType && !document.hidden && state.currentRoute === '/dashboard' && state.activeView === 'dasbor') {
      const socketHealthy = Boolean(state.socket?.connected);
      const metricsAgeMs = Date.now() - (state.lastMetricsEventAt || 0);
      if (!socketHealthy || metricsAgeMs > 45000) {
        loadHealthMetrics();
      }
    }
  }, 15000);
}

init();
