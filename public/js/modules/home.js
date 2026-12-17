import { HOME_WORKFLOW_STEPS, state } from './state.js';
import { animatePanelEntrance, byId, closeModal, openModal, refreshIcons, setChipActive, showToast } from './ui.js';

export const DEFAULT_SPINTAX_SAMPLE =
  '{Selamat pagi|Halo|Salam hangat} {{nama|Bapak/Ibu}}, pengingat layanan dari {{unit|Unit Layanan}} hari ini pukul 09.00 WIB. Balas STOP untuk berhenti.';

const SPINTAX_FALLBACK_VALUES = {
  nama: 'Bapak/Ibu',
  unit: 'Unit Layanan',
  layanan: 'Informasi Utama',
  kode: 'NOTIF-1024',
};

const HOME_HEATMAP_DATASETS = {
  today: {
    badge: 'Warm-Up Aktif',
    peak: 'Puncak 12:00 WIB (148 pesan)',
    summary: '392 pesan keluar terkirim hari ini',
    bars: [
      { hour: '08', count: 34, pct: 28 },
      { hour: '10', count: 96, pct: 68 },
      { hour: '12', count: 148, pct: 96 },
      { hour: '14', count: 122, pct: 80 },
      { hour: '16', count: 84, pct: 58 },
      { hour: '18', count: 48, pct: 36 },
      { hour: '20', count: 22, pct: 20 },
    ],
  },
  '7d': {
    badge: 'Rata-rata 7 Hari',
    peak: 'Puncak 10:00 WIB (940 pesan)',
    summary: '4.120 pesan keluar 7 hari terakhir',
    bars: [
      { hour: '08', count: 410, pct: 46 },
      { hour: '10', count: 940, pct: 98 },
      { hour: '12', count: 820, pct: 85 },
      { hour: '14', count: 760, pct: 78 },
      { hour: '16', count: 640, pct: 66 },
      { hour: '18', count: 360, pct: 40 },
      { hour: '20', count: 190, pct: 24 },
    ],
  },
};

let activeHeatmapRange = 'today';

export function resolveSpintaxTemplate(rawText) {
  let text = String(rawText || '').trim();
  if (!text) text = DEFAULT_SPINTAX_SAMPLE;

  // Resolve {{variable|default}} tokens first so Spintax nested options inside tokens expand cleanly
  text = text.replace(/\{\{([^{}]+)\}\}/g, (_, inner) => {
    const [keyPart, ...fallbackParts] = inner.split('|');
    if (fallbackParts.length > 0) {
      return fallbackParts.join('|').trim();
    }
    const cleanKey = keyPart.trim().toLowerCase();
    return SPINTAX_FALLBACK_VALUES[cleanKey] || keyPart.trim();
  });

  // Resolve innermost {a|b|c} expressions iteratively up to 6 passes to handle simple nesting safely
  for (let pass = 0; pass < 6; pass += 1) {
    let replaced = false;
    text = text.replace(/\{([^{}]+)\}/g, (full, body) => {
      if (!body.includes('|')) return full;
      const options = body
        .split('|')
        .map((opt) => opt.trim())
        .filter(Boolean);
      if (options.length === 0) return '';
      replaced = true;
      return options[Math.floor(Math.random() * options.length)];
    });
    if (!replaced) break;
  }

  return text;
}

export function setHomeHeatmapRange(rangeKey) {
  const key = HOME_HEATMAP_DATASETS[rangeKey] ? rangeKey : 'today';
  activeHeatmapRange = key;
  const dataset = HOME_HEATMAP_DATASETS[key];

  document.querySelectorAll('button[data-home-heatmap-range]').forEach((btn) => {
    const isActive = btn.dataset.homeHeatmapRange === key;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });

  const badgeEl = byId('homeHeatmapStatusBadge');
  const peakEl = byId('homeHeatmapPeakLabel');
  const summaryEl = byId('homeHeatmapSummaryLabel');
  const barsHost = byId('homeHeatmapBars');
  if (badgeEl) badgeEl.textContent = dataset.badge;
  if (peakEl) peakEl.textContent = dataset.peak;
  if (summaryEl) summaryEl.textContent = dataset.summary;
  if (barsHost) {
    barsHost.innerHTML = dataset.bars
      .map(
        (bar) => `
          <div class="flex flex-col items-center justify-end gap-1.5 h-full group min-w-0">
            <span class="font-mono text-[11px] font-semibold text-slate-300 group-hover:text-white transition-colors tabular-nums">${bar.count}</span>
            <div class="w-full h-20 flex items-end rounded-md bg-white/5 overflow-hidden">
              <div
                class="app-heatmap-bar w-full rounded-t"
                style="height: ${bar.pct}%"
                title="Jam ${bar.hour}:00 WIB - ${bar.count} pesan"
              ></div>
            </div>
            <span class="font-mono text-[11px] text-slate-300 tabular-nums">${bar.hour}</span>
          </div>
        `
      )
      .join('');
  }
}

