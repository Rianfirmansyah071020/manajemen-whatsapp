import {
  computeTextStats,
  editorHtmlToWhatsApp,
  escapeHtml,
  sanitizePastedHtmlToWhatsApp,
  whatsappToEditorHtml,
} from './whatsappFormat.js';
import {
  EMOJI_CATEGORIES,
  loadRecentEmojis,
  recordRecentEmoji,
  searchEmojiCatalog,
} from './emojiCatalog.js';

const TEXTAREA_VALUE_DESC = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
const TEXTAREA_DISABLED_DESC = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'disabled');
const TEXTAREA_FOCUS = HTMLTextAreaElement.prototype.focus;

const INBOX_TOOLBAR_PREF_KEY = 'wa_gateway_inbox_rte_toolbar_v1';

const BUILTIN_VARIABLES = [
  { label: 'Nama Penerima', token: '{{nama|Bapak/Ibu}}', desc: 'Nama kontak / kolom nama CSV' },
  { label: 'Sapaan Waktu', token: '{{sapaan_waktu}}', desc: 'Otomatis: pagi / siang / sore / malam WIB' },
  { label: 'Tanggal Hari Ini', token: '{{tanggal_hari_ini}}', desc: 'Tanggal WIB format DD/MM/YYYY' },
  { label: 'Hari', token: '{{hari}}', desc: 'Nama hari WIB (Senin..Minggu)' },
  { label: 'Jam Sekarang', token: '{{jam}}', desc: 'Jam WIB format HH.MM' },
  { label: 'Nama Akun', token: '{{nama_akun}}', desc: 'Nama profil akun WA pengirim' },
];

const SVG_ICONS = {
  undo: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>',
  redo: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7"/></svg>',
  bold: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8"/></svg>',
  italic: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="19" x2="10" y1="4" y2="4"/><line x1="14" x2="5" y1="20" y2="20"/><line x1="15" x2="9" y1="4" y2="20"/></svg>',
  strike: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/></svg>',
  code: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  codeblock: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m10 10-2 2 2 2"/><path d="m14 10 2 2-2 2"/></svg>',
  quote: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z"/><path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z"/></svg>',
  ul: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="8" x2="21" y1="6" y2="6"/><line x1="8" x2="21" y1="12" y2="12"/><line x1="8" x2="21" y1="18" y2="18"/><line x1="3" x2="3.01" y1="6" y2="6"/><line x1="3" x2="3.01" y1="12" y2="12"/><line x1="3" x2="3.01" y1="18" y2="18"/></svg>',
  ol: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="10" x2="21" y1="6" y2="6"/><line x1="10" x2="21" y1="12" y2="12"/><line x1="10" x2="21" y1="18" y2="18"/><path d="M4 6h1v4"/><path d="M4 10h2"/><path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1"/></svg>',
  clear: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>',
  emoji: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" x2="9.01" y1="9" y2="9"/><line x1="15" x2="15.01" y1="9" y2="9"/></svg>',
  vars: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1"/><path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1"/></svg>',
  find: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>',
  expand: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>',
  shrink: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" x2="21" y1="10" y2="3"/><line x1="3" x2="10" y1="21" y2="14"/></svg>',
  sliders: '<svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" x2="20" y1="7" y2="7"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="17" y2="17"/><circle cx="9" cy="7" r="2" fill="var(--bg-surface)"/><circle cx="15" cy="12" r="2" fill="var(--bg-surface)"/><circle cx="11" cy="17" r="2" fill="var(--bg-surface)"/></svg>',
};

const instances = new Map();
let rootObserver = null;
let sharedPopoverEl = null;
let activePopoverOwner = null;
let activePopoverKind = null;
let activePopoverAnchor = null;
let fullscreenBackdropEl = null;
let activeFullscreenController = null;
let customTokenProvider = null;

export function registerRichEditorTokenProvider(fn) {
  customTokenProvider = typeof fn === 'function' ? fn : null;
}

function getLayoutClassesFromTextarea(textareaEl) {
  const tokens = String(textareaEl.className || '').split(/\s+/).filter(Boolean);
  const wrapTokens = [];
  const wrapPrefixes = [
    'flex-',
    'shrink-',
    'min-w-',
    'max-w-',
    'w-',
    'sm:w-',
    'md:w-',
    'lg:w-',
    'col-span-',
    'sm:col-span-',
    'md:col-span-',
    'lg:col-span-',
    'xl:col-span-',
  ];
  for (const tok of tokens) {
    if (tok === 'hidden' || wrapPrefixes.some((p) => tok.startsWith(p))) {
      wrapTokens.push(tok);
    }
  }
  return wrapTokens.join(' ');
}

function positionPopover(popoverEl, anchorEl) {
  if (!popoverEl || !anchorEl || !anchorEl.isConnected) return;
  const rect = anchorEl.getBoundingClientRect();
  const vw = window.visualViewport?.width || window.innerWidth;
  const vh = window.visualViewport?.height || window.innerHeight;
  const width = Math.min(320, vw - 16);
  const left = Math.max(8, Math.min(rect.left, vw - width - 8));
  popoverEl.style.width = `${Math.round(width)}px`;
  popoverEl.style.left = `${Math.round(left)}px`;

  const spaceBelow = vh - rect.bottom - 10;
  const spaceAbove = rect.top - 10;
  if (spaceBelow < 240 && spaceAbove > spaceBelow) {
    popoverEl.style.top = 'auto';
    popoverEl.style.bottom = `${Math.round(vh - rect.top + 6)}px`;
  } else {
    popoverEl.style.bottom = 'auto';
    popoverEl.style.top = `${Math.round(rect.bottom + 6)}px`;
  }
}

function closeSharedPopover(restoreFocus = false) {
  if (!sharedPopoverEl) return;
  const owner = activePopoverOwner;
  sharedPopoverEl.classList.add('hidden');
  sharedPopoverEl.innerHTML = '';
  activePopoverOwner = null;
  activePopoverKind = null;
  activePopoverAnchor = null;
  if (restoreFocus && owner) {
    owner.focusEditor();
  }
}

function ensureSharedPopover() {
  if (sharedPopoverEl) return sharedPopoverEl;
  sharedPopoverEl = document.createElement('div');
  sharedPopoverEl.id = 'appRteFloatingPopover';
  sharedPopoverEl.setAttribute('role', 'dialog');
  sharedPopoverEl.className = 'hidden fixed z-[75] app-rte-popover app-surface-elevated border border-[var(--border-control)] rounded-2xl overflow-hidden';
  document.body.appendChild(sharedPopoverEl);

  document.addEventListener('mousedown', (e) => {
    if (!sharedPopoverEl || sharedPopoverEl.classList.contains('hidden')) return;
    if (sharedPopoverEl.contains(e.target)) return;
    if (activePopoverAnchor && activePopoverAnchor.contains(e.target)) return;
    closeSharedPopover(false);
  });

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape' && sharedPopoverEl && !sharedPopoverEl.classList.contains('hidden')) {
        e.preventDefault();
        e.stopPropagation();
        closeSharedPopover(true);
      }
    },
    true
  );

  window.addEventListener('resize', () => {
    if (activePopoverAnchor && sharedPopoverEl && !sharedPopoverEl.classList.contains('hidden')) {
      positionPopover(sharedPopoverEl, activePopoverAnchor);
    }
  });

  window.addEventListener(
    'scroll',
    (e) => {
      if (!activePopoverAnchor || !sharedPopoverEl || sharedPopoverEl.classList.contains('hidden')) return;
      if (e.target && sharedPopoverEl.contains(e.target)) return;
      positionPopover(sharedPopoverEl, activePopoverAnchor);
    },
    true
  );

  return sharedPopoverEl;
}

function openEmojiPopover(ctrl, anchorBtn) {
  const pop = ensureSharedPopover();
  if (activePopoverOwner === ctrl && activePopoverKind === 'emoji' && !pop.classList.contains('hidden')) {
    closeSharedPopover(false);
    return;
  }
  activePopoverOwner = ctrl;
  activePopoverKind = 'emoji';
  activePopoverAnchor = anchorBtn;
  pop.setAttribute('aria-label', 'Pemilih Emoji');

  let activeCatId = 'recent';
  const renderBody = (query = '') => {
    const cleanQ = String(query || '').trim();
    const gridEl = pop.querySelector('[data-rte-emoji-grid]');
    const tabsWrap = pop.querySelector('[data-rte-emoji-tabs]');
    if (!gridEl) return;

    if (tabsWrap) {
      tabsWrap.querySelectorAll('button[data-emoji-cat]').forEach((b) => {
        const isOn = !cleanQ && b.dataset.emojiCat === activeCatId;
        b.classList.toggle('is-active', isOn);
      });
    }

    let items = [];
    if (cleanQ) {
      items = searchEmojiCatalog(cleanQ) || [];
    } else if (activeCatId === 'recent') {
      items = loadRecentEmojis().map((c) => ({ char: c, kw: c }));
    } else {
      const cat = EMOJI_CATEGORIES.find((c) => c.id === activeCatId) || EMOJI_CATEGORIES[0];
      items = cat.items;
    }

    if (items.length === 0) {
      gridEl.innerHTML = '<p class="col-span-8 text-xs app-text-muted py-4 text-center">Emoji tidak ditemukan.</p>';
      return;
    }

    gridEl.innerHTML = items
      .map(
        (it) =>
          `<button type="button" data-pick-emoji="${escapeHtml(it.char)}" title="${escapeHtml(it.kw)}" class="app-rte-emoji-cell">${escapeHtml(it.char)}</button>`
      )
      .join('');
  };

  pop.innerHTML = `
    <div class="p-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] space-y-2">
      <div class="flex items-center gap-1.5">
        <input type="search" data-rte-emoji-search placeholder="Cari emoji (mis. salam, dokter, jadwal)..." class="app-input app-input-pill text-xs flex-1 min-w-0" />
      </div>
      <div data-rte-emoji-tabs class="flex flex-wrap gap-1">
        <button type="button" data-emoji-cat="recent" title="Sering dipakai" class="app-rte-cat-pill is-active">🕒 Terakhir</button>
        ${EMOJI_CATEGORIES.map(
          (c) => `<button type="button" data-emoji-cat="${escapeHtml(c.id)}" title="${escapeHtml(c.label)}" class="app-rte-cat-pill">${escapeHtml(c.icon)}</button>`
        ).join('')}
      </div>
    </div>
    <div data-rte-emoji-grid class="p-2 grid grid-cols-8 gap-1 max-h-52 overflow-y-auto app-scroll-thin"></div>
  `;

  pop.classList.remove('hidden');
  positionPopover(pop, anchorBtn);
  renderBody('');

  const searchInp = pop.querySelector('[data-rte-emoji-search]');
  searchInp?.addEventListener('input', () => renderBody(searchInp.value));
  pop.querySelector('[data-rte-emoji-tabs]')?.addEventListener('click', (e) => {
    const catBtn = e.target.closest('button[data-emoji-cat]');
    if (!catBtn) return;
    activeCatId = catBtn.dataset.emojiCat;
    if (searchInp) searchInp.value = '';
    renderBody('');
  });
  pop.querySelector('[data-rte-emoji-grid]')?.addEventListener('click', (e) => {
    const emojiBtn = e.target.closest('button[data-pick-emoji]');
    if (!emojiBtn) return;
    const ch = emojiBtn.dataset.pickEmoji;
    recordRecentEmoji(ch);
    ctrl.insertTextAtCursor(ch);
    closeSharedPopover(false);
  });

  searchInp?.focus({ preventScroll: true });
}

