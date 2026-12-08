(() => {
  const VALUE_DESCRIPTOR = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  const instances = new Map();
  let portalEl = null;
  let searchInputEl = null;
  let clearBtnEl = null;
  let countLabelEl = null;
  let listboxEl = null;
  let activeSelect = null;
  let activeHighlightIdx = -1;
  let filteredItems = [];
  let rootObserver = null;
  let positionRafId = null;

  function schedulePositionPortal() {
    if (positionRafId !== null) return;
    positionRafId = requestAnimationFrame(() => {
      positionRafId = null;
      if (activeSelect && portalEl && !portalEl.classList.contains('hidden')) {
        positionPortal();
      }
    });
  }

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function highlightMatch(label, query) {
    const raw = String(label || '');
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return escapeHtml(raw);
    const tokens = cleanQ
      .split(/\s+/)
      .filter(Boolean)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (tokens.length === 0) return escapeHtml(raw);
    const re = new RegExp(`(${tokens.join('|')})`, 'gi');
    let lastIdx = 0;
    let out = '';
    raw.replace(re, (match, _g, offset) => {
      out += escapeHtml(raw.slice(lastIdx, offset));
      out += `<mark class="bg-[var(--brand-surface)] text-[var(--brand-surface-text)] rounded-sm px-0.5 font-semibold">${escapeHtml(match)}</mark>`;
      lastIdx = offset + match.length;
      return match;
    });
    out += escapeHtml(raw.slice(lastIdx));
    return out;
  }

  function ensurePortal() {
    if (portalEl) return;
    portalEl = document.createElement('div');
    portalEl.id = 'liveSelectPortal';
    portalEl.setAttribute('role', 'dialog');
    portalEl.setAttribute('aria-label', 'Pencarian pilihan data');
    portalEl.className =
      'hidden fixed z-[60] rounded-2xl app-surface-elevated border border-[var(--border-subtle)] overflow-hidden';

    portalEl.innerHTML = `
      <div class="p-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] space-y-1.5">
        <div class="flex items-center gap-1.5">
          <div class="relative flex-1 min-w-0">
            <label for="liveSelectSearchInput" class="sr-only">Cari pilihan data</label>
            <svg class="w-3.5 h-3.5 app-text-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
            <input
              id="liveSelectSearchInput"
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="Ketik kata kunci pencarian..."
              class="app-input app-input-pill pl-8 w-full min-w-0 text-xs"
            />
          </div>
          <button
            type="button"
            id="liveSelectClearSearch"
            aria-label="Hapus kata kunci pencarian"
            class="hidden app-btn app-btn-sm app-btn-secondary shrink-0"
          >
            Reset
          </button>
        </div>
        <p id="liveSelectCountLabel" class="text-[11px] font-mono app-text-muted px-0.5"></p>
      </div>
      <div id="liveSelectListbox" role="listbox" class="app-scroll-thin max-h-60 overflow-y-auto p-1.5 space-y-1"></div>
    `;

    document.body.appendChild(portalEl);
    searchInputEl = portalEl.querySelector('#liveSelectSearchInput');
    clearBtnEl = portalEl.querySelector('#liveSelectClearSearch');
    countLabelEl = portalEl.querySelector('#liveSelectCountLabel');
    listboxEl = portalEl.querySelector('#liveSelectListbox');
    if (searchInputEl) {
      searchInputEl.setAttribute('role', 'combobox');
      searchInputEl.setAttribute('aria-autocomplete', 'list');
      searchInputEl.setAttribute('aria-expanded', 'true');
      searchInputEl.setAttribute('aria-controls', 'liveSelectListbox');
    }

    searchInputEl.addEventListener('input', () => {
      clearBtnEl.classList.toggle('hidden', !searchInputEl.value);
      activeHighlightIdx = 0;
      renderFilteredOptions();
    });

    searchInputEl.addEventListener('keydown', (e) => {
      const visibleCount = Math.min(filteredItems.length, 200);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (visibleCount > 0) {
          let next = activeHighlightIdx + 1;
          while (next < visibleCount && filteredItems[next]?.disabled) next += 1;
          if (next < visibleCount) {
            activeHighlightIdx = next;
            updateHighlightVisuals();
          }
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (visibleCount > 0) {
          let prev = activeHighlightIdx - 1;
          while (prev >= 0 && filteredItems[prev]?.disabled) prev -= 1;
          if (prev >= 0) {
            activeHighlightIdx = prev;
            updateHighlightVisuals();
          }
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = filteredItems[activeHighlightIdx] || filteredItems.find((item) => !item.disabled);
        if (chosen && !chosen.disabled) {
          commitSelection(chosen.value);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeActive(true);
      }
    });

    clearBtnEl.addEventListener('click', () => {
      searchInputEl.value = '';
      clearBtnEl.classList.add('hidden');
      activeHighlightIdx = 0;
      renderFilteredOptions();
      searchInputEl.focus();
    });

    listboxEl.addEventListener('click', (e) => {
      const optBtn = e.target.closest('button[data-ls-value]');
      if (!optBtn || optBtn.disabled) return;
      commitSelection(optBtn.dataset.lsValue);
    });

    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && activeSelect && !portalEl.classList.contains('hidden')) {
          e.preventDefault();
          e.stopPropagation();
          closeActive(true);
        }
      },
      true
    );

    document.addEventListener('mousedown', (e) => {
      if (!activeSelect || portalEl.classList.contains('hidden')) return;
      if (portalEl.contains(e.target)) return;
      const meta = instances.get(activeSelect);
      if (meta && meta.wrap.contains(e.target)) return;
      closeActive(false);
    });

    window.addEventListener('resize', () => {
      if (activeSelect && !portalEl.classList.contains('hidden')) {
        schedulePositionPortal();
      }
    });

    window.addEventListener(
      'scroll',
      (e) => {
        if (!activeSelect || portalEl.classList.contains('hidden')) return;
        if (e.target && portalEl.contains(e.target)) return;
        schedulePositionPortal();
      },
      true
    );
  }

  function readOptionsFromSelect(selectEl) {
    const items = [];
    for (const child of Array.from(selectEl.children)) {
      if (child.tagName === 'OPTGROUP') {
        const groupLabel = child.getAttribute('label') || '';
        for (const opt of Array.from(child.children)) {
          if (opt.tagName !== 'OPTION') continue;
          items.push({
            value: opt.value,
            label: opt.textContent.trim(),
            group: groupLabel,
            disabled: Boolean(opt.disabled || child.disabled),
            selected: opt.selected,
          });
        }
      } else if (child.tagName === 'OPTION') {
        items.push({
          value: child.value,
          label: child.textContent.trim(),
          group: '',
          disabled: Boolean(child.disabled),
          selected: child.selected,
        });
      }
    }
    return items;
  }

  function syncSelectDisplay(selectEl) {
    const meta = instances.get(selectEl);
    if (!meta) return;
    const rawVal = VALUE_DESCRIPTOR.get.call(selectEl);
    const selectedOpt =
      selectEl.selectedOptions?.[0] ||
      (selectEl.selectedIndex >= 0 ? selectEl.options?.[selectEl.selectedIndex] : null) ||
      Array.from(selectEl.options || []).find((o) => o.value === rawVal) ||
      null;
    const displayText = selectedOpt
      ? selectedOpt.textContent.trim()
      : rawVal
        ? rawVal
        : selectEl.options?.[0]?.textContent?.trim() || 'Pilih...';
    const isEmpty = !rawVal;
    meta.labelEl.textContent = displayText || 'Pilih...';
    meta.labelEl.classList.toggle('app-text-muted', isEmpty);
    meta.trigger.disabled = Boolean(selectEl.disabled);
    meta.trigger.classList.toggle('opacity-60', Boolean(selectEl.disabled));
    meta.trigger.classList.toggle('cursor-not-allowed', Boolean(selectEl.disabled));
    const isHidden =
      selectEl.classList.contains('hidden') ||
      Boolean(selectEl.hidden) ||
      selectEl.style.display === 'none';
    meta.wrap.classList.toggle('hidden', isHidden);

    if (activeSelect === selectEl && portalEl && !portalEl.classList.contains('hidden')) {
      renderFilteredOptions();
    }
  }

  function commitSelection(value) {
    if (!activeSelect) return;
    const target = activeSelect;
    const changed = VALUE_DESCRIPTOR.get.call(target) !== value;
    VALUE_DESCRIPTOR.set.call(target, value);
    syncSelectDisplay(target);
    closeActive(true);
    if (changed) {
      target.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      target.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function updateHighlightVisuals() {
    const buttons = listboxEl.querySelectorAll('button[data-ls-value]');
    let activeId = '';
    buttons.forEach((btn, idx) => {
      const isHighlighted = idx === activeHighlightIdx;
      btn.classList.toggle('ring-2', isHighlighted);
      btn.classList.toggle('ring-[var(--brand-primary)]', isHighlighted);
      if (isHighlighted) {
        activeId = btn.id || '';
        btn.scrollIntoView({ block: 'nearest' });
      }
    });
    if (searchInputEl) {
      if (activeId) {
        searchInputEl.setAttribute('aria-activedescendant', activeId);
      } else {
        searchInputEl.removeAttribute('aria-activedescendant');
      }
    }
  }

  let lastRenderedSelect = null;
  let lastRenderedQuery = '';

  function renderFilteredOptions() {
    if (!activeSelect) return;
    const allItems = readOptionsFromSelect(activeSelect);
    const query = (searchInputEl.value || '').trim().toLowerCase();
    const isSameState = activeSelect === lastRenderedSelect && query === lastRenderedQuery;
    const prevScrollTop = isSameState ? listboxEl.scrollTop : 0;
    lastRenderedSelect = activeSelect;
    lastRenderedQuery = query;
    const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
    const currentValue = VALUE_DESCRIPTOR.get.call(activeSelect);

    filteredItems =
      tokens.length === 0
        ? allItems
        : allItems.filter((item) => {
            const haystack = `${item.label} ${item.value} ${item.group}`.toLowerCase();
            return tokens.every((tok) => haystack.includes(tok));
          });

    countLabelEl.textContent =
      tokens.length > 0
        ? `Menampilkan ${filteredItems.length} dari ${allItems.length} pilihan`
        : `${allItems.length} pilihan tersedia`;

    if (filteredItems.length === 0) {
      listboxEl.innerHTML = `<p class="px-3 py-4 text-xs text-center app-text-muted">Tidak ada data yang cocok dengan "${escapeHtml(searchInputEl.value.trim())}".</p>`;
      activeHighlightIdx = -1;
      searchInputEl?.removeAttribute('aria-activedescendant');
      return;
    }

    const RENDER_CAP = 200;
    const renderItems = filteredItems.slice(0, RENDER_CAP);

    if (activeHighlightIdx < 0 || activeHighlightIdx >= renderItems.length || renderItems[activeHighlightIdx]?.disabled) {
      const selectedPos = renderItems.findIndex((item) => item.value === currentValue && !item.disabled);
      const firstEnabled = renderItems.findIndex((item) => !item.disabled);
      activeHighlightIdx = selectedPos >= 0 ? selectedPos : firstEnabled;
    }

    listboxEl.innerHTML =
      renderItems
        .map((item, idx) => {
          const isSelected = item.value === currentValue;
          const isHighlighted = idx === activeHighlightIdx;
          const baseCls = isSelected
            ? 'bg-[var(--brand-surface)] text-[var(--brand-surface-text)] border-[var(--brand-primary)] font-semibold'
            : 'bg-transparent hover:bg-[var(--bg-hover)] border-transparent text-[var(--text-primary)]';
          const ringCls = isHighlighted ? 'ring-2 ring-[var(--brand-primary)]' : '';
          const disabledCls = item.disabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer';

          return `
            <button
              id="ls-opt-${idx}"
              type="button"
              role="option"
              aria-selected="${isSelected ? 'true' : 'false'}"
              data-ls-value="${escapeHtml(item.value)}"
              ${item.disabled ? 'disabled' : ''}
              class="w-full min-h-[44px] px-3 py-2 rounded-xl border text-left text-xs flex items-center justify-between gap-2 transition-colors ${baseCls} ${ringCls} ${disabledCls}"
            >
              <span class="min-w-0 break-words leading-snug">${item.group ? `<span class="font-mono text-[11px] app-text-muted mr-1">[${escapeHtml(item.group)}]</span>` : ''}${highlightMatch(item.label, query)}</span>
              ${
                isSelected
                  ? '<svg class="w-4 h-4 shrink-0 text-[var(--brand-primary)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>'
                  : ''
              }
            </button>
          `;
        })
        .join('') +
      (filteredItems.length > RENDER_CAP
        ? `<p class="px-3 py-2 text-xs text-center app-text-muted">Menampilkan ${RENDER_CAP} dari ${filteredItems.length} pilihan. Ketik kata kunci untuk menyaring.</p>`
        : '');

    if (activeHighlightIdx >= 0 && searchInputEl) {
      searchInputEl.setAttribute('aria-activedescendant', `ls-opt-${activeHighlightIdx}`);
    }
    if (isSameState && prevScrollTop > 0) {
      listboxEl.scrollTop = prevScrollTop;
    }
  }

  function positionPortal() {
    if (!activeSelect || !portalEl) return;
    const meta = instances.get(activeSelect);
    if (!meta || !meta.trigger.isConnected) {
      closeActive(false);
      return;
    }
    const rect = meta.trigger.getBoundingClientRect();
    const viewportW = window.visualViewport?.width || window.innerWidth;
    const viewportH = window.visualViewport?.height || window.innerHeight;
    if (
      (rect.width === 0 && rect.height === 0) ||
      rect.bottom <= 0 ||
      rect.top >= viewportH ||
      rect.right <= 0 ||
      rect.left >= viewportW
    ) {
      closeActive(false);
      return;
    }
    const tableWrap = meta.trigger.closest('.app-table-wrap');
    if (tableWrap) {
      const wrapRect = tableWrap.getBoundingClientRect();
      if (rect.right <= wrapRect.left || rect.left >= wrapRect.right) {
        closeActive(false);
        return;
      }
    }

    const width = Math.min(Math.max(rect.width, 260), viewportW - 16);
    const left = Math.max(8, Math.min(rect.left, viewportW - width - 8));

    portalEl.style.width = `${Math.round(width)}px`;
    portalEl.style.left = `${Math.round(left)}px`;

    const spaceBelow = viewportH - rect.bottom - 12;
    const spaceAbove = rect.top - 12;
    const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;

    if (openAbove) {
      const maxListH = Math.max(120, Math.min(240, spaceAbove - 92));
      listboxEl.style.maxHeight = `${Math.round(maxListH)}px`;
      portalEl.style.top = 'auto';
      portalEl.style.bottom = `${Math.round(viewportH - rect.top + 4)}px`;
    } else {
      const maxListH = Math.max(120, Math.min(240, spaceBelow - 92));
      listboxEl.style.maxHeight = `${Math.round(maxListH)}px`;
      portalEl.style.bottom = 'auto';
      portalEl.style.top = `${Math.round(rect.bottom + 4)}px`;
    }
  }

  function openForSelect(selectEl) {
    if (selectEl.disabled) return;
    ensurePortal();
    if (activeSelect && activeSelect !== selectEl) {
      closeActive(false);
    }
    activeSelect = selectEl;
    const meta = instances.get(selectEl);
    if (meta) {
      meta.trigger.setAttribute('aria-expanded', 'true');
      meta.chevron.classList.add('rotate-180');
    }

    searchInputEl.value = '';
    clearBtnEl.classList.add('hidden');
    activeHighlightIdx = -1;
    renderFilteredOptions();
    portalEl.classList.remove('hidden');
    positionPortal();
    if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      portalEl.classList.remove('app-popover-enter');
      void portalEl.offsetWidth;
      portalEl.classList.add('app-popover-enter');
    }

    requestAnimationFrame(() => {
      searchInputEl.focus({ preventScroll: true });
      const selectedBtn = listboxEl.querySelector('[aria-selected="true"]');
      if (selectedBtn) selectedBtn.scrollIntoView({ block: 'nearest' });
    });
  }

  function closeActive(restoreFocus = false) {
    if (!portalEl || !activeSelect) return;
    const prev = activeSelect;
    const meta = instances.get(prev);
    activeSelect = null;
    portalEl.classList.add('hidden');
    searchInputEl?.removeAttribute('aria-activedescendant');
    if (meta) {
      meta.trigger.setAttribute('aria-expanded', 'false');
      meta.chevron.classList.remove('rotate-180');
      if (restoreFocus && meta.trigger.offsetParent !== null) {
        meta.trigger.focus();
      }
    }
  }

  function extractWrapperAndTriggerClasses(originalClassStr) {
    const tokens = String(originalClassStr || '')
      .split(/\s+/)
      .filter(Boolean);
    const wrapTokens = [];
    const btnTokens = [];
    const wrapPrefixes = [
      'w-',
      'flex-',
      'shrink-',
      'min-w-',
      'max-w-',
      'col-span-',
      'sm:w-',
      'md:w-',
      'lg:w-',
      'sm:flex-',
      'md:flex-',
      'lg:flex-',
      'sm:col-span-',
      'md:col-span-',
      'lg:col-span-',
      'xl:col-span-',
    ];

    for (const tok of tokens) {
      if (tok === 'hidden') {
        wrapTokens.push(tok);
      } else if (wrapPrefixes.some((p) => tok.startsWith(p))) {
        wrapTokens.push(tok);
      } else {
        btnTokens.push(tok);
      }
    }
    if (!wrapTokens.some((t) => t === 'w-auto' || t.startsWith('w-') || t.startsWith('flex-'))) {
      const isInlineCompact = btnTokens.includes('py-1') || wrapTokens.some((t) => t.startsWith('min-w-'));
      wrapTokens.push(btnTokens.includes('app-input') && !isInlineCompact ? 'w-full' : 'w-auto min-w-[120px]');
    }
    if (!btnTokens.includes('app-input')) {
      btnTokens.unshift('app-input');
    }
    return {
      wrapClass: `live-select-wrap relative inline-flex items-stretch max-w-full ${wrapTokens.join(' ')}`.trim(),
      btnClass: `live-select-trigger w-full min-w-[44px] min-h-[44px] inline-flex items-center justify-between gap-2 text-left cursor-pointer ${btnTokens.join(' ')}`.trim(),
    };
  }

  function isExcludedSelect(selectEl) {
    if (!selectEl || selectEl.tagName !== 'SELECT') return true;
    if (selectEl.dataset.liveSelectEnhanced === '1' || selectEl.dataset.noLiveSearch === 'true') {
      return true;
    }
    if (selectEl.classList.contains('swal2-select') || selectEl.closest('.swal2-container, .swal2-popup')) {
      return true;
    }
    if (selectEl.hidden || selectEl.style.display === 'none') {
      return true;
    }
    return false;
  }

  function enhanceSelect(selectEl) {
    if (isExcludedSelect(selectEl)) {
      syncSelectDisplay(selectEl);
      return;
    }

    selectEl.dataset.liveSelectEnhanced = '1';
    const { wrapClass, btnClass } = extractWrapperAndTriggerClasses(selectEl.className);

    const wrap = document.createElement('div');
    wrap.className = wrapClass;
    if (selectEl.id) {
      wrap.dataset.liveSelectFor = selectEl.id;
    }

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = btnClass;
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', 'liveSelectListbox');
    const ariaLabel = selectEl.getAttribute('aria-label');
    if (ariaLabel) {
      trigger.setAttribute('aria-label', ariaLabel);
    } else if (selectEl.id) {
      const escId = window.CSS && CSS.escape ? CSS.escape(selectEl.id) : selectEl.id;
      const assocLabel = document.querySelector(`label[for="${escId}"]`);
      if (assocLabel) trigger.setAttribute('aria-label', assocLabel.textContent.trim());
    }

    const labelEl = document.createElement('span');
    labelEl.className = 'live-select-label truncate flex-1 min-w-0';

    const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chevron.setAttribute('viewBox', '0 0 24 24');
    chevron.setAttribute('fill', 'none');
    chevron.setAttribute('stroke', 'currentColor');
    chevron.setAttribute('stroke-width', '2');
    chevron.setAttribute('stroke-linecap', 'round');
    chevron.setAttribute('stroke-linejoin', 'round');
    chevron.setAttribute('aria-hidden', 'true');
    chevron.setAttribute('class', 'w-4 h-4 shrink-0 app-text-muted transition-transform duration-150');
    chevron.innerHTML = '<polyline points="6 9 12 15 18 9"></polyline>';

    trigger.appendChild(labelEl);
    trigger.appendChild(chevron);

    const parent = selectEl.parentNode;
    parent.insertBefore(wrap, selectEl);
    wrap.appendChild(selectEl);
    wrap.appendChild(trigger);

    selectEl.tabIndex = -1;
    selectEl.setAttribute('aria-hidden', 'true');
    selectEl.style.position = 'absolute';
    selectEl.style.inset = '0';
    selectEl.style.width = '100%';
    selectEl.style.height = '100%';
    selectEl.style.opacity = '0';
    selectEl.style.pointerEvents = 'none';
    selectEl.style.margin = '0';

    // Keep the custom trigger label synchronized when JS sets select.value programmatically.
    Object.defineProperty(selectEl, 'value', {
      configurable: true,
      get() {
        return VALUE_DESCRIPTOR.get.call(this);
      },
      set(val) {
        VALUE_DESCRIPTOR.set.call(this, val);
        syncSelectDisplay(this);
      },
    });

    instances.set(selectEl, { wrap, trigger, labelEl, chevron });

    trigger.addEventListener('click', () => {
      if (activeSelect === selectEl && portalEl && !portalEl.classList.contains('hidden')) {
        closeActive(false);
      } else {
        openForSelect(selectEl);
      }
    });

    trigger.addEventListener('keydown', (e) => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault();
        openForSelect(selectEl);
      }
    });

    selectEl.addEventListener('focus', () => {
      trigger.focus();
    });
    selectEl.addEventListener('change', () => syncSelectDisplay(selectEl));
    selectEl.addEventListener('input', () => syncSelectDisplay(selectEl));
    if (selectEl.form && selectEl.form.dataset.lsResetHook !== '1') {
      selectEl.form.dataset.lsResetHook = '1';
      selectEl.form.addEventListener('reset', () => {
        queueMicrotask(() => {
          selectEl.form.querySelectorAll('select').forEach((s) => syncSelectDisplay(s));
        });
      });
    }

    const optObserver = new MutationObserver(() => syncSelectDisplay(selectEl));
    optObserver.observe(selectEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'selected', 'class', 'hidden', 'style'],
    });
    instances.get(selectEl).observer = optObserver;

    syncSelectDisplay(selectEl);
  }

  function cleanupSelect(sel) {
    if (!sel || sel.isConnected) return;
    const meta = instances.get(sel);
    if (meta) {
      if (meta.observer) meta.observer.disconnect();
      instances.delete(sel);
      if (activeSelect === sel) {
        closeActive(false);
      }
    }
  }

  function cleanupRemoved(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'SELECT') {
      cleanupSelect(node);
      return;
    }
    if (typeof node.querySelectorAll === 'function') {
      node.querySelectorAll('select').forEach((sel) => cleanupSelect(sel));
    }
  }

  function enhanceAll(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    if (root.tagName === 'SELECT') {
      enhanceSelect(root);
      return;
    }
    root.querySelectorAll('select').forEach((sel) => enhanceSelect(sel));
  }

  function observeDom() {
    if (rootObserver || !document.body) return;
    rootObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'attributes' && m.target?.tagName === 'SELECT') {
          enhanceSelect(m.target);
          continue;
        }
        for (const node of m.removedNodes) {
          cleanupRemoved(node);
        }
        for (const node of m.addedNodes) {
          if (node.nodeType === 1) {
            enhanceAll(node);
          }
        }
      }
    });
    rootObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'style'],
    });
  }

  window.LiveSelect = {
    enhanceAll,
    enhanceSelect,
    refresh: () => enhanceAll(document),
    syncSelect: syncSelectDisplay,
    isOpen: () => Boolean(activeSelect && portalEl && !portalEl.classList.contains('hidden')),
    closeActive,
    init() {
      ensurePortal();
      if (portalEl && portalEl.dataset.tabBound !== '1') {
        portalEl.dataset.tabBound = '1';
        // Return focus to trigger right before browser Tab continues form navigation cleanly,
        // and mirror arrow/escape navigation when focus sits on the clear button or option rows.
        portalEl.addEventListener('keydown', (e) => {
          if (!activeSelect) return;
          if (e.key === 'Tab') {
            if (
              e.target === searchInputEl &&
              !e.shiftKey &&
              clearBtnEl &&
              !clearBtnEl.classList.contains('hidden')
            ) {
              return;
            }
            const meta = instances.get(activeSelect);
            closeActive(false);
            if (meta?.trigger && meta.trigger.offsetParent !== null) {
              meta.trigger.focus({ preventScroll: true });
            }
            return;
          }
          if (e.target !== searchInputEl) {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeActive(true);
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              searchInputEl.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, bubbles: true, cancelable: true }));
              e.preventDefault();
            }
          }
        });
      }
      enhanceAll(document);
      observeDom();
    },
  };
})();