export function setHomeWorkflowStep(stepKey) {
  const key = HOME_WORKFLOW_STEPS[stepKey] ? stepKey : 'akun';
  const changed = state.activeHomeStep !== key;
  state.activeHomeStep = key;
  const step = HOME_WORKFLOW_STEPS[key];
  const titleEl = byId('homeStepTitle');
  const descEl = byId('homeStepDesc');
  const detailEl = byId('homeStepDetail');
  const panelEl = byId('homeStepPreviewPanel');
  if (titleEl) titleEl.textContent = step.title;
  if (descEl) descEl.textContent = step.desc;
  if (detailEl) detailEl.textContent = step.detail;
  if (changed && panelEl) {
    animatePanelEntrance(panelEl);
  }

  const buttons = document.querySelectorAll('button[data-home-step]');
  setChipActive(buttons, (btn) => btn.dataset.homeStep === key);
  buttons.forEach((btn) => {
    const active = btn.dataset.homeStep === key;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    if (active && panelEl && btn.id) {
      panelEl.setAttribute('aria-labelledby', btn.id);
    }
  });
}

export function randomizeHomeSpintaxDemo({ avoidSame = true } = {}) {
  const outEl = byId('homeSpintaxOutput');
  const inputEl = byId('homeSpintaxInput');
  if (!outEl) return;
  const rawTemplate = inputEl ? inputEl.value : DEFAULT_SPINTAX_SAMPLE;
  const prevText = outEl.textContent?.trim() || '';

  let nextText = resolveSpintaxTemplate(rawTemplate);
  if (avoidSame && prevText) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (nextText !== prevText) break;
      nextText = resolveSpintaxTemplate(rawTemplate);
    }
  }
  state.spintaxDemoIdx += 1;
  outEl.textContent = nextText;
  animatePanelEntrance(outEl);
}