function openVariablesPopover(ctrl, anchorBtn) {
  const pop = ensureSharedPopover();
  if (activePopoverOwner === ctrl && activePopoverKind === 'vars' && !pop.classList.contains('hidden')) {
    closeSharedPopover(false);
    return;
  }
  activePopoverOwner = ctrl;
  activePopoverKind = 'vars';
  activePopoverAnchor = anchorBtn;
  pop.setAttribute('aria-label', 'Sisipkan Variabel & Kata Kunci');

  const customItems = customTokenProvider ? customTokenProvider(ctrl.textarea) || [] : [];

  const renderList = (q = '') => {
    const host = pop.querySelector('[data-rte-var-list]');
    if (!host) return;
    const query = String(q || '').trim().toLowerCase();
    const all = [
      ...BUILTIN_VARIABLES.map((v) => ({ ...v, group: 'Variabel Sistem' })),
      ...customItems.map((t) => ({
        label: t.label,
        token: t.token_text,
        desc: t.description || (t.default_value ? `Default: ${t.default_value}` : 'Token tersimpan'),
        group: 'Kata Kunci Tersimpan',
      })),
    ].filter((item) => {
      if (!query) return true;
      return `${item.label} ${item.token} ${item.desc}`.toLowerCase().includes(query);
    });

    if (all.length === 0) {
      host.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Variabel/token tidak ditemukan.</p>';
      return;
    }

    host.innerHTML = all
      .map(
        (item) => `
      <button type="button" data-pick-var="${escapeHtml(item.token)}" class="w-full min-h-[44px] text-left rounded-xl px-2.5 py-2 hover:bg-[var(--bg-hover)] transition-colors flex flex-col gap-0.5">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold app-text-primary truncate">${escapeHtml(item.label)}</span>
          <span class="font-mono text-[11px] text-[var(--brand-surface-text)] bg-[var(--brand-surface)] px-1.5 py-0.5 rounded shrink-0 max-w-[140px] truncate">${escapeHtml(item.token)}</span>
        </div>
        <span class="text-[11px] app-text-muted truncate">${escapeHtml(item.desc)}</span>
      </button>
    `
      )
      .join('');
  };

  pop.innerHTML = `
    <div class="p-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
      <input type="search" data-rte-var-search placeholder="Cari variabel atau token..." class="app-input app-input-pill text-xs w-full" />
    </div>
    <div data-rte-var-list class="p-1.5 max-h-60 overflow-y-auto app-scroll-thin space-y-1"></div>
  `;

  pop.classList.remove('hidden');
  positionPopover(pop, anchorBtn);
  renderList('');

  const searchInp = pop.querySelector('[data-rte-var-search]');
  searchInp?.addEventListener('input', () => renderList(searchInp.value));
  pop.querySelector('[data-rte-var-list]')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-pick-var]');
    if (!btn) return;
    ctrl.insertTextAtCursor(btn.dataset.pickVar || '');
    closeSharedPopover(false);
  });

  searchInp?.focus({ preventScroll: true });
}

function ensureFullscreenBackdrop() {
  if (fullscreenBackdropEl) return fullscreenBackdropEl;
  fullscreenBackdropEl = document.createElement('div');
  fullscreenBackdropEl.id = 'appRteFullscreenBackdrop';
  fullscreenBackdropEl.setAttribute('role', 'dialog');
  fullscreenBackdropEl.setAttribute('aria-modal', 'true');
  fullscreenBackdropEl.setAttribute('aria-label', 'Editor Teks Layar Penuh');
  fullscreenBackdropEl.className = 'hidden fixed inset-0 z-[65] bg-slate-950/70 backdrop-blur-sm p-3 sm:p-6 overflow-y-auto flex items-start justify-center app-modal-backdrop';
  fullscreenBackdropEl.innerHTML = '<div data-rte-fs-host class="app-modal-panel w-full max-w-4xl my-auto"></div>';
  document.body.appendChild(fullscreenBackdropEl);

  fullscreenBackdropEl.addEventListener('click', (e) => {
    if (e.target === fullscreenBackdropEl && activeFullscreenController) {
      activeFullscreenController.setFullscreen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeFullscreenController && !fullscreenBackdropEl.classList.contains('hidden')) {
      if (sharedPopoverEl && !sharedPopoverEl.classList.contains('hidden')) return;
      e.preventDefault();
      e.stopPropagation();
      activeFullscreenController.setFullscreen(false);
    }
  });

  return fullscreenBackdropEl;
}

const INLINE_FORMAT_TAGS = {
  bold: 'STRONG',
  italic: 'EM',
  strike: 'DEL',
  code: 'CODE',
};

function findAncestorTag(node, rootEl, tagNames) {
  let cur = node?.nodeType === 3 ? node.parentNode : node;
  while (cur && cur !== rootEl) {
    if (cur.nodeType === 1 && tagNames.includes(String(cur.nodeName || '').toUpperCase())) {
      return cur;
    }
    cur = cur.parentNode;
  }
  return null;
}

function getSelectedBlocks(visualEl, range) {
  const blockSet = new Set();
  const blockSelector = 'p, div, blockquote, pre, li, h1, h2, h3, h4, h5, h6';

  const addBlockForNode = (n) => {
    let cur = n?.nodeType === 3 ? n.parentNode : n;
    while (cur && cur !== visualEl) {
      if (cur.parentNode === visualEl || cur.matches?.(blockSelector)) {
        if (cur.tagName === 'LI' && cur.parentNode?.matches?.('ul, ol')) {
          blockSet.add(cur);
          return;
        }
        if (cur.parentNode === visualEl) {
          blockSet.add(cur);
          return;
        }
      }
      cur = cur.parentNode;
    }
  };

  if (range) {
    addBlockForNode(range.startContainer);
    addBlockForNode(range.endContainer);
    Array.from(visualEl.children).forEach((child) => {
      try {
        if (range.intersectsNode(child)) {
          if (child.tagName === 'UL' || child.tagName === 'OL') {
            Array.from(child.children).forEach((li) => {
              if (range.intersectsNode(li)) blockSet.add(li);
            });
          } else {
            blockSet.add(child);
          }
        }
      } catch {
        // Ignore detached range edges.
      }
    });
  }

  return Array.from(blockSet);
}

function placeCaretInsideNodeEnd(node) {
  const sel = window.getSelection();
  if (!sel || !node) return;
  const r = document.createRange();
  r.selectNodeContents(node);
  r.collapse(false);
  sel.removeAllRanges();
  sel.addRange(r);
}

function selectNodeContentsRange(node) {
  const sel = window.getSelection();
  if (!sel || !node) return;
  const r = document.createRange();
  r.selectNodeContents(node);
  sel.removeAllRanges();
  sel.addRange(r);
}

function unwrapElementPreservingChildren(el) {
  const parent = el.parentNode;
  if (!parent) return;
  const frag = document.createDocumentFragment();
  while (el.firstChild) {
    frag.appendChild(el.firstChild);
  }
  parent.replaceChild(frag, el);
}

function findDomPositionForMarkdownOffset(visualEl, targetOffset) {
  const totalMd = editorHtmlToWhatsApp(visualEl);
  const clamped = Math.max(0, Math.min(Number(targetOffset) || 0, totalMd.length));

  // Binary search across all text nodes/offsets inside visualEl by serializing prefix range.
  const textNodes = [];
  const walker = document.createTreeWalker(visualEl, NodeFilter.SHOW_TEXT, null);
  let tn;
  while ((tn = walker.nextNode())) {
    textNodes.push(tn);
  }

  if (textNodes.length === 0) {
    return { container: visualEl, offset: visualEl.childNodes.length };
  }

  const measureAt = (node, offset) => {
    const r = document.createRange();
    r.setStart(visualEl, 0);
    r.setEnd(node, offset);
    const frag = r.cloneContents();
    return editorHtmlToWhatsApp(frag).length;
  };

  let best = { container: textNodes[textNodes.length - 1], offset: textNodes[textNodes.length - 1].length };
  let bestDiff = Infinity;

  for (const node of textNodes) {
    const nodeStartLen = measureAt(node, 0);
    const nodeEndLen = measureAt(node, node.length);
    if (clamped >= nodeStartLen && clamped <= nodeEndLen) {
      let lo = 0;
      let hi = node.length;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const mLen = measureAt(node, mid);
        const diff = Math.abs(mLen - clamped);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = { container: node, offset: mid };
        }
        if (mLen === clamped) return { container: node, offset: mid };
        if (mLen < clamped) lo = mid + 1;
        else hi = mid - 1;
      }
      return best;
    }
    const dEnd = Math.abs(nodeEndLen - clamped);
    if (dEnd < bestDiff) {
      bestDiff = dEnd;
      best = { container: node, offset: node.length };
    }
  }
  return best;
}

class RichTextEditorController {
  constructor(textareaEl) {
    this.textarea = textareaEl;
    this.variant = textareaEl.dataset.richEditor === 'compact' ? 'compact' : 'full';
    this.collapsibleToolbar = textareaEl.dataset.richCollapsible === 'true';
    this.enterSubmit = textareaEl.dataset.richEnterSubmit === 'true';
    this.variantAware = textareaEl.dataset.richVariants === 'true';
    this.allowSpintax = textareaEl.dataset.richSpintax !== 'false';
    this.toolbarId = textareaEl.dataset.richToolbarId || '';
    this.mode = 'visual';
    this.isFullscreen = false;
    this.toolbarExpanded = !this.collapsibleToolbar;
    if (this.collapsibleToolbar && textareaEl.id === 'inboxReplyInput') {
      try {
        this.toolbarExpanded = localStorage.getItem(INBOX_TOOLBAR_PREF_KEY) === '1';
      } catch {}
    }

    this.undoStack = [];
    this.redoStack = [];
    this.lastTypingTime = 0;
    this.isSyncingInternal = false;
    this.savedVisualRange = null;
    this.findVisible = false;
    this.findMatches = [];
    this.findActiveIdx = -1;
    this.findCaseSensitive = false;
    this.fullscreenPlaceholder = null;

    this.buildDom();
    this.patchTextareaDescriptor();
    this.bindEvents();
    this.syncFromTextarea({ resetHistory: true });
    this.syncStateAttributes();
  }

