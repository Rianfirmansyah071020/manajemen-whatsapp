import { STORAGE_KEY_API, state } from './state.js';
import { byId, closeFloatingMenus, setTabActive, showToast } from './ui.js';
import { apiFetch } from './api.js';
import { getDashboardHashState, navigateRoute, switchView, updateAuthChrome } from './router.js';
import { connectSocket, disconnectSocket } from './socket.js';

let postAuthCallback = async () => {};

export function registerPostAuthCallback(fn) {
  postAuthCallback = fn;
}

export function resetAuthToLogin(toastMsg = null, nextRoute = null, resetViewCallbacks = []) {
  localStorage.removeItem(STORAGE_KEY_API);
  state.apiKey = '';
  state.authType = null;
  state.role = null;
  state.currentUser = null;
  state.usingDefaultPassword = false;
  state.dismissedPasswordBanner = false;
  state.quota = null;
  state.activeView = 'dasbor';
  state.sessions = [];
  state.dbLogs = [];
  state.liveLogs = [];
  state.users = [];
  state.templates = [];
  state.templateOptions = [];
  state.messageTokens = [];
  state.messageTokenOptions = [];
  state.autoReplies = [];
  state.campaigns = [];
  state.schedules = [];
  state.historyRows = [];
  state.webhookLogs = [];
  state.auditLogs = [];
  state.inboxConversations = [];
  state.inboxActiveConv = null;
  state.inboxThread = [];
  state.inboxThreadMeta = { hasMore: false, oldestId: null, loadingOlder: false };
  state.inboxMobileThreadOpen = false;
  state.inboxUnreadMap.clear();
  state.inboxSessionUnreadTotals?.clear();
  const unreadBadge = byId('inboxTabUnreadBadge');
  if (unreadBadge) {
    unreadBadge.textContent = '0';
    unreadBadge.classList.add('hidden');
  }
  state.syncedGroups = [];
  state.selectedGroupJidsManage.clear();
  state.activeGroupsModalSessionId = null;
  state.activeKontakSubtab = 'contacts';
  closeFloatingMenus();
  if (state.mediaObjectUrls instanceof Map) {
    for (const objUrl of state.mediaObjectUrls.values()) {
      try {
        URL.revokeObjectURL(objUrl);
      } catch {}
    }
    state.mediaObjectUrls.clear();
  }
  state.uploadedMedia = { single: [], bulk: [], camp: [], inbox: [], autoreply: [], sched: [] };
  state.inboxQuoteTarget = null;
  state.inboxFilter = { unreadOnly: false, q: '' };
  state.liveLogFilter = { level: 'all', q: '' };
  if (state.qrTimer?.timerId) {
    clearInterval(state.qrTimer.timerId);
    state.qrTimer = { sessionId: null, expiresAt: 0, timerId: null };
  }

  ['bulk', 'camp'].forEach((k) => {
    state.targetPickers[k].sessionId = '';
    state.targetPickers[k].contacts = [];
    state.targetPickers[k].tags = [];
    state.targetPickers[k].groups = [];
    state.targetPickers[k].selectedContactIds.clear();
    state.targetPickers[k].selectedContactsMap?.clear();
    state.targetPickers[k].selectedGroupJids.clear();
    state.targetPickers[k].selectedGroupsMap?.clear();
  });

  state.singleTargetPicker = {
    sessionId: '',
    type: 'all',
    tagId: '',
    search: '',
    tags: [],
    contacts: [],
    groups: [],
    groupsNote: '',
    page: 1,
    totalContacts: 0,
    totalPages: 1,
    loading: false,
    loadingMore: false,
    reqSeq: 0,
    pickedTarget: null,
    suggestionsVisible: false,
    suggestionItems: [],
    suggestionHighlightIdx: -1,
  };
  byId('singleSelectedTargetBadge')?.classList.add('hidden');
  byId('singleTargetSuggestions')?.classList.add('hidden');

  state.searchQuery = '';
  state.statusFilter = 'all';
  state.logSessionFilter = '';

  const clearIds = ['loginUsername', 'loginPassword', 'quickTargetInput', 'quickMessageInput', 'sessionSearchInput'];
  clearIds.forEach((id) => {
    const el = byId(id);
    if (el) el.value = '';
  });

  const quickFeedback = byId('quickSendFeedback');
  if (quickFeedback) quickFeedback.textContent = '';

  ['registerFormError', 'loginCredentialsError', 'authFormError'].forEach((id) => {
    const el = byId(id);
    if (el) el.classList.add('hidden');
  });

  resetViewCallbacks.forEach((fn) => fn());
  disconnectSocket();

  if (nextRoute) {
    navigateRoute(nextRoute, { replace: false });
  } else {
    updateAuthChrome();
  }
  if (toastMsg) showToast(toastMsg, 'info');
}