export function renderRegistrationPolicyUi() {
  const loggedIn = Boolean(state.authType);
  const enabled = state.registrationEnabled !== false;
  const defs = state.registrationDefaults || { canCreateSessions: true, maxSessions: 3 };
  const quotaText =
    Number(defs.maxSessions) === 0
      ? 'tanpa batas akun WA'
      : `maksimal ${Number(defs.maxSessions)} akun WhatsApp`;
  const canCreateText = defs.canCreateSessions
    ? `dapat langsung membuat sesi WhatsApp sendiri (${quotaText})`
    : 'aktif sebagai akun operator menunggu penugasan sesi dari Admin';

  const homeHeroRegNote = byId('homeHeroRegNote');
  const homeHeroRegDot = byId('homeHeroRegDot');
  const homePolicySummary = byId('homePolicySummary');
  const regPolicyInfo = byId('regPolicyInfo');
  const regClosedNotice = byId('regClosedNotice');
  const registerForm = byId('registerForm');
  const heroBtnRegister = byId('heroBtnRegister');
  const footerBandBtnRegister = byId('footerBandBtnRegister');
  const homeSpotlightCta = byId('homeSpotlightCta');
  const footerHealthAuthBtn = byId('footerHealthAuthBtn');
  const footerLinkLogin = byId('footerLinkLogin');
  const footerLinkRegister = byId('footerLinkRegister');
  const footerLinkConsole = byId('footerLinkConsole');
  const linkLoginToRegister = byId('linkLoginToRegister');

  if (homeHeroRegNote) {
    homeHeroRegNote.textContent = enabled
      ? `Pendaftaran mandiri terbuka: pendaftar baru otomatis ${canCreateText}.`
      : 'Pendaftaran mandiri sedang ditutup Admin. Gunakan kredensial akun terdaftar atau X-API-Key.';
  }
  if (homeHeroRegDot) {
    homeHeroRegDot.className = enabled
      ? 'w-2.5 h-2.5 rounded-full bg-[var(--emerald-text)] shrink-0'
      : 'w-2.5 h-2.5 rounded-full bg-[var(--amber-border)] shrink-0';
  }
  if (homePolicySummary) {
    if (loggedIn) {
      homePolicySummary.textContent =
        'Sesi Anda aktif di browser ini. Lanjutkan ke ruang kerja konsol untuk mengelola perangkat, antrean, dan webhook.';
    } else {
      homePolicySummary.textContent = enabled
        ? `Akun pengguna baru langsung aktif dan ${canCreateText}.`
        : 'Pembuatan akun baru saat ini dilakukan langsung oleh Administrator melalui panel Sistem & Pengguna.';
    }
  }
  if (regPolicyInfo) {
    regPolicyInfo.textContent = enabled
      ? `Kebijakan aktif: Akun pengguna baru langsung aktif dan ${canCreateText}.`
      : 'Pendaftaran akun baru saat ini dinonaktifkan.';
  }
  if (regClosedNotice) regClosedNotice.classList.toggle('hidden', enabled);
  if (registerForm) registerForm.classList.toggle('hidden', !enabled);
  if (heroBtnRegister) heroBtnRegister.classList.toggle('hidden', !enabled);
  if (linkLoginToRegister) linkLoginToRegister.classList.toggle('hidden', !enabled);

  if (footerBandBtnRegister) {
    if (loggedIn) {
      footerBandBtnRegister.textContent = 'Buka Konsol Gateway';
      footerBandBtnRegister.setAttribute('href', '/dashboard');
      footerBandBtnRegister.dataset.route = '/dashboard';
    } else {
      footerBandBtnRegister.textContent = enabled ? 'Daftar Akun Baru' : 'Masuk ke Konsol';
      footerBandBtnRegister.setAttribute('href', enabled ? '/register' : '/login');
      footerBandBtnRegister.dataset.route = enabled ? '/register' : '/login';
    }
  }

  if (homeSpotlightCta) {
    const labelSpan = homeSpotlightCta.querySelector('[data-cta-label]');
    const nextRoute = loggedIn ? '/dashboard' : '/login';
    const nextLabel = loggedIn ? 'Buka Konsol Gateway' : 'Masuk ke Workspace Konsol';
    homeSpotlightCta.setAttribute('href', nextRoute);
    homeSpotlightCta.dataset.route = nextRoute;
    if (labelSpan) labelSpan.textContent = nextLabel;
  }

  if (footerHealthAuthBtn) {
    const nextRoute = loggedIn ? '/dashboard' : '/login';
    const nextLabel = loggedIn ? 'Buka Konsol Gateway' : 'Masuk';
    footerHealthAuthBtn.setAttribute('href', nextRoute);
    footerHealthAuthBtn.dataset.route = nextRoute;
    footerHealthAuthBtn.setAttribute('aria-label', nextLabel);
    const labelSpan = footerHealthAuthBtn.querySelector('[data-cta-label]');
    if (labelSpan) labelSpan.textContent = nextLabel;
    else footerHealthAuthBtn.textContent = nextLabel;
  }

  if (footerLinkLogin) footerLinkLogin.closest('li')?.classList.toggle('hidden', loggedIn);
  if (footerLinkRegister) footerLinkRegister.closest('li')?.classList.toggle('hidden', loggedIn || !enabled);
  if (footerLinkConsole) footerLinkConsole.closest('li')?.classList.toggle('hidden', !loggedIn);
}