  buildDom() {
    const ta = this.textarea;
    ta.dataset.richEditorEnhanced = '1';

    const layoutCls = getLayoutClassesFromTextarea(ta);
    this.shell = document.createElement('div');
    this.shell.className = `app-rte-shell ${this.variant === 'compact' ? 'is-compact' : 'is-full'} ${layoutCls}`.trim();
    if (ta.id) this.shell.dataset.rteFor = ta.id;

    // Adopt pre-existing format toolbar if present & sibling/nearby.
    const existingToolbar = this.toolbarId ? document.getElementById(this.toolbarId) : null;
    if (existingToolbar) {
      existingToolbar.dataset.rteManaged = '1';
      existingToolbar.innerHTML = '';
      this.toolbar = existingToolbar;
    } else {
      this.toolbar = document.createElement('div');
      this.toolbar.className = 'app-format-toolbar';
      this.toolbar.setAttribute('role', 'toolbar');
      this.toolbar.setAttribute('aria-label', 'Alat format teks WhatsApp');
    }

    this.renderToolbarContents();

    // Compact quick-action bar (visible when collapsibleToolbar === true)
    this.compactBar = document.createElement('div');
    this.compactBar.className = `app-rte-compact-bar ${this.collapsibleToolbar ? '' : 'hidden'}`;
    this.compactBar.innerHTML = `
      <div class="flex items-center gap-1 flex-wrap">
        <button type="button" data-rte-toggle-toolbar title="Buka/Tutup Toolbar Format Lengkap" aria-expanded="${this.toolbarExpanded ? 'true' : 'false'}" class="app-rte-btn app-rte-btn-pill ${this.toolbarExpanded ? 'is-active' : ''}">
          ${SVG_ICONS.sliders}
          <span>Format</span>
        </button>
        <span data-rte-compact-extras class="inline-flex items-center gap-1 ${this.toolbarExpanded ? 'hidden' : ''}">
          <button type="button" data-rte-act="emoji" title="Sisipkan Emoji" aria-label="Sisipkan Emoji" class="app-rte-btn">
            ${SVG_ICONS.emoji}
          </button>
          <button type="button" data-rte-act="vars" title="Sisip Variabel {{...}}" aria-label="Sisip Variabel" class="app-rte-btn">
            ${SVG_ICONS.vars}
          </button>
          <button type="button" data-rte-act="find" title="Cari &amp; Ganti (Ctrl+F)" aria-label="Cari dan Ganti" class="app-rte-btn">
            ${SVG_ICONS.find}
          </button>
          <button type="button" data-rte-act="fullscreen" title="Mode Layar Penuh (F11)" aria-label="Mode Layar Penuh" class="app-rte-btn">
            ${SVG_ICONS.expand}
          </button>
        </span>
      </div>
      <div class="flex items-center gap-1.5">
        <span data-rte-compact-stats class="font-mono text-[11px] app-text-muted tabular-nums">0 kar</span>
        <button type="button" data-rte-mode-cycle title="Ganti Mode Visual / Teks WA" class="app-rte-btn app-rte-btn-pill font-mono text-[11px] ${this.toolbarExpanded ? 'hidden' : ''}">Visual</button>
      </div>
    `;

    // Find & Replace Bar
    this.findBar = document.createElement('div');
    this.findBar.className = 'app-rte-findbar hidden';
    this.findBar.innerHTML = `
      <div class="flex flex-wrap items-center gap-1.5 flex-1 min-w-0">
        <input type="text" data-rte-find-input placeholder="Cari teks..." aria-label="Cari teks dalam editor" class="app-input text-xs flex-1 min-w-[120px] py-1 min-h-[36px]" />
        <input type="text" data-rte-replace-input placeholder="Ganti dengan..." aria-label="Teks pengganti" class="app-input text-xs flex-1 min-w-[120px] py-1 min-h-[36px]" />
      </div>
      <div class="flex flex-wrap items-center gap-1 shrink-0">
        <span data-rte-find-count class="font-mono text-[11px] app-text-muted px-1 tabular-nums">0/0</span>
        <button type="button" data-rte-find-case aria-pressed="false" title="Peka huruf besar/kecil (Case Sensitive)" class="app-rte-btn font-mono text-[11px]">Aa</button>
        <button type="button" data-rte-find-prev title="Temuan sebelumnya" aria-label="Temuan sebelumnya" class="app-rte-btn">&uarr;</button>
        <button type="button" data-rte-find-next title="Temuan berikutnya" aria-label="Temuan berikutnya" class="app-rte-btn">&darr;</button>
        <button type="button" data-rte-replace-one class="app-btn app-btn-xs app-btn-secondary min-h-[36px]">Ganti</button>
        <button type="button" data-rte-replace-all class="app-btn app-btn-xs app-btn-secondary min-h-[36px]">Semua</button>
        <button type="button" data-rte-find-close aria-label="Tutup cari dan ganti" class="app-rte-btn">&times;</button>
      </div>
    `;

    // Editing surfaces
    this.surfaceWrap = document.createElement('div');
    this.surfaceWrap.className = 'app-rte-surface-wrap';

    const rows = Math.max(2, Number(ta.getAttribute('rows')) || (this.variant === 'compact' ? 2 : 4));
    const minHRem = Math.max(this.variant === 'compact' ? 4.2 : 6.5, rows * 1.55);

    this.visualEl = document.createElement('div');
    this.visualEl.className = 'app-rte-visual app-scroll-thin';
    this.visualEl.setAttribute('contenteditable', 'true');
    this.visualEl.setAttribute('role', 'textbox');
    this.visualEl.setAttribute('aria-multiline', 'true');
    this.visualEl.setAttribute('spellcheck', 'true');
    this.visualEl.style.minHeight = `${minHRem}rem`;
    const assocLabel = ta.id ? document.querySelector(`label[for="${window.CSS?.escape ? CSS.escape(ta.id) : ta.id}"]`) : null;
    if (ta.getAttribute('aria-label')) {
      this.visualEl.setAttribute('aria-label', ta.getAttribute('aria-label'));
    } else if (assocLabel) {
      this.visualEl.setAttribute('aria-label', assocLabel.textContent.trim());
    }

    this.rawEl = document.createElement('textarea');
    this.rawEl.className = 'app-rte-raw app-scroll-thin hidden font-mono';
    this.rawEl.rows = rows;
    this.rawEl.style.minHeight = `${minHRem}rem`;
    this.rawEl.setAttribute('aria-label', `${this.visualEl.getAttribute('aria-label') || 'Editor'} (Mode Teks WhatsApp)`);

    this.surfaceWrap.appendChild(this.visualEl);
    this.surfaceWrap.appendChild(this.rawEl);

    // Status Footer (shown on full mode and fullscreen)
    this.footer = document.createElement('div');
    this.footer.className = `app-rte-footer ${this.collapsibleToolbar ? 'hidden' : ''}`;
    this.footer.innerHTML = `
      <div class="flex flex-wrap items-center gap-2 min-w-0">
        <span data-rte-mode-badge class="font-mono text-[11px] font-semibold text-[var(--brand-surface-text)]">Mode Visual</span>
        <span class="text-[11px] app-text-muted hidden sm:inline">Shortcut: Ctrl+B, Ctrl+I, Ctrl+F, Ctrl+Z/Y</span>
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <span data-rte-stats class="font-mono text-[11px] app-text-muted tabular-nums">0 karakter | 0 kata | 0 baris</span>
      </div>
    `;

    // Assemble DOM around original textarea
    const parent = ta.parentNode;
    parent.insertBefore(this.shell, ta);

    if (this.collapsibleToolbar) {
      this.toolbar.classList.toggle('hidden', !this.toolbarExpanded);
    }

    this.shell.appendChild(this.toolbar);
    this.shell.appendChild(this.findBar);
    this.shell.appendChild(this.surfaceWrap);
    this.shell.appendChild(this.compactBar);
    this.shell.appendChild(this.footer);
    this.shell.appendChild(ta);

    // Hide original textarea cleanly while keeping it inside the form DOM
    ta.tabIndex = -1;
    ta.setAttribute('aria-hidden', 'true');
    ta.classList.add('app-rte-hidden-source');
    ta.__richEditor = this;
  }

  renderToolbarContents() {
    const spintaxBtn = this.allowSpintax
      ? '<button type="button" data-rte-act="spintax" title="Sisip Spintax ({A|B})" class="app-rte-btn font-mono text-[11px] px-1.5">{a|b}</button>'
      : '';

    this.toolbar.innerHTML = `
      <div class="flex flex-wrap items-center gap-0.5">
        <button type="button" data-rte-act="undo" title="Urungkan (Ctrl+Z)" aria-label="Urungkan" class="app-rte-btn">${SVG_ICONS.undo}</button>
        <button type="button" data-rte-act="redo" title="Ulangi (Ctrl+Y)" aria-label="Ulangi" class="app-rte-btn">${SVG_ICONS.redo}</button>
      </div>
      <span class="app-rte-sep" aria-hidden="true"></span>
      <div class="flex flex-wrap items-center gap-0.5">
        <button type="button" data-rte-fmt="bold" title="Tebal *teks* (Ctrl+B)" aria-label="Tebal" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.bold}</button>
        <button type="button" data-rte-fmt="italic" title="Miring _teks_ (Ctrl+I)" aria-label="Miring" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.italic}</button>
        <button type="button" data-rte-fmt="strike" title="Coret ~teks~ (Ctrl+Shift+X)" aria-label="Coret" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.strike}</button>
        <button type="button" data-rte-fmt="code" title="Kode Inline \`teks\` (Ctrl+E)" aria-label="Kode Inline" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.code}</button>
        <button type="button" data-rte-fmt="codeblock" title="Blok Kode \`\`\`...\`\`\`" aria-label="Blok Kode" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.codeblock}</button>
      </div>
      <span class="app-rte-sep" aria-hidden="true"></span>
      <div class="flex flex-wrap items-center gap-0.5">
        <button type="button" data-rte-fmt="quote" title="Kutipan (> teks)" aria-label="Kutipan" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.quote}</button>
        <button type="button" data-rte-fmt="ul" title="Daftar Bullet (- item)" aria-label="Daftar Bullet" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.ul}</button>
        <button type="button" data-rte-fmt="ol" title="Daftar Bernomor (1. item)" aria-label="Daftar Bernomor" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.ol}</button>
        <button type="button" data-rte-act="clear" title="Hapus Format Teks" aria-label="Hapus Format" class="app-rte-btn">${SVG_ICONS.clear}</button>
      </div>
      <span class="app-rte-sep" aria-hidden="true"></span>
      <div class="flex flex-wrap items-center gap-0.5">
        <button type="button" data-rte-act="emoji" title="Sisipkan Emoji" aria-label="Sisipkan Emoji" class="app-rte-btn">${SVG_ICONS.emoji}</button>
        <button type="button" data-rte-act="vars" title="Sisip Variabel {{...}}" aria-label="Sisip Variabel" class="app-rte-btn">${SVG_ICONS.vars}</button>
        ${spintaxBtn}
        <button type="button" data-rte-act="find" title="Cari &amp; Ganti (Ctrl+F)" aria-label="Cari dan Ganti" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.find}</button>
        <button type="button" data-rte-act="fullscreen" title="Mode Layar Penuh (F11)" aria-label="Mode Layar Penuh" aria-pressed="false" class="app-rte-btn">${SVG_ICONS.expand}</button>
      </div>
      <div class="ml-auto flex items-center gap-1">
        <div class="app-rte-mode-switch" role="group" aria-label="Mode tampilan editor">
          <button type="button" data-rte-mode="visual" aria-pressed="true" class="app-rte-mode-btn is-active">Visual</button>
          <button type="button" data-rte-mode="raw" aria-pressed="false" class="app-rte-mode-btn">Teks WA</button>
        </div>
      </div>
    `;
  }

