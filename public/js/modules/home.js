import { HOME_WORKFLOW_STEPS, state } from './state.js';
import { animatePanelEntrance, byId, openModal, setChipActive, showToast } from './ui.js';

export function setHomeWorkflowStep(stepKey) {
  const key = HOME_WORKFLOW_STEPS[stepKey] ? stepKey : 'akun';
  const changed = state.activeHomeStep !== key;
  state.activeHomeStep = key;
  const step = HOME_WORKFLOW_STEPS[key];
  const titleEl = byId('homeStepTitle');
  const descEl = byId('homeStepDesc');
  const detailEl = byId('homeStepDetail');
  if (titleEl) titleEl.textContent = step.title;
  if (descEl) descEl.textContent = step.desc;
  if (detailEl) detailEl.textContent = step.detail;
  if (changed && titleEl?.parentElement) {
    animatePanelEntrance(titleEl.parentElement);
  }

  const buttons = document.querySelectorAll('button[data-home-step]');
  setChipActive(buttons, (btn) => btn.dataset.homeStep === key);
  buttons.forEach((btn) => {
    btn.setAttribute('aria-selected', btn.dataset.homeStep === key ? 'true' : 'false');
  });
}

export function randomizeHomeSpintaxDemo() {
  const outEl = byId('homeSpintaxOutput');
  if (!outEl) return;
  const greetings = ['Selamat pagi', 'Halo', 'Salam sehat'];
  const names = ['Bapak/Ibu', 'Rekan Unit', 'Pasien Terdaftar'];
  const clinics = ['Poliklinik', 'Poli Gigi', 'Unit Rawat Jalan'];
  const idx = state.spintaxDemoIdx % 3;
  state.spintaxDemoIdx += 1;
  outEl.textContent = `${greetings[idx]} ${names[(idx + 1) % 3]}, jadwal kontrol ${clinics[(idx + 2) % 3]} Anda tercatat hari ini pukul 09.00 WIB. Balas STOP jika tidak ingin menerima pengingat.`;
  animatePanelEntrance(outEl);
}

export function renderRegistrationPolicyUi() {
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
  const homePolicySummary = byId('homePolicySummary');
  const regPolicyInfo = byId('regPolicyInfo');
  const regClosedNotice = byId('regClosedNotice');
  const registerForm = byId('registerForm');
  const heroBtnRegister = byId('heroBtnRegister');
  const footerBandBtnRegister = byId('footerBandBtnRegister');
  const linkLoginToRegister = byId('linkLoginToRegister');

  if (homeHeroRegNote) {
    homeHeroRegNote.textContent = enabled
      ? `Pendaftaran mandiri sedang dibuka. Pendaftar baru otomatis ${canCreateText}.`
      : 'Pendaftaran mandiri saat ini dinonaktifkan Admin. Gunakan akun yang sudah terdaftar.';
  }
  if (homePolicySummary) {
    homePolicySummary.textContent = enabled
      ? `Akun pengguna baru langsung aktif dan ${canCreateText}.`
      : 'Pembuatan akun baru saat ini dilakukan langsung oleh Administrator melalui panel Sistem & Pengguna.';
  }
  if (regPolicyInfo) {
    regPolicyInfo.textContent = enabled
      ? `Kebijakan aktif: Akun pengguna baru langsung aktif dan ${canCreateText}.`
      : 'Pendaftaran akun baru saat ini dinonaktifkan.';
  }
  if (regClosedNotice) regClosedNotice.classList.toggle('hidden', enabled);
  if (registerForm) registerForm.classList.toggle('hidden', !enabled);
  if (heroBtnRegister) heroBtnRegister.classList.toggle('hidden', !enabled);
  if (footerBandBtnRegister) {
    footerBandBtnRegister.textContent = enabled ? 'Daftar Akun Baru' : 'Masuk ke Konsol';
    footerBandBtnRegister.setAttribute('href', enabled ? '/register' : '/login');
    footerBandBtnRegister.dataset.route = enabled ? '/register' : '/login';
  }
  if (linkLoginToRegister) linkLoginToRegister.classList.toggle('hidden', !enabled);
}

export function bindHomeEvents() {
  document.querySelectorAll('button[data-home-step]').forEach((btn, idx, list) => {
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        const next = list[(idx + 1) % list.length];
        next.focus();
        setHomeWorkflowStep(next.dataset.homeStep);
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        const prev = list[(idx - 1 + list.length) % list.length];
        prev.focus();
        setHomeWorkflowStep(prev.dataset.homeStep);
      }
    });
  });

  const spintaxBtn = byId('btnHomeRandomSpintax');
  if (spintaxBtn) {
    spintaxBtn.addEventListener('click', randomizeHomeSpintaxDemo);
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

  ['btnOpenTermsModal', 'btnFooterTerms', 'btnRegViewTerms'].forEach((id) => {
    const el = byId(id);
    if (el) el.addEventListener('click', () => openModal('termsModal'));
  });

  document.addEventListener('click', (e) => {
    const anchorLink = e.target.closest('a[data-home-anchor]');
    if (!anchorLink) return;
    const targetId = anchorLink.dataset.homeAnchor;
    const section = targetId ? byId(targetId) : null;
    if (section) {
      e.preventDefault();
      section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  });
}