export function bindHomeEvents() {
  document.querySelectorAll('button[data-home-step]').forEach((btn, idx, list) => {
    btn.addEventListener('keydown', (e) => {
      // ArrowLeft/ArrowRight/Home/End handled cleanly by global bindTablistKeyboardNavigation in ui.js
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        const next = list[(idx + 1) % list.length];
        next.focus();
        setHomeWorkflowStep(next.dataset.homeStep);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        const prev = list[(idx - 1 + list.length) % list.length];
        prev.focus();
        setHomeWorkflowStep(prev.dataset.homeStep);
      }
    });
  });

  document.querySelectorAll('button[data-home-heatmap-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setHomeHeatmapRange(btn.dataset.homeHeatmapRange);
    });
  });
  setHomeHeatmapRange(activeHeatmapRange);

  const spintaxBtn = byId('btnHomeRandomSpintax');
  if (spintaxBtn) {
    spintaxBtn.addEventListener('click', () => randomizeHomeSpintaxDemo({ avoidSame: true }));
  }

  const spintaxInput = byId('homeSpintaxInput');
  if (spintaxInput) {
    spintaxInput.addEventListener('input', () => randomizeHomeSpintaxDemo({ avoidSame: false }));
  }

  const spintaxResetBtn = byId('btnHomeResetSpintax');
  if (spintaxResetBtn && spintaxInput) {
    spintaxResetBtn.addEventListener('click', () => {
      spintaxInput.value = DEFAULT_SPINTAX_SAMPLE;
      randomizeHomeSpintaxDemo({ avoidSame: false });
      showToast('Contoh Spintax dikembalikan ke bawaan', 'info');
    });
  }

  const apiCodeEl = byId('homeApiSampleCode');
  if (apiCodeEl && typeof window !== 'undefined' && window.location?.origin?.startsWith('http')) {
    apiCodeEl.textContent = apiCodeEl.textContent.replace('http://localhost:3000', window.location.origin);
  }

  const copyApiBtn = byId('btnHomeCopyApiSample');
  if (copyApiBtn) {
    copyApiBtn.addEventListener('click', async () => {
      const codeText = byId('homeApiSampleCode')?.textContent?.trim() || '';
      if (!codeText) return;
      try {
        await navigator.clipboard.writeText(codeText);
        showToast('Contoh request API disalin ke clipboard', 'success');
      } catch {
        showToast('Salin manual dari blok kode tersedia', 'info');
      }
    });
  }

  const copyHealthBtn = byId('btnFooterCopyHealth');
  if (copyHealthBtn) {
    copyHealthBtn.addEventListener('click', async () => {
      const healthUrl = `${window.location.origin}/api/health`;
      try {
        await navigator.clipboard.writeText(healthUrl);
        showToast('Endpoint /api/health disalin ke clipboard', 'success');
      } catch {
        showToast(`Endpoint: ${healthUrl}`, 'info');
      }
    });
  }

  const checkHealthBtn = byId('btnFooterHealthCheck');
  if (checkHealthBtn) {
    checkHealthBtn.addEventListener('click', async () => {
      const pill = byId('footerHealthStatusBadge');
      checkHealthBtn.disabled = true;
      if (pill) pill.textContent = 'Memeriksa...';
      try {
        const res = await fetch('/api/health', { headers: { Accept: 'application/json' } });
        if (res.ok) {
          const body = await res.json().catch(() => null);
          const statusLabel = body?.data?.status || body?.status || 'ok';
          if (pill) {
            pill.textContent = `200 ${String(statusLabel).toUpperCase()}`;
            pill.className = 'app-badge app-badge-emerald font-mono text-[11px] shrink-0';
          }
          showToast('Endpoint /api/health merespons normal (200)', 'success');
        } else {
          if (pill) {
            pill.textContent = `HTTP ${res.status}`;
            pill.className = 'app-badge app-badge-amber font-mono text-[11px] shrink-0';
          }
          showToast(`Status health: HTTP ${res.status}`, 'warning');
        }
      } catch {
        if (pill) {
          pill.textContent = 'Gagal terhubung';
          pill.className = 'app-badge app-badge-danger font-mono text-[11px] shrink-0';
        }
        showToast('Gagal menghubungi /api/health', 'error');
      } finally {
        checkHealthBtn.disabled = false;
        refreshIcons(checkHealthBtn);
      }
    });
  }

  ['btnOpenTermsModal', 'btnFooterTerms', 'btnRegViewTerms'].forEach((id) => {
    const el = byId(id);
    if (el) el.addEventListener('click', () => openModal('termsModal'));
  });

  document.addEventListener('click', (e) => {
    const anchorLink = e.target.closest('a[data-home-anchor]');
    if (!anchorLink) return;
    if (anchorLink.dataset.mobileNav === 'true') {
      closeModal('mobileNavDrawer');
    }
    const targetId = anchorLink.dataset.homeAnchor;
    const section = targetId ? byId(targetId) : null;
    if (section) {
      e.preventDefault();
      section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
}