export async function bootstrapAuthAndLoad(onReset) {
  try {
    const statusRes = await apiFetch('/api/auth/status');
    state.registrationEnabled = statusRes.registrationEnabled !== false;
    if (statusRes.registrationDefaults) {
      state.registrationDefaults = statusRes.registrationDefaults;
    }
    if (!statusRes.authenticated || !statusRes.data) {
      onReset();
      return;
    }
    const info = statusRes.data;
    if (info.type === 'user') {
      state.authType = 'user';
      state.role = info.user.role;
      state.currentUser = info.user;
      state.usingDefaultPassword = Boolean(info.usingDefaultPassword);
      state.quota = {
        canCreateSessions: info.user.can_create_sessions,
        maxSessions: info.user.max_sessions,
        ownedCount: info.ownedSessionsCount || 0,
      };
    } else {
      state.authType = 'apikey';
      state.role = info.role;
      state.currentUser = null;
      state.usingDefaultPassword = false;
    }

    if (state.currentRoute === '/login' || state.currentRoute === '/register') {
      state.currentRoute = '/dashboard';
      window.history.replaceState({ path: '/dashboard' }, '', '/dashboard');
    }

    const hashState = state.currentRoute === '/dashboard' ? getDashboardHashState() : { view: '', sub: '' };
    if (hashState.sub) {
      if (hashState.view === 'riwayat' && ['main', 'inbox'].includes(hashState.sub)) {
        state.activeRiwayatSubtab = hashState.sub;
      } else if (hashState.view === 'kontak' && ['contacts', 'groups'].includes(hashState.sub)) {
        state.activeKontakSubtab = hashState.sub;
      } else if (hashState.view === 'otomasi' && ['templates', 'autoreply', 'tokens'].includes(hashState.sub)) {
        state.activeOtomasiSubtab = hashState.sub;
      } else if (hashState.view === 'sistem' && ['users', 'settings', 'metrics'].includes(hashState.sub)) {
        state.activeSistemSubtab = hashState.sub;
      }
    }

    updateAuthChrome();
    connectSocket();
    state.isBootstrappingRoute = true;
    try {
      await postAuthCallback().catch(() => {});
    } finally {
      state.isBootstrappingRoute = false;
    }
    if (state.currentRoute === '/dashboard') {
      switchView(hashState.view || state.activeView, hashState.sub);
    }
  } catch {
    onReset();
  }
}