  patchTextareaDescriptor() {
    const ctrl = this;
    const ta = this.textarea;

    Object.defineProperty(ta, 'value', {
      configurable: true,
      get() {
        return TEXTAREA_VALUE_DESC.get.call(this);
      },
      set(nextVal) {
        const normalized = String(nextVal ?? '');
        TEXTAREA_VALUE_DESC.set.call(this, normalized);
        if (!ctrl.isSyncingInternal) {
          ctrl.syncFromTextarea({ resetHistory: true });
        }
      },
    });

    if (TEXTAREA_DISABLED_DESC) {
      Object.defineProperty(ta, 'disabled', {
        configurable: true,
        get() {
          return TEXTAREA_DISABLED_DESC.get.call(this);
        },
        set(flag) {
          TEXTAREA_DISABLED_DESC.set.call(this, Boolean(flag));
          ctrl.syncStateAttributes();
        },
      });
    }

    ta.focus = function delegateFocus(opts) {
      if (TEXTAREA_DISABLED_DESC?.get.call(ta)) return;
      ctrl.focusEditor(opts);
    };
  }

  bindEvents() {
    const ta = this.textarea;

    // Toolbar clicks
    this.toolbar.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) {
        this.saveCurrentSelection();
      }
    });
    this.toolbar.addEventListener('click', (e) => {
      const modeBtn = e.target.closest('button[data-rte-mode]');
      if (modeBtn) {
        if (!this.isDisabled()) this.setMode(modeBtn.dataset.rteMode);
        return;
      }
      const fmtBtn = e.target.closest('button[data-rte-fmt]');
      if (fmtBtn) {
        if (!this.isDisabled()) this.applyFormat(fmtBtn.dataset.rteFmt);
        return;
      }
      const actBtn = e.target.closest('button[data-rte-act]');
      if (actBtn) {
        if (this.isDisabled() && actBtn.dataset.rteAct !== 'fullscreen') return;
        this.handleAction(actBtn.dataset.rteAct, actBtn);
      }
    });

    // Compact bar clicks
    this.compactBar.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) {
        this.saveCurrentSelection();
      }
    });
    this.compactBar.addEventListener('click', (e) => {
      const togBtn = e.target.closest('button[data-rte-toggle-toolbar]');
      if (togBtn) {
        this.toolbarExpanded = !this.toolbarExpanded;
        this.toolbar.classList.toggle('hidden', !this.toolbarExpanded);
        togBtn.setAttribute('aria-expanded', this.toolbarExpanded ? 'true' : 'false');
        togBtn.classList.toggle('is-active', this.toolbarExpanded);
        this.compactBar.querySelector('[data-rte-compact-extras]')?.classList.toggle('hidden', this.toolbarExpanded);
        this.compactBar.querySelector('[data-rte-mode-cycle]')?.classList.toggle('hidden', this.toolbarExpanded);
        if (this.textarea.id === 'inboxReplyInput') {
          try {
            localStorage.setItem(INBOX_TOOLBAR_PREF_KEY, this.toolbarExpanded ? '1' : '0');
          } catch {}
        }
        return;
      }
      const cycBtn = e.target.closest('button[data-rte-mode-cycle]');
      if (cycBtn) {
        if (!this.isDisabled()) this.setMode(this.mode === 'visual' ? 'raw' : 'visual');
        return;
      }
      const actBtn = e.target.closest('button[data-rte-act]');
      if (actBtn) {
        if (this.isDisabled() && actBtn.dataset.rteAct !== 'fullscreen') return;
        this.handleAction(actBtn.dataset.rteAct, actBtn);
      }
    });

    // Visual editor events
    this.visualEl.addEventListener('input', () => {
      this.handleSurfaceInput('visual');
    });
    this.visualEl.addEventListener('mouseup', () => {
      this.saveCurrentSelection();
      this.syncToolbarActiveState();
    });
    this.visualEl.addEventListener('keyup', () => {
      this.saveCurrentSelection();
      this.syncToolbarActiveState();
    });
    this.visualEl.addEventListener('focus', () => {
      this.shell.classList.add('is-focused');
      this.syncToolbarActiveState();
    });
    this.visualEl.addEventListener('blur', () => {
      this.shell.classList.remove('is-focused');
      this.saveCurrentSelection();
    });

    this.visualEl.addEventListener('keydown', (e) => this.handleEditorKeydown(e, 'visual'));
    this.visualEl.addEventListener('paste', (e) => this.handlePaste(e, 'visual'));

    // Raw mode textarea events
    this.rawEl.addEventListener('input', () => {
      this.handleSurfaceInput('raw');
    });
    this.rawEl.addEventListener('focus', () => this.shell.classList.add('is-focused'));
    this.rawEl.addEventListener('blur', () => this.shell.classList.remove('is-focused'));
    this.rawEl.addEventListener('keydown', (e) => this.handleEditorKeydown(e, 'raw'));
    this.rawEl.addEventListener('paste', (e) => this.handlePaste(e, 'raw'));

    // Find & Replace events
    const findInp = this.findBar.querySelector('[data-rte-find-input]');
    const replaceInp = this.findBar.querySelector('[data-rte-replace-input]');
    findInp?.addEventListener('input', () => this.refreshFindMatches({ jumpToNearest: true }));
    findInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.stepFindMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.toggleFindBar(false);
      }
    });
    replaceInp?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.replaceCurrentMatch();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.toggleFindBar(false);
      }
    });
    this.findBar.addEventListener('click', (e) => {
      if (e.target.closest('[data-rte-find-close]')) {
        this.toggleFindBar(false);
        return;
      }
      const caseBtn = e.target.closest('[data-rte-find-case]');
      if (caseBtn) {
        this.findCaseSensitive = !this.findCaseSensitive;
        caseBtn.setAttribute('aria-pressed', this.findCaseSensitive ? 'true' : 'false');
        caseBtn.classList.toggle('is-active', this.findCaseSensitive);
        this.refreshFindMatches({ jumpToNearest: true });
        return;
      }
      if (e.target.closest('[data-rte-find-prev]')) {
        this.stepFindMatch(-1);
        return;
      }
      if (e.target.closest('[data-rte-find-next]')) {
        this.stepFindMatch(1);
        return;
      }
      if (e.target.closest('[data-rte-replace-one]')) {
        this.replaceCurrentMatch();
        return;
      }
      if (e.target.closest('[data-rte-replace-all]')) {
        this.replaceAllMatches();
      }
    });

    // Keep synced on attribute mutations on underlying textarea (disabled, placeholder, hidden, etc.)
    this.attrObserver = new MutationObserver(() => this.syncStateAttributes());
    this.attrObserver.observe(ta, {
      attributes: true,
      attributeFilter: ['disabled', 'placeholder', 'hidden', 'class', 'style', 'required'],
    });

    // Sync on native form.reset()
    if (ta.form && ta.form.dataset.rteResetHook !== '1') {
      ta.form.dataset.rteResetHook = '1';
      ta.form.addEventListener('reset', () => {
        queueMicrotask(() => {
          ta.form.querySelectorAll('textarea[data-rich-editor-enhanced="1"]').forEach((el) => {
            el.__richEditor?.syncFromTextarea({ resetHistory: true });
          });
        });
      });
    }

    // Track selection changes inside document to keep active formatting buttons accurate
    this.onDocSelectionChange = () => {
      if (this.mode === 'visual' && document.activeElement === this.visualEl) {
        this.saveCurrentSelection();
        this.syncToolbarActiveState();
      }
    };
    document.addEventListener('selectionchange', this.onDocSelectionChange);
  }

  isDisabled() {
    return Boolean(TEXTAREA_DISABLED_DESC?.get.call(this.textarea));
  }

  syncStateAttributes() {
    const disabled = this.isDisabled();
    const placeholder = this.textarea.getAttribute('placeholder') || '';
    const isHidden =
      this.textarea.classList.contains('hidden') ||
      Boolean(this.textarea.hidden) ||
      this.textarea.style.display === 'none';

    this.shell.classList.toggle('is-disabled', disabled);
    this.shell.classList.toggle('hidden', isHidden);
    this.visualEl.setAttribute('contenteditable', disabled ? 'false' : 'true');
    this.visualEl.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    this.visualEl.dataset.placeholder = placeholder;
    this.rawEl.disabled = disabled;
    this.rawEl.placeholder = placeholder;

    this.toolbar.querySelectorAll('button').forEach((btn) => {
      if (btn.dataset.rteAct === 'fullscreen') return;
      btn.disabled = disabled;
    });
    this.compactBar.querySelectorAll('button').forEach((btn) => {
      if (btn.dataset.rteAct === 'fullscreen') return;
      btn.disabled = disabled;
    });
  }

  getValue() {
    return TEXTAREA_VALUE_DESC.get.call(this.textarea) || '';
  }

  writeUnderlyingValue(md, { emitInput = true } = {}) {
    const clean = String(md ?? '');
    const prev = this.getValue();
    this.isSyncingInternal = true;
    try {
      TEXTAREA_VALUE_DESC.set.call(this.textarea, clean);
    } finally {
      this.isSyncingInternal = false;
    }
    this.updateStats(clean);
    if (emitInput && clean !== prev) {
      this.textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  syncFromTextarea({ resetHistory = false } = {}) {
    const md = this.getValue();
    if (this.mode === 'raw') {
      if (this.rawEl.value !== md) this.rawEl.value = md;
    } else {
      const nextHtml = whatsappToEditorHtml(md, { variantAware: this.variantAware });
      if (this.visualEl.innerHTML !== nextHtml) {
        this.visualEl.innerHTML = nextHtml;
      }
    }
    this.updateStats(md);
    if (resetHistory) {
      this.undoStack = [{ md, caret: md.length }];
      this.redoStack = [];
      this.updateUndoRedoButtons();
    }
  }

  updateStats(md = this.getValue()) {
    const { chars, words, lines } = computeTextStats(md);
    const statsEl = this.footer.querySelector('[data-rte-stats]');
    if (statsEl) {
      statsEl.textContent = `${chars} karakter | ${words} kata | ${lines} baris`;
      statsEl.classList.toggle('text-[var(--amber-text)]', chars > 4096);
    }
    const compactStatsEl = this.compactBar.querySelector('[data-rte-compact-stats]');
    if (compactStatsEl) {
      compactStatsEl.textContent = `${chars} kar`;
      compactStatsEl.classList.toggle('text-[var(--amber-text)]', chars > 4096);
    }
  }

  pushUndoSnapshot(md, caret = md.length, { coalesceTyping = false } = {}) {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top && top.md === md) return;
    const now = Date.now();
    if (coalesceTyping && this.undoStack.length > 1 && now - this.lastTypingTime < 600) {
      this.undoStack[this.undoStack.length - 1] = { md, caret };
    } else {
      this.undoStack.push({ md, caret });
      if (this.undoStack.length > 100) this.undoStack.shift();
    }
    this.lastTypingTime = coalesceTyping ? now : 0;
    this.redoStack = [];
    this.updateUndoRedoButtons();
  }

  updateUndoRedoButtons() {
    const canUndo = this.undoStack.length > 1;
    const canRedo = this.redoStack.length > 0;
    const undoBtn = this.toolbar.querySelector('button[data-rte-act="undo"]');
    const redoBtn = this.toolbar.querySelector('button[data-rte-act="redo"]');
    if (undoBtn) undoBtn.disabled = this.isDisabled() || !canUndo;
    if (redoBtn) redoBtn.disabled = this.isDisabled() || !canRedo;
  }

  undo() {
    if (this.undoStack.length <= 1) return;
    const current = this.undoStack.pop();
    this.redoStack.push(current);
    const prev = this.undoStack[this.undoStack.length - 1];
    this.applyMarkdownState(prev.md, prev.caret, { recordUndo: false });
    this.updateUndoRedoButtons();
  }

  redo() {
    if (this.redoStack.length === 0) return;
    const next = this.redoStack.pop();
    this.undoStack.push(next);
    this.applyMarkdownState(next.md, next.caret, { recordUndo: false });
    this.updateUndoRedoButtons();
  }

  applyMarkdownState(md, caretOffset = md.length, { recordUndo = true, emitInput = true } = {}) {
    const clean = String(md ?? '');
    if (recordUndo) {
      this.pushUndoSnapshot(clean, caretOffset, { coalesceTyping: false });
    }
    this.writeUnderlyingValue(clean, { emitInput });
    if (this.mode === 'raw') {
      this.rawEl.value = clean;
      const pos = Math.max(0, Math.min(caretOffset, clean.length));
      this.rawEl.focus({ preventScroll: true });
      this.rawEl.setSelectionRange(pos, pos);
    } else {
      this.visualEl.innerHTML = whatsappToEditorHtml(clean, { variantAware: this.variantAware });
      this.visualEl.focus({ preventScroll: true });
      if (clean) {
        const pos = findDomPositionForMarkdownOffset(this.visualEl, caretOffset);
        const sel = window.getSelection();
        if (sel && pos?.container) {
          const r = document.createRange();
          r.setStart(pos.container, pos.offset);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          this.savedVisualRange = r.cloneRange();
        }
      }
      this.syncToolbarActiveState();
    }
    if (this.findVisible) this.refreshFindMatches({ jumpToNearest: false });
  }

  handleSurfaceInput(source) {
    if (source === 'raw') {
      const md = this.rawEl.value;
      const caret = this.rawEl.selectionStart ?? md.length;
      this.pushUndoSnapshot(md, caret, { coalesceTyping: true });
      this.writeUnderlyingValue(md, { emitInput: true });
    } else {
      // Normalize single trailing empty <br> so CSS placeholder reappears cleanly when cleared
      if (
        this.visualEl.innerHTML === '<br>' ||
        this.visualEl.innerHTML === '<p><br></p>' ||
        this.visualEl.innerHTML === '<div><br></div>'
      ) {
        this.visualEl.innerHTML = '';
      }
      const md = editorHtmlToWhatsApp(this.visualEl);
      const ctx = this.getCaretContext();
      this.pushUndoSnapshot(md, ctx.caret, { coalesceTyping: true });
      this.writeUnderlyingValue(md, { emitInput: true });
      this.saveCurrentSelection();
      this.syncToolbarActiveState();
    }
    if (this.findVisible) this.refreshFindMatches({ jumpToNearest: false });
  }

  setMode(nextMode) {
    const mode = nextMode === 'raw' ? 'raw' : 'visual';
    if (mode === this.mode) return;
    const curMd = this.mode === 'raw' ? this.rawEl.value : editorHtmlToWhatsApp(this.visualEl);
    this.mode = mode;

    this.toolbar.querySelectorAll('button[data-rte-mode]').forEach((b) => {
      const active = b.dataset.rteMode === mode;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });

    const badgeEl = this.footer.querySelector('[data-rte-mode-badge]');
    if (badgeEl) badgeEl.textContent = mode === 'visual' ? 'Mode Visual' : 'Mode Teks WA';
    const cycleBtn = this.compactBar.querySelector('[data-rte-mode-cycle]');
    if (cycleBtn) cycleBtn.textContent = mode === 'visual' ? 'Visual' : 'Teks WA';

    if (mode === 'raw') {
      this.visualEl.classList.add('hidden');
      this.rawEl.classList.remove('hidden');
      this.rawEl.value = curMd;
      this.writeUnderlyingValue(curMd, { emitInput: false });
      this.rawEl.focus({ preventScroll: true });
    } else {
      this.rawEl.classList.add('hidden');
      this.visualEl.classList.remove('hidden');
      this.visualEl.innerHTML = whatsappToEditorHtml(curMd, { variantAware: this.variantAware });
      this.writeUnderlyingValue(curMd, { emitInput: false });
      this.visualEl.focus({ preventScroll: true });
      if (this.visualEl.lastChild) placeCaretInsideNodeEnd(this.visualEl);
      this.syncToolbarActiveState();
    }
    if (this.findVisible) this.refreshFindMatches({ jumpToNearest: false });
  }

  focusEditor(opts) {
    if (this.mode === 'raw') {
      TEXTAREA_FOCUS.call(this.rawEl, opts);
    } else {
      this.visualEl.focus(opts);
    }
  }

  saveCurrentSelection() {
    if (this.mode !== 'visual') return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (this.visualEl.contains(range.commonAncestorContainer)) {
      this.savedVisualRange = range.cloneRange();
    }
  }

  restoreVisualSelection() {
    this.visualEl.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (!sel) return null;
    if (this.savedVisualRange && this.visualEl.contains(this.savedVisualRange.commonAncestorContainer)) {
      sel.removeAllRanges();
      sel.addRange(this.savedVisualRange);
      return sel.getRangeAt(0);
    }
    if (sel.rangeCount > 0 && this.visualEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      return sel.getRangeAt(0);
    }
    const r = document.createRange();
    r.selectNodeContents(this.visualEl);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
    this.savedVisualRange = r.cloneRange();
    return r;
  }

  getCaretContext() {
    if (this.mode === 'raw') {
      const val = this.rawEl.value;
      return {
        value: val,
        caret: this.rawEl.selectionStart ?? val.length,
        selectionEnd: this.rawEl.selectionEnd ?? val.length,
      };
    }
    const value = editorHtmlToWhatsApp(this.visualEl);
    const sel = window.getSelection();
    const activeRange =
      sel && sel.rangeCount > 0 && this.visualEl.contains(sel.getRangeAt(0).startContainer)
        ? sel.getRangeAt(0)
        : this.savedVisualRange && this.visualEl.contains(this.savedVisualRange.startContainer)
          ? this.savedVisualRange
          : null;

    if (!activeRange) {
      return { value, caret: value.length, selectionEnd: value.length };
    }

    const prefixRange = document.createRange();
    prefixRange.setStart(this.visualEl, 0);
    prefixRange.setEnd(activeRange.startContainer, activeRange.startOffset);
    const prefixMd = editorHtmlToWhatsApp(prefixRange.cloneContents());

    let selectionEnd = prefixMd.length;
    if (!activeRange.collapsed) {
      const endRange = document.createRange();
      endRange.setStart(this.visualEl, 0);
      endRange.setEnd(activeRange.endContainer, activeRange.endOffset);
      selectionEnd = editorHtmlToWhatsApp(endRange.cloneContents()).length;
    }

    return { value, caret: prefixMd.length, selectionEnd };
  }

  replaceRange(start, end, replacementText) {
    const cur = this.getValue();
    const s = Math.max(0, Math.min(Number(start) || 0, cur.length));
    const e = Math.max(s, Math.min(Number(end) ?? s, cur.length));
    const rep = String(replacementText ?? '');
    const next = `${cur.slice(0, s)}${rep}${cur.slice(e)}`;
    this.applyMarkdownState(next, s + rep.length, { recordUndo: true, emitInput: true });
  }

  insertTextAtCursor(snippet) {
    const text = String(snippet ?? '');
    if (!text) return;

    if (this.mode === 'raw') {
      const val = this.rawEl.value;
      const start = this.rawEl.selectionStart ?? val.length;
      const end = this.rawEl.selectionEnd ?? start;
      const next = `${val.slice(0, start)}${text}${val.slice(end)}`;
      this.applyMarkdownState(next, start + text.length, { recordUndo: true, emitInput: true });
      return;
    }

    // Visual mode: if snippet contains rich WhatsApp formatting/newlines, apply via markdown state
    if (/\n|[*_~`]/.test(text)) {
      const ctx = this.getCaretContext();
      this.replaceRange(ctx.caret, ctx.selectionEnd, text);
      return;
    }

    const range = this.restoreVisualSelection();
    if (!range) return;
    range.deleteContents();
    if (this.visualEl.childNodes.length === 0) {
      const p = document.createElement('p');
      const tn = document.createTextNode(text);
      p.appendChild(tn);
      this.visualEl.appendChild(p);
      placeCaretInsideNodeEnd(tn);
    } else {
      const tn = document.createTextNode(text);
      range.insertNode(tn);
      const r = document.createRange();
      r.setStartAfter(tn);
      r.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      this.savedVisualRange = r.cloneRange();
    }
    const md = editorHtmlToWhatsApp(this.visualEl);
    this.pushUndoSnapshot(md, this.getCaretContext().caret, { coalesceTyping: false });
    this.writeUnderlyingValue(md, { emitInput: true });
    this.syncToolbarActiveState();
  }

  applyFormat(fmt) {
    if (this.isDisabled()) return;

    if (this.mode === 'raw') {
      this.applyRawFormat(fmt);
      return;
    }

    if (fmt === 'clear') {
      this.clearVisualFormatting();
      return;
    }
    if (fmt === 'spintax') {
      const range = this.restoreVisualSelection();
      const selected = range ? range.toString().trim() : '';
      const insertText = selected ? `{${selected}|alternatif}` : '{Halo|Selamat {{sapaan_waktu}}}';
      this.insertTextAtCursor(insertText);
      return;
    }
    if (INLINE_FORMAT_TAGS[fmt]) {
      this.toggleVisualInlineTag(INLINE_FORMAT_TAGS[fmt]);
      return;
    }
    if (fmt === 'quote') {
      this.toggleVisualBlockWrapper('BLOCKQUOTE');
      return;
    }
    if (fmt === 'codeblock') {
      this.toggleVisualCodeBlock();
      return;
    }
    if (fmt === 'ul' || fmt === 'ol') {
      this.toggleVisualList(fmt === 'ul' ? 'UL' : 'OL');
    }
  }

  applyRawFormat(fmt) {
    const val = this.rawEl.value;
    const start = this.rawEl.selectionStart ?? val.length;
    const end = this.rawEl.selectionEnd ?? start;
    const selected = val.slice(start, end);

    let insertText = '';
    let caretStart = 0;
    let caretEnd = 0;

    if (fmt === 'bold' || fmt === 'italic' || fmt === 'strike' || fmt === 'code') {
      const ch = fmt === 'bold' ? '*' : fmt === 'italic' ? '_' : fmt === 'strike' ? '~' : '`';
      const inner = selected || 'teks';
      insertText = `${ch}${inner}${ch}`;
      caretStart = selected ? insertText.length : 1;
      caretEnd = selected ? insertText.length : 1 + inner.length;
    } else if (fmt === 'codeblock') {
      const inner = selected || 'kode di sini';
      const prefix = start > 0 && val[start - 1] !== '\n' ? '\n' : '';
      insertText = `${prefix}\`\`\`\n${inner}\n\`\`\``;
      caretStart = prefix.length + 4;
      caretEnd = prefix.length + 4 + inner.length;
    } else if (fmt === 'quote' || fmt === 'ul' || fmt === 'ol' || fmt === 'list') {
      if (selected) {
        insertText = selected
          .split(/\r?\n/)
          .map((line, i) => {
            if (fmt === 'quote') return line.startsWith('> ') ? line.slice(2) : `> ${line}`;
            if (fmt === 'ol') return /^\d+\.\s/.test(line) ? line.replace(/^\d+\.\s/, '') : `${i + 1}. ${line}`;
            return line.trim().startsWith('- ') ? line.replace(/^-\s+/, '') : `- ${line}`;
          })
          .join('\n');
        caretStart = insertText.length;
        caretEnd = insertText.length;
      } else {
        const marker = fmt === 'quote' ? '> ' : fmt === 'ol' ? '1. ' : '- ';
        const prefix = start > 0 && val[start - 1] !== '\n' ? `\n${marker}` : marker;
        insertText = prefix;
        caretStart = prefix.length;
        caretEnd = prefix.length;
      }
    } else if (fmt === 'clear') {
      const target = selected || val;
      const cleaned = target
        .replace(/```(?:\n)?([\s\S]*?)(?:\n)?```/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1')
        .replace(/_([^_\n]+)_/g, '$1')
        .replace(/~([^~\n]+)~/g, '$1')
        .replace(/^>\s?/gm, '')
        .replace(/^(?:[-*]|\d+\.)\s+/gm, '');
      if (selected) {
        const next = `${val.slice(0, start)}${cleaned}${val.slice(end)}`;
        this.applyMarkdownState(next, start + cleaned.length, { recordUndo: true, emitInput: true });
      } else {
        this.applyMarkdownState(cleaned, cleaned.length, { recordUndo: true, emitInput: true });
      }
      return;
    } else if (fmt === 'spintax') {
      insertText = selected ? `{${selected}|alternatif}` : '{Halo|Selamat {{sapaan_waktu}}}';
      caretStart = insertText.length;
      caretEnd = insertText.length;
    }

    const next = `${val.slice(0, start)}${insertText}${val.slice(end)}`;
    this.pushUndoSnapshot(next, start + caretEnd, { coalesceTyping: false });
    this.writeUnderlyingValue(next, { emitInput: true });
    this.rawEl.value = next;
    this.rawEl.focus({ preventScroll: true });
    this.rawEl.setSelectionRange(start + caretStart, start + caretEnd);
  }

  toggleVisualInlineTag(tagName) {
    const range = this.restoreVisualSelection();
    if (!range) return;

    const matchingTags =
      tagName === 'STRONG'
        ? ['STRONG', 'B']
        : tagName === 'EM'
          ? ['EM', 'I']
          : tagName === 'DEL'
            ? ['DEL', 'S', 'STRIKE']
            : ['CODE'];

    const insidePre = findAncestorTag(range.commonAncestorContainer, this.visualEl, ['PRE']);
    if (insidePre) return;

    const existingStart = findAncestorTag(range.startContainer, this.visualEl, matchingTags);
    const existingEnd = findAncestorTag(range.endContainer, this.visualEl, matchingTags);

    if (range.collapsed) {
      if (existingStart) {
        const parent = existingStart.parentNode;
        const afterText = document.createTextNode('');
        if (existingStart.nextSibling) parent.insertBefore(afterText, existingStart.nextSibling);
        else parent.appendChild(afterText);
        // Move caret outside the inline tag if at its end, else unwrap whole tag
        if (!existingStart.textContent?.trim()) {
          unwrapElementPreservingChildren(existingStart);
        } else {
          const r = document.createRange();
          r.setStartAfter(existingStart);
          r.collapse(true);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(r);
          this.savedVisualRange = r.cloneRange();
          this.syncToolbarActiveState();
          return;
        }
      } else {
        if (this.visualEl.childNodes.length === 0) {
          const p = document.createElement('p');
          this.visualEl.appendChild(p);
          range.selectNodeContents(p);
          range.collapse(true);
        }
        const wrapper = document.createElement(tagName.toLowerCase());
        wrapper.textContent = 'teks';
        range.insertNode(wrapper);
        selectNodeContentsRange(wrapper);
      }
    } else if (existingStart && existingStart === existingEnd) {
      // Selection lies inside a single formatted tag -> unwrap it cleanly
      const selText = range.toString();
      const fullText = existingStart.textContent || '';
      if (selText.trim() === fullText.trim()) {
        unwrapElementPreservingChildren(existingStart);
      } else {
        const prefixRange = document.createRange();
        prefixRange.setStart(existingStart, 0);
        prefixRange.setEnd(range.startContainer, range.startOffset);
        const suffixRange = document.createRange();
        suffixRange.setStart(range.endContainer, range.endOffset);
        suffixRange.setEnd(existingStart, existingStart.childNodes.length);

        const frag = document.createDocumentFragment();
        const beforeFrag = prefixRange.cloneContents();
        if (beforeFrag.textContent) {
          const bEl = document.createElement(tagName.toLowerCase());
          bEl.appendChild(beforeFrag);
          frag.appendChild(bEl);
        }
        const midFrag = range.cloneContents();
        const markerSpan = document.createElement('span');
        markerSpan.appendChild(midFrag);
        frag.appendChild(markerSpan);
        const afterFrag = suffixRange.cloneContents();
        if (afterFrag.textContent) {
          const aEl = document.createElement(tagName.toLowerCase());
          aEl.appendChild(afterFrag);
          frag.appendChild(aEl);
        }
        existingStart.parentNode.replaceChild(frag, existingStart);
        selectNodeContentsRange(markerSpan);
        unwrapElementPreservingChildren(markerSpan);
      }
    } else {
      const wrapper = document.createElement(tagName.toLowerCase());
      const content = range.extractContents();
      // Remove nested duplicates of the same tag inside extracted fragment
      content.querySelectorAll(matchingTags.join(',')).forEach((dup) => unwrapElementPreservingChildren(dup));
      wrapper.appendChild(content);
      range.insertNode(wrapper);
      selectNodeContentsRange(wrapper);
    }

    this.visualEl.normalize();
    this.saveCurrentSelection();
    const md = editorHtmlToWhatsApp(this.visualEl);
    this.pushUndoSnapshot(md, this.getCaretContext().caret, { coalesceTyping: false });
    this.writeUnderlyingValue(md, { emitInput: true });
    this.syncToolbarActiveState();
  }

  ensureVisualHasBlock() {
    if (this.visualEl.childNodes.length === 0) {
      const p = document.createElement('p');
      p.innerHTML = '<br>';
      this.visualEl.appendChild(p);
      const r = document.createRange();
      r.setStart(p, 0);
      r.collapse(true);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      this.savedVisualRange = r.cloneRange();
    }
  }

  toggleVisualBlockWrapper(tagName) {
    this.ensureVisualHasBlock();
    const range = this.restoreVisualSelection();
    if (!range) return;

    const existing = findAncestorTag(range.commonAncestorContainer, this.visualEl, [tagName]);
    if (existing) {
      const p = document.createElement('p');
      p.innerHTML = existing.innerHTML || '<br>';
      existing.parentNode.replaceChild(p, existing);
      placeCaretInsideNodeEnd(p);
    } else {
      const blocks = getSelectedBlocks(this.visualEl, range);
      const wrapper = document.createElement(tagName.toLowerCase());
      if (blocks.length > 0) {
        const first = blocks[0];
        first.parentNode.insertBefore(wrapper, first);
        blocks.forEach((b, idx) => {
          if (idx > 0) wrapper.appendChild(document.createElement('br'));
          while (b.firstChild) wrapper.appendChild(b.firstChild);
          b.remove();
        });
      } else {
        wrapper.innerHTML = '<br>';
        this.visualEl.appendChild(wrapper);
      }
      placeCaretInsideNodeEnd(wrapper);
    }

    this.saveCurrentSelection();
    const md = editorHtmlToWhatsApp(this.visualEl);
    this.pushUndoSnapshot(md, this.getCaretContext().caret, { coalesceTyping: false });
    this.writeUnderlyingValue(md, { emitInput: true });
    this.syncToolbarActiveState();
  }

  toggleVisualCodeBlock() {
    this.ensureVisualHasBlock();
    const range = this.restoreVisualSelection();
    if (!range) return;

    const existingPre = findAncestorTag(range.commonAncestorContainer, this.visualEl, ['PRE']);
    if (existingPre) {
      const text = String(existingPre.textContent || '');
      const lines = text.split('\n');
      const frag = document.createDocumentFragment();
      let lastP = null;
      lines.forEach((ln) => {
        const p = document.createElement('p');
        if (ln) p.textContent = ln;
        else p.innerHTML = '<br>';
        frag.appendChild(p);
        lastP = p;
      });
      existingPre.parentNode.replaceChild(frag, existingPre);
      if (lastP) placeCaretInsideNodeEnd(lastP);
    } else {
      const blocks = getSelectedBlocks(this.visualEl, range);
      const pre = document.createElement('pre');
      pre.dataset.waBlock = 'code';
      const code = document.createElement('code');
      if (blocks.length > 0) {
        const rawText = blocks.map((b) => editorHtmlToWhatsApp(b)).join('\n');
        code.textContent = rawText || 'kode di sini';
        const first = blocks[0];
        first.parentNode.insertBefore(pre, first);
        blocks.forEach((b) => b.remove());
      } else {
        code.textContent = 'kode di sini';
        this.visualEl.appendChild(pre);
      }
      pre.appendChild(code);
      placeCaretInsideNodeEnd(code);
    }

    this.saveCurrentSelection();
    const md = editorHtmlToWhatsApp(this.visualEl);
    this.pushUndoSnapshot(md, this.getCaretContext().caret, { coalesceTyping: false });
    this.writeUnderlyingValue(md, { emitInput: true });
    this.syncToolbarActiveState();
  }

  toggleVisualList(listTag) {
    this.ensureVisualHasBlock();
    const range = this.restoreVisualSelection();
    if (!range) return;

    const existingList = findAncestorTag(range.commonAncestorContainer, this.visualEl, ['UL', 'OL']);
    if (existingList) {
      if (existingList.tagName === listTag) {
        const frag = document.createDocumentFragment();
        let lastP = null;
        Array.from(existingList.children).forEach((li) => {
          const p = document.createElement('p');
          p.innerHTML = li.innerHTML || '<br>';
          frag.appendChild(p);
          lastP = p;
        });
        existingList.parentNode.replaceChild(frag, existingList);
        if (lastP) placeCaretInsideNodeEnd(lastP);
      } else {
        const newList = document.createElement(listTag.toLowerCase());
        while (existingList.firstChild) newList.appendChild(existingList.firstChild);
        existingList.parentNode.replaceChild(newList, existingList);
        if (newList.lastElementChild) placeCaretInsideNodeEnd(newList.lastElementChild);
      }
    } else {
      const blocks = getSelectedBlocks(this.visualEl, range);
      const listEl = document.createElement(listTag.toLowerCase());
      if (blocks.length > 0) {
        const first = blocks[0];
        first.parentNode.insertBefore(listEl, first);
        blocks.forEach((b) => {
          const li = document.createElement('li');
          if (b.tagName === 'BLOCKQUOTE') {
            li.innerHTML = b.innerHTML || '<br>';
          } else {
            while (b.firstChild) li.appendChild(b.firstChild);
            if (!li.hasChildNodes()) li.innerHTML = '<br>';
          }
          listEl.appendChild(li);
          b.remove();
        });
      } else {
        const li = document.createElement('li');
        li.innerHTML = '<br>';
        listEl.appendChild(li);
        this.visualEl.appendChild(listEl);
      }
      if (listEl.lastElementChild) placeCaretInsideNodeEnd(listEl.lastElementChild);
    }

    this.saveCurrentSelection();
    const md = editorHtmlToWhatsApp(this.visualEl);
    this.pushUndoSnapshot(md, this.getCaretContext().caret, { coalesceTyping: false });
    this.writeUnderlyingValue(md, { emitInput: true });
    this.syncToolbarActiveState();
  }

  clearVisualFormatting() {
    const curMd = editorHtmlToWhatsApp(this.visualEl);
    const cleaned = curMd
      .replace(/```(?:\n)?([\s\S]*?)(?:\n)?```/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/_([^_\n]+)_/g, '$1')
      .replace(/~([^~\n]+)~/g, '$1')
      .replace(/^>\s?/gm, '')
      .replace(/^(?:[-*]|\d+\.)\s+/gm, '');
    this.applyMarkdownState(cleaned, cleaned.length, { recordUndo: true, emitInput: true });
  }

  syncToolbarActiveState() {
    if (this.mode !== 'visual') {
      this.toolbar.querySelectorAll('button[data-rte-fmt]').forEach((btn) => {
        btn.classList.remove('is-active');
        btn.setAttribute('aria-pressed', 'false');
      });
      return;
    }

    const sel = window.getSelection();
    const node =
      sel && sel.rangeCount > 0 && this.visualEl.contains(sel.getRangeAt(0).startContainer)
        ? sel.getRangeAt(0).startContainer
        : this.savedVisualRange && this.visualEl.contains(this.savedVisualRange.startContainer)
          ? this.savedVisualRange.startContainer
          : null;

    const states = {
      bold: Boolean(node && findAncestorTag(node, this.visualEl, ['STRONG', 'B'])),
      italic: Boolean(node && findAncestorTag(node, this.visualEl, ['EM', 'I'])),
      strike: Boolean(node && findAncestorTag(node, this.visualEl, ['DEL', 'S', 'STRIKE'])),
      code: Boolean(node && findAncestorTag(node, this.visualEl, ['CODE']) && !findAncestorTag(node, this.visualEl, ['PRE'])),
      codeblock: Boolean(node && findAncestorTag(node, this.visualEl, ['PRE'])),
      quote: Boolean(node && findAncestorTag(node, this.visualEl, ['BLOCKQUOTE'])),
      ul: Boolean(node && findAncestorTag(node, this.visualEl, ['UL'])),
      ol: Boolean(node && findAncestorTag(node, this.visualEl, ['OL'])),
    };

    this.toolbar.querySelectorAll('button[data-rte-fmt]').forEach((btn) => {
      const active = Boolean(states[btn.dataset.rteFmt]);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  handleAction(act, anchorBtn) {
    if (act === 'undo') return this.undo();
    if (act === 'redo') return this.redo();
    if (act === 'clear' || act === 'spintax') return this.applyFormat(act);
    if (act === 'emoji') return openEmojiPopover(this, anchorBtn);
    if (act === 'vars') return openVariablesPopover(this, anchorBtn);
    if (act === 'find') return this.toggleFindBar();
    if (act === 'fullscreen') return this.setFullscreen(!this.isFullscreen);
  }

  handleEditorKeydown(e, source) {
    const mod = e.ctrlKey || e.metaKey;
    const keyLower = String(e.key || '').toLowerCase();

    if (mod && !e.altKey) {
      if (keyLower === 'b') {
        e.preventDefault();
        this.applyFormat('bold');
        return;
      }
      if (keyLower === 'i') {
        e.preventDefault();
        this.applyFormat('italic');
        return;
      }
      if (keyLower === 'x' && e.shiftKey) {
        e.preventDefault();
        this.applyFormat('strike');
        return;
      }
      if (keyLower === 'e') {
        e.preventDefault();
        this.applyFormat('code');
        return;
      }
      if (keyLower === 'f') {
        e.preventDefault();
        this.toggleFindBar(true);
        return;
      }
      if (keyLower === 'z' && !e.shiftKey) {
        e.preventDefault();
        this.undo();
        return;
      }
      if (keyLower === 'y' || (keyLower === 'z' && e.shiftKey)) {
        e.preventDefault();
        this.redo();
        return;
      }
    }

    if (e.key === 'F11') {
      e.preventDefault();
      this.setFullscreen(!this.isFullscreen);
      return;
    }

    // Forward keydown to underlying textarea so module shortcuts (Inbox Enter send, / slash autocomplete, Alt+Arrows) work natively.
    const forwarded = new KeyboardEvent('keydown', {
      key: e.key,
      code: e.code,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      bubbles: true,
      cancelable: true,
    });
    const notPrevented = this.textarea.dispatchEvent(forwarded);
    if (!notPrevented) {
      e.preventDefault();
      return;
    }

    // Visual Enter-key UX refinement inside <pre> and <blockquote>
    if (source === 'visual' && e.key === 'Enter') {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);
      const preEl = findAncestorTag(range.startContainer, this.visualEl, ['PRE']);
      if (preEl) {
        e.preventDefault();
        const codeEl = preEl.querySelector('code') || preEl;
        if (mod || e.shiftKey) {
          const p = document.createElement('p');
          p.innerHTML = '<br>';
          preEl.after(p);
          placeCaretInsideNodeEnd(p);
        } else {
          range.deleteContents();
          const nl = document.createTextNode('\n');
          range.insertNode(nl);
          const r = document.createRange();
          r.setStartAfter(nl);
          r.collapse(true);
          sel.removeAllRanges();
          sel.addRange(r);
          if (!codeEl.textContent) codeEl.appendChild(document.createTextNode('\n'));
        }
        this.handleSurfaceInput('visual');
        return;
      }

      if (this.enterSubmit && e.shiftKey) {
        // Shift+Enter in Inbox inserts a newline cleanly instead of submitting.
        const liEl = findAncestorTag(range.startContainer, this.visualEl, ['LI']);
        if (!liEl) {
          e.preventDefault();
          const p = document.createElement('p');
          p.innerHTML = '<br>';
          const curBlock = findAncestorTag(range.startContainer, this.visualEl, ['P', 'DIV', 'BLOCKQUOTE']);
          if (curBlock && curBlock.tagName === 'BLOCKQUOTE') {
            const br = document.createElement('br');
            range.deleteContents();
            range.insertNode(br);
            const r = document.createRange();
            r.setStartAfter(br);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
          } else {
            if (curBlock) curBlock.after(p);
            else this.visualEl.appendChild(p);
            placeCaretInsideNodeEnd(p);
          }
          this.handleSurfaceInput('visual');
        }
        return;
      }

      // Exit blockquote cleanly on Enter when current quote line is empty
      if (!e.shiftKey && !this.enterSubmit) {
        const quoteEl = findAncestorTag(range.startContainer, this.visualEl, ['BLOCKQUOTE']);
        if (quoteEl) {
          const textAfter = String(quoteEl.textContent || '').trim();
          const atEndOfQuote =
            range.collapsed &&
            (!quoteEl.lastChild ||
              (quoteEl.lastChild.nodeName === 'BR' &&
                (range.startContainer === quoteEl || range.startContainer === quoteEl.lastChild)));
          if (!textAfter || atEndOfQuote) {
            e.preventDefault();
            if (!textAfter) {
              const p = document.createElement('p');
              p.innerHTML = '<br>';
              quoteEl.parentNode.replaceChild(p, quoteEl);
              placeCaretInsideNodeEnd(p);
            } else {
              if (quoteEl.lastChild?.nodeName === 'BR') quoteEl.lastChild.remove();
              const p = document.createElement('p');
              p.innerHTML = '<br>';
              quoteEl.after(p);
              placeCaretInsideNodeEnd(p);
            }
            this.handleSurfaceInput('visual');
          }
        }
      }
    }
  }

  handlePaste(e, source) {
    // 1. Forward file/image clipboard items to the underlying textarea so dropzone/inbox handlers attach media.
    const itemFiles = Array.from(e.clipboardData?.items || [])
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    const clipFiles = e.clipboardData?.files?.length ? Array.from(e.clipboardData.files) : itemFiles;
    if (clipFiles.length > 0) {
      let forwarded = false;
      try {
        const dt = typeof DataTransfer !== 'undefined' ? new DataTransfer() : null;
        if (dt) clipFiles.forEach((f) => dt.items.add(f));
        const pasteEvt = new ClipboardEvent('paste', {
          ...(dt ? { clipboardData: dt } : {}),
          bubbles: true,
          cancelable: true,
        });
        if (!dt || !pasteEvt.clipboardData?.files?.length) {
          Object.defineProperty(pasteEvt, 'clipboardData', { value: e.clipboardData });
        }
        forwarded = !this.textarea.dispatchEvent(pasteEvt);
      } catch {
        const synth = new CustomEvent('paste', {
          bubbles: true,
          cancelable: true,
          detail: { clipboardData: e.clipboardData },
        });
        forwarded = !this.textarea.dispatchEvent(synth);
      }
      if (forwarded) {
        e.preventDefault();
        return;
      }
    }

    // 2. Smart HTML -> WhatsApp Markdown paste cleaning
    const html = e.clipboardData?.getData('text/html') || '';
    const plain = e.clipboardData?.getData('text/plain') || '';
    if (!html && !plain) return;

    e.preventDefault();
    const cleanedMd = html ? sanitizePastedHtmlToWhatsApp(html, plain) : String(plain).replace(/\r\n?/g, '\n');

    if (source === 'raw') {
      const val = this.rawEl.value;
      const start = this.rawEl.selectionStart ?? val.length;
      const end = this.rawEl.selectionEnd ?? start;
      const next = `${val.slice(0, start)}${cleanedMd}${val.slice(end)}`;
      this.applyMarkdownState(next, start + cleanedMd.length, { recordUndo: true, emitInput: true });
      return;
    }

    const ctx = this.getCaretContext();
    this.replaceRange(ctx.caret, ctx.selectionEnd, cleanedMd);
  }

  toggleFindBar(forceState = null) {
    const next = forceState === null ? !this.findVisible : Boolean(forceState);
    this.findVisible = next;
    this.findBar.classList.toggle('hidden', !next);
    const findBtn = this.toolbar.querySelector('button[data-rte-act="find"]');
    if (findBtn) {
      findBtn.classList.toggle('is-active', next);
      findBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
    }
    if (next) {
      const findInp = this.findBar.querySelector('[data-rte-find-input]');
      const selected =
        this.mode === 'raw'
          ? this.rawEl.value.slice(this.rawEl.selectionStart || 0, this.rawEl.selectionEnd || 0)
          : (window.getSelection()?.toString() || '');
      if (selected && !selected.includes('\n') && findInp && !findInp.value) {
        findInp.value = selected;
      }
      this.refreshFindMatches({ jumpToNearest: true });
      findInp?.focus({ preventScroll: true });
      findInp?.select();
    } else {
      this.clearVisualFindHighlights();
      this.focusEditor({ preventScroll: true });
    }
  }

  clearVisualFindHighlights() {
    if (typeof CSS !== 'undefined' && CSS.highlights) {
      try {
        CSS.highlights.delete('wa-rte-find-match');
        CSS.highlights.delete('wa-rte-find-active');
      } catch {}
    }
  }

  refreshFindMatches({ jumpToNearest = false } = {}) {
    const findInp = this.findBar.querySelector('[data-rte-find-input]');
    const countEl = this.findBar.querySelector('[data-rte-find-count]');
    const needle = findInp?.value || '';
    const text = this.getValue();

    this.findMatches = [];
    if (needle) {
      const hay = this.findCaseSensitive ? text : text.toLowerCase();
      const q = this.findCaseSensitive ? needle : needle.toLowerCase();
      let idx = 0;
      while (idx <= hay.length) {
        const hit = hay.indexOf(q, idx);
        if (hit === -1) break;
        this.findMatches.push({ start: hit, end: hit + needle.length });
        idx = hit + Math.max(1, needle.length);
      }
    }

    if (this.findMatches.length === 0) {
      this.findActiveIdx = -1;
      if (countEl) countEl.textContent = '0/0';
      this.clearVisualFindHighlights();
      return;
    }

    if (jumpToNearest || this.findActiveIdx < 0 || this.findActiveIdx >= this.findMatches.length) {
      this.findActiveIdx = 0;
    }
    if (countEl) countEl.textContent = `${this.findActiveIdx + 1}/${this.findMatches.length}`;
    this.highlightActiveMatch();
  }

  highlightActiveMatch() {
    const active = this.findMatches[this.findActiveIdx];
    if (!active) {
      this.clearVisualFindHighlights();
      return;
    }

    if (this.mode === 'raw') {
      this.rawEl.setSelectionRange(active.start, active.end);
      return;
    }

    // Highlight matching visible text in Visual mode without mutating DOM
    this.clearVisualFindHighlights();
    const findInp = this.findBar.querySelector('[data-rte-find-input]');
    const needle = findInp?.value || '';
    if (!needle) return;

    const allRanges = [];
    const walker = document.createTreeWalker(this.visualEl, NodeFilter.SHOW_TEXT, null);
    let tn;
    const q = this.findCaseSensitive ? needle : needle.toLowerCase();
    while ((tn = walker.nextNode())) {
      const content = this.findCaseSensitive ? tn.textContent : tn.textContent.toLowerCase();
      let pos = 0;
      while (pos <= content.length) {
        const hit = content.indexOf(q, pos);
        if (hit === -1) break;
        const r = document.createRange();
        r.setStart(tn, hit);
        r.setEnd(tn, hit + needle.length);
        allRanges.push(r);
        pos = hit + Math.max(1, needle.length);
      }
    }

    if (typeof Highlight !== 'undefined' && CSS.highlights && allRanges.length > 0) {
      try {
        CSS.highlights.set('wa-rte-find-match', new Highlight(...allRanges));
        const activeR = allRanges[Math.min(this.findActiveIdx, allRanges.length - 1)];
        if (activeR) {
          CSS.highlights.set('wa-rte-find-active', new Highlight(activeR));
          activeR.startContainer?.parentElement?.scrollIntoView?.({ block: 'nearest' });
        }
      } catch {}
    } else if (allRanges.length > 0) {
      const activeR = allRanges[Math.min(this.findActiveIdx, allRanges.length - 1)];
      if (activeR) {
        activeR.startContainer?.parentElement?.scrollIntoView?.({ block: 'nearest' });
      }
    }
  }

  stepFindMatch(delta) {
    if (this.findMatches.length === 0) return;
    this.findActiveIdx = (this.findActiveIdx + delta + this.findMatches.length) % this.findMatches.length;
    const countEl = this.findBar.querySelector('[data-rte-find-count]');
    if (countEl) countEl.textContent = `${this.findActiveIdx + 1}/${this.findMatches.length}`;
    this.highlightActiveMatch();
  }

  replaceCurrentMatch() {
    if (this.isDisabled() || this.findMatches.length === 0 || this.findActiveIdx < 0) return;
    const active = this.findMatches[this.findActiveIdx];
    const repVal = this.findBar.querySelector('[data-rte-replace-input]')?.value ?? '';
    this.replaceRange(active.start, active.end, repVal);
    this.refreshFindMatches({ jumpToNearest: false });
  }

  replaceAllMatches() {
    if (this.isDisabled()) return;
    const needle = this.findBar.querySelector('[data-rte-find-input]')?.value || '';
    const repVal = this.findBar.querySelector('[data-rte-replace-input]')?.value ?? '';
    if (!needle || this.findMatches.length === 0) return;
    const text = this.getValue();
    const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(esc, this.findCaseSensitive ? 'g' : 'gi');
    const next = text.replace(re, () => repVal);
    this.applyMarkdownState(next, next.length, { recordUndo: true, emitInput: true });
    this.refreshFindMatches({ jumpToNearest: false });
  }

  setFullscreen(open) {
    const want = Boolean(open);
    if (want === this.isFullscreen) return;
    const backdrop = ensureFullscreenBackdrop();
    const host = backdrop.querySelector('[data-rte-fs-host]');
    if (!host) return;

    closeSharedPopover(false);
    this.isFullscreen = want;
    const fsBtn = this.toolbar.querySelector('button[data-rte-act="fullscreen"]');

    if (want) {
      if (activeFullscreenController && activeFullscreenController !== this) {
        activeFullscreenController.setFullscreen(false);
      }
      activeFullscreenController = this;
      this.fullscreenPlaceholder = document.createComment(`rte-placeholder-${this.textarea.id || 'anon'}`);
      this.shell.parentNode.insertBefore(this.fullscreenPlaceholder, this.shell);
      host.appendChild(this.shell);
      this.shell.classList.add('is-fullscreen');
      if (this.collapsibleToolbar) {
        this.toolbar.classList.remove('hidden');
        this.footer.classList.remove('hidden');
      }
      if (fsBtn) {
        fsBtn.innerHTML = SVG_ICONS.shrink;
        fsBtn.setAttribute('aria-pressed', 'true');
        fsBtn.title = 'Keluar Layar Penuh (Esc)';
      }
      backdrop.classList.remove('hidden', 'is-closing');
      backdrop.classList.add('is-open');
    } else {
      this.shell.classList.remove('is-fullscreen');
      if (this.collapsibleToolbar) {
        this.toolbar.classList.toggle('hidden', !this.toolbarExpanded);
        this.footer.classList.add('hidden');
      }
      if (this.fullscreenPlaceholder?.parentNode) {
        this.fullscreenPlaceholder.parentNode.replaceChild(this.shell, this.fullscreenPlaceholder);
      }
      this.fullscreenPlaceholder = null;
      if (fsBtn) {
        fsBtn.innerHTML = SVG_ICONS.expand;
        fsBtn.setAttribute('aria-pressed', 'false');
        fsBtn.title = 'Mode Layar Penuh (F11)';
      }
      backdrop.classList.add('hidden');
      backdrop.classList.remove('is-open');
      if (activeFullscreenController === this) activeFullscreenController = null;
    }

    requestAnimationFrame(() => this.focusEditor({ preventScroll: true }));
  }

  destroy() {
    if (this.isFullscreen) this.setFullscreen(false);
    if (activePopoverOwner === this) closeSharedPopover(false);
    this.attrObserver?.disconnect();
    document.removeEventListener('selectionchange', this.onDocSelectionChange);
    instances.delete(this.textarea);
  }
}

function isEligibleTextarea(el) {
  if (!el || el.tagName !== 'TEXTAREA') return false;
  if (el.dataset.richEditorEnhanced === '1' || el.classList.contains('app-rte-raw')) return false;
  return el.dataset.richEditor === 'full' || el.dataset.richEditor === 'compact';
}

export function enhanceTextarea(textareaEl, options = {}) {
  if (!textareaEl || textareaEl.tagName !== 'TEXTAREA') return null;
  if (options.variant && !textareaEl.dataset.richEditor) {
    textareaEl.dataset.richEditor = options.variant;
  }
  if (!isEligibleTextarea(textareaEl)) {
    return textareaEl.__richEditor || null;
  }
  if (instances.has(textareaEl)) {
    return instances.get(textareaEl);
  }
  const ctrl = new RichTextEditorController(textareaEl);
  instances.set(textareaEl, ctrl);
  return ctrl;
}

export function enhanceAll(root = document) {
  if (!root || typeof root.querySelectorAll !== 'function') return;
  if (root.tagName === 'TEXTAREA') {
    enhanceTextarea(root);
    return;
  }
  root.querySelectorAll('textarea[data-rich-editor]').forEach((ta) => enhanceTextarea(ta));
}

function cleanupRemovedNode(node) {
  if (!node || node.nodeType !== 1) return;
  if (node.tagName === 'TEXTAREA' && instances.has(node) && !node.isConnected) {
    instances.get(node).destroy();
    return;
  }
  if (typeof node.querySelectorAll === 'function') {
    node.querySelectorAll('textarea[data-rich-editor-enhanced="1"]').forEach((ta) => {
      if (!ta.isConnected && instances.has(ta)) {
        instances.get(ta).destroy();
      }
    });
  }
}

export function initRichTextEditors() {
  enhanceAll(document);
  if (rootObserver || !document.body) return;
  rootObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.removedNodes) {
        cleanupRemovedNode(node);
      }
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) {
          enhanceAll(node);
        }
      }
    }
  });
  rootObserver.observe(document.body, { childList: true, subtree: true });
}

export const RichTextEditor = {
  init: initRichTextEditors,
  enhanceAll,
  enhanceTextarea,
  registerTokenProvider: registerRichEditorTokenProvider,
  getInstance: (el) => instances.get(el) || el?.__richEditor || null,
};

if (typeof window !== 'undefined') {
  window.RichTextEditor = RichTextEditor;
}