export function bindAuthEvents(onReset) {
  const tabCreds = byId('tabLoginCredentials');
  const tabKey = byId('tabLoginApiKey');
  const credsForm = byId('loginCredentialsForm');
  const authForm = byId('authForm');
  let pending2faTempToken = '';

  if (tabCreds && tabKey && credsForm && authForm) {
    tabCreds.addEventListener('click', () => {
      setTabActive([tabCreds, tabKey], (b) => b === tabCreds);
      credsForm.classList.remove('hidden');
      authForm.classList.add('hidden');
    });

    tabKey.addEventListener('click', () => {
      setTabActive([tabCreds, tabKey], (b) => b === tabKey);
      authForm.classList.remove('hidden');
      credsForm.classList.add('hidden');
    });
  }

  const bindVisibilityToggle = (btnId, inputId) => {
    const btn = byId(btnId);
    const input = byId(inputId);
    if (!btn || !input) return;
    btn.addEventListener('click', () => {
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      btn.textContent = hidden ? 'Tutup' : 'Lihat';
      btn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
    });
  };
  bindVisibilityToggle('btnToggleLoginPassword', 'loginPassword');
  bindVisibilityToggle('btnToggleRegPassword', 'regPassword');
  bindVisibilityToggle('btnToggleKeyVisibility', 'inputApiKey');

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-toggle-pwd]');
    if (!btn) return;
    const input = byId(btn.dataset.togglePwd);
    if (!input) return;
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    btn.textContent = hidden ? 'Tutup' : 'Lihat';
    btn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
  });

  const btnLogout = byId('btnLogoutAuth');
  if (btnLogout) {
    btnLogout.addEventListener('click', async () => {
      try {
        await apiFetch('/api/auth/logout', { method: 'POST' });
      } catch {}
      onReset('Anda telah keluar dari konsol', '/login');
    });
  }

  const registerForm = byId('registerForm');
  if (registerForm) {
    const regErr = byId('registerFormError');
    const clearRegError = () => regErr?.classList.add('hidden');
    registerForm.addEventListener('input', clearRegError);
    registerForm.addEventListener('change', clearRegError);
    registerForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      regErr.classList.add('hidden');
      const fullNameEl = byId('regFullName');
      const usernameEl = byId('regUsername');
      const passEl = byId('regPassword');
      const confirmEl = byId('regConfirmPassword');
      const agreeEl = byId('regAgreeTerms');
      const submitBtn = byId('btnRegisterSubmit');

      const full_name = fullNameEl.value.trim();
      const username = usernameEl.value.trim();
      const password = passEl.value;
      const confirmPassword = confirmEl.value;

      if (full_name.length < 2) {
        const msg = 'Nama lengkap minimal 2 karakter.';
        regErr.textContent = msg;
        regErr.classList.remove('hidden');
        showToast(msg, 'warn');
        fullNameEl.focus();
        return;
      }
      if (!/^[a-zA-Z0-9._-]{3,40}$/.test(username)) {
        const msg = 'Username wajib 3-40 karakter tanpa spasi (huruf, angka, ., _, atau -).';
        regErr.textContent = msg;
        regErr.classList.remove('hidden');
        showToast(msg, 'warn');
        usernameEl.focus();
        return;
      }
      if (password.length < 6) {
        const msg = 'Password minimal 6 karakter.';
        regErr.textContent = msg;
        regErr.classList.remove('hidden');
        showToast(msg, 'warn');
        passEl.focus();
        return;
      }
      if (password !== confirmPassword) {
        const msg = 'Konfirmasi password tidak cocok.';
        regErr.textContent = msg;
        regErr.classList.remove('hidden');
        showToast(msg, 'warn');
        confirmEl.focus();
        return;
      }
      if (!agreeEl.checked) {
        const msg = 'Centang persetujuan Ketentuan Penggunaan & Privasi terlebih dahulu.';
        regErr.textContent = msg;
        regErr.classList.remove('hidden');
        showToast(msg, 'warn');
        agreeEl.focus();
        return;
      }

      const originalBtnText = submitBtn.textContent;
      submitBtn.disabled = true;
      submitBtn.textContent = 'Mendaftarkan akun...';
      try {
        localStorage.removeItem(STORAGE_KEY_API);
        state.apiKey = '';
        await apiFetch('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ full_name, username, password, confirmPassword }),
        });
        fullNameEl.value = '';
        usernameEl.value = '';
        passEl.value = '';
        confirmEl.value = '';
        agreeEl.checked = false;
        state.currentRoute = '/dashboard';
        window.history.replaceState({ path: '/dashboard' }, '', '/dashboard');
        await bootstrapAuthAndLoad(onReset);
        showToast('Akun berhasil dibuat. Anda langsung masuk ke konsol.', 'success');
      } catch (err) {
        const msg = err.message || 'Gagal mendaftarkan akun.';
        regErr.textContent = msg;
        regErr.classList.remove('hidden');
        showToast(msg, 'error');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = originalBtnText;
      }
    });
  }

  if (credsForm) {
    byId('btnCancel2faLogin')?.addEventListener('click', () => {
      pending2faTempToken = '';
      byId('login2faBox')?.classList.add('hidden');
      if (byId('login2faCodeInput')) byId('login2faCodeInput').value = '';
      if (byId('loginUsername')) byId('loginUsername').readOnly = false;
      if (byId('loginPassword')) byId('loginPassword').readOnly = false;
      byId('loginCredentialsError')?.classList.add('hidden');
    });

    credsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = byId('loginCredentialsError');
      const submitBtn = byId('btnLoginSubmit');
      const userEl = byId('loginUsername');
      const passEl = byId('loginPassword');
      const totpInput = byId('login2faCodeInput');
      errEl.classList.add('hidden');

      if (pending2faTempToken) {
        const code = String(totpInput?.value || '').trim();
        if (!code) {
          const msg = 'Masukkan kode verifikasi 2FA 6 digit atau kode pemulihan.';
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
          showToast(msg, 'warn');
          totpInput?.focus();
          return;
        }
        submitBtn.disabled = true;
        try {
          await apiFetch('/api/auth/2fa/verify-login', {
            method: 'POST',
            body: JSON.stringify({ tempToken: pending2faTempToken, code }),
          });
          pending2faTempToken = '';
          if (totpInput) totpInput.value = '';
          byId('login2faBox')?.classList.add('hidden');
          userEl.readOnly = false;
          passEl.readOnly = false;
          passEl.value = '';
          state.currentRoute = '/dashboard';
          window.history.replaceState({ path: '/dashboard' }, '', '/dashboard');
          await bootstrapAuthAndLoad(onReset);
          showToast('Verifikasi 2FA berhasil', 'success');
        } catch (err) {
          const msg = err.message || 'Kode 2FA tidak valid.';
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
          showToast(msg, 'error');
        } finally {
          submitBtn.disabled = false;
        }
        return;
      }

      const username = userEl.value.trim();
      const password = passEl.value;
      if (!username || !password) {
        const msg = 'Username dan password wajib diisi.';
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        showToast(msg, 'warn');
        return;
      }
      submitBtn.disabled = true;
      try {
        localStorage.removeItem(STORAGE_KEY_API);
        state.apiKey = '';
        const res = await apiFetch('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password }),
        });
        if (res?.requires2fa || res?.data?.requires2fa) {
          pending2faTempToken = res.data?.tempToken || '';
          userEl.readOnly = true;
          passEl.readOnly = true;
          const noteEl = byId('login2faUserNote');
          if (noteEl) noteEl.textContent = `Akun ${username} mengaktifkan 2FA.`;
          byId('login2faBox')?.classList.remove('hidden');
          totpInput?.focus();
          showToast('Masukkan kode Authenticator 2FA Anda', 'info');
          return;
        }
        passEl.value = '';
        state.currentRoute = '/dashboard';
        window.history.replaceState({ path: '/dashboard' }, '', '/dashboard');
        await bootstrapAuthAndLoad(onReset);
        showToast('Berhasil masuk ke dashboard', 'success');
      } catch (err) {
        const msg = err.message || 'Gagal login.';
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        showToast(msg, 'error');
      } finally {
        submitBtn.disabled = false;
      }
    });
  }

  if (authForm) {
    authForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = byId('authFormError');
      const inputEl = byId('inputApiKey');
      errEl.classList.add('hidden');
      const key = inputEl.value.trim();
      if (!key) {
        const msg = 'API Key wajib diisi.';
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        showToast(msg, 'warn');
        return;
      }
      const prevKey = state.apiKey;
      state.apiKey = key;
      try {
        await apiFetch('/api/auth/me');
        localStorage.setItem(STORAGE_KEY_API, key);
        inputEl.value = '';
        state.currentRoute = '/dashboard';
        window.history.replaceState({ path: '/dashboard' }, '', '/dashboard');
        await bootstrapAuthAndLoad(onReset);
        showToast('API Key terverifikasi', 'success');
      } catch (err) {
        state.apiKey = prevKey;
        const msg = err.message || 'API Key tidak diterima server.';
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        showToast(msg, 'error');
      }
    });
  }
}
