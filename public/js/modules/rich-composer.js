import { state } from './state.js';
import { byId, closeModal, openModal, readFilesIntoMediaSlot, refreshIcons, showToast } from './ui.js';
import { apiFetch } from './api.js';

const { escapeHtml } = window.GwUtils;

export const LOCATION_PRESETS_STORAGE_KEY = 'wa_gateway_location_presets_v1';

export const DEFAULT_LOCATION_PRESETS = [
  {
    id: 'preset-rsud-utama',
    name: 'RSUD Pariaman (Utama)',
    latitude: -0.6258,
    longitude: 100.1204,
    address: 'Jl. Prof. M. Yamin SH No. 5, Kampung Baru, Pariaman',
    builtin: true,
  },
  {
    id: 'preset-rsud-igd',
    name: 'IGD RSUD Pariaman',
    latitude: -0.6256,
    longitude: 100.1202,
    address: 'Pintu Masuk Instalasi Gawat Darurat (24 Jam), RSUD Pariaman',
    builtin: true,
  },
  {
    id: 'preset-rsud-poli',
    name: 'Gedung Poliklinik Rawat Jalan',
    latitude: -0.6261,
    longitude: 100.1206,
    address: 'Loket Pendaftaran & Poliklinik Spesialis, RSUD Pariaman',
    builtin: true,
  },
];

export const RICH_CONTENT_DEFS = [
  { value: 'text', altNoneValue: 'none', icon: 'message-square-text', label: 'Teks', hint: 'Pesan teks & variabel' },
  { value: 'url', icon: 'link-2', label: 'URL Media', hint: 'Gambar/PDF via tautan' },
  { value: 'file', icon: 'paperclip', label: 'Upload File', hint: 'Gambar, audio, video, PDF' },
  { value: 'location', icon: 'map-pin', label: 'Lokasi GPS', hint: 'Pin peta & GPS perangkat' },
  { value: 'poll', icon: 'bar-chart-3', label: 'Polling', hint: 'Jajak pendapat (wwebjs)', requiresWwebjs: true },
  { value: 'contact', icon: 'contact', label: 'Kontak', hint: 'Kartu nama vCard' },
  { value: 'event', icon: 'calendar-clock', label: 'Acara', hint: 'Undangan acara (wwebjs)', requiresWwebjs: true },
];

export function isRichNonTextMode(mode) {
  return ['location', 'poll', 'contact', 'event'].includes(String(mode || ''));
}

export function isMediaMode(mode) {
  return ['url', 'file'].includes(String(mode || ''));
}

function isValidCoordPair(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function roundCoord(n) {
  return Number(Number(n).toFixed(6));
}

export function parseLocationTextInput(rawText) {
  const input = String(rawText || '').trim();
  if (!input) return null;

  let decoded = input;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    decoded = input;
  }

  const patterns = [
    /@(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i,
    /[?&](?:q|ll|query|center|sll|destination)=(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i,
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/i,
    /#map=\d+\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/i,
    /[?&]mlat=(-?\d+(?:\.\d+)?)[^#]*?[?&]mlon=(-?\d+(?:\.\d+)?)/i,
    /^geo:(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i,
    /(-?\d{1,2}\.\d+)\s*[,\s]\s*(-?\d{1,3}\.\d+)/,
    /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/,
  ];

  for (const re of patterns) {
    const match = decoded.match(re) || input.match(re);
    if (!match) continue;
    const lat = Number(match[1]);
    const lng = Number(match[2]);
    if (isValidCoordPair(lat, lng)) {
      return { latitude: roundCoord(lat), longitude: roundCoord(lng) };
    }
  }
  return null;
}

export function buildExternalMapUrls(lat, lng) {
  const cleanLat = Number(lat);
  const cleanLng = Number(lng);
  if (!isValidCoordPair(cleanLat, cleanLng)) return null;
  return {
    osm: `https://www.openstreetmap.org/?mlat=${cleanLat}&mlon=${cleanLng}#map=17/${cleanLat}/${cleanLng}`,
    google: `https://www.google.com/maps/search/?api=1&query=${cleanLat},${cleanLng}`,
  };
}

export function loadLocationPresets() {
  try {
    const raw = localStorage.getItem(LOCATION_PRESETS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_LOCATION_PRESETS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_LOCATION_PRESETS];
    const custom = parsed.filter(
      (p) => p && !p.builtin && p.name && isValidCoordPair(Number(p.latitude), Number(p.longitude))
    );
    return [...DEFAULT_LOCATION_PRESETS, ...custom];
  } catch {
    return [...DEFAULT_LOCATION_PRESETS];
  }
}

function saveCustomLocationPreset({ name, latitude, longitude, address }) {
  const cleanName = String(name || '').trim();
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!cleanName || !isValidCoordPair(lat, lng)) return null;
  const presets = loadLocationPresets().filter((p) => !p.builtin);
  const newItem = {
    id: `custom-${Date.now()}`,
    name: cleanName.slice(0, 80),
    latitude: roundCoord(lat),
    longitude: roundCoord(lng),
    address: String(address || '').trim().slice(0, 200),
    builtin: false,
  };
  const next = [newItem, ...presets.filter((p) => p.name.toLowerCase() !== cleanName.toLowerCase())].slice(0, 12);
  try {
    localStorage.setItem(LOCATION_PRESETS_STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent('wa:location-presets-changed'));
  } catch {
    // Ignore quota error on restricted storage.
  }
  return newItem;
}

function deleteCustomLocationPreset(id) {
  const presets = loadLocationPresets().filter((p) => !p.builtin && p.id !== id);
  try {
    localStorage.setItem(LOCATION_PRESETS_STORAGE_KEY, JSON.stringify(presets));
    window.dispatchEvent(new CustomEvent('wa:location-presets-changed'));
  } catch {
    // Ignore storage error.
  }
}

export function renderLocationPresetsTray(trayEl, onPick) {
  if (!trayEl) return;
  const presets = loadLocationPresets();
  trayEl.innerHTML = presets
    .map(
      (p) => `
      <span class="inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        <button
          type="button"
          data-loc-preset-id="${escapeHtml(p.id)}"
          class="min-h-[36px] px-2.5 py-1 text-xs font-medium app-text-primary hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5 transition-colors"
          title="${escapeHtml(p.address || `${p.latitude}, ${p.longitude}`)}"
        >
          <i data-lucide="map-pin" class="w-3.5 h-3.5 text-[var(--brand-surface-text)] shrink-0" aria-hidden="true"></i>
          <span>${escapeHtml(p.name)}</span>
        </button>
        ${
          !p.builtin
            ? `<button type="button" data-loc-preset-del="${escapeHtml(p.id)}" aria-label="Hapus preset ${escapeHtml(p.name)}" class="min-h-[36px] px-2 text-xs text-[var(--danger-text)] hover:bg-[var(--danger-surface)] border-l border-[var(--border-subtle)]">&times;</button>`
            : ''
        }
      </span>
    `
    )
    .join('');
  refreshIcons();

  trayEl.onclick = (e) => {
    const delBtn = e.target.closest('button[data-loc-preset-del]');
    if (delBtn) {
      deleteCustomLocationPreset(delBtn.dataset.locPresetDel);
      showToast('Preset lokasi dihapus', 'info');
      return;
    }
    const pickBtn = e.target.closest('button[data-loc-preset-id]');
    if (!pickBtn) return;
    const picked = loadLocationPresets().find((x) => x.id === pickBtn.dataset.locPresetId);
    if (picked && typeof onPick === 'function') onPick(picked);
  };
}

export function bindLocationPickerGroup({
  latEl,
  lngEl,
  nameEl,
  addrEl,
  pasteInputEl,
  pasteBtnEl,
  gpsBtnEl,
  mapBtnEl,
  gpsStatusEl,
  presetTrayEl,
  savePresetBtnEl,
  openMapsLinkEl,
  onOpenMap,
  onUpdate,
}) {
  if (!latEl || !lngEl) return { syncExternalLinks: () => {} };

  const setStatus = (text, tone = 'muted') => {
    if (!gpsStatusEl) return;
    gpsStatusEl.textContent = text;
    gpsStatusEl.classList.remove(
      'hidden',
      'app-text-muted',
      'text-[var(--brand-surface-text)]',
      'text-[var(--amber-text)]',
      'text-[var(--danger-text)]'
    );
    if (!text) {
      gpsStatusEl.classList.add('hidden');
      return;
    }
    if (tone === 'ok') gpsStatusEl.classList.add('text-[var(--brand-surface-text)]');
    else if (tone === 'warn') gpsStatusEl.classList.add('text-[var(--amber-text)]');
    else if (tone === 'err') gpsStatusEl.classList.add('text-[var(--danger-text)]');
    else gpsStatusEl.classList.add('app-text-muted');
  };

  const syncExternalLinks = () => {
    const lat = Number(latEl.value);
    const lng = Number(lngEl.value);
    const hasCoords = latEl.value !== '' && lngEl.value !== '' && isValidCoordPair(lat, lng);
    const urls = hasCoords ? buildExternalMapUrls(lat, lng) : null;
    if (openMapsLinkEl) {
      if (urls) {
        openMapsLinkEl.href = urls.google;
        openMapsLinkEl.classList.remove('pointer-events-none', 'opacity-50');
      } else {
        openMapsLinkEl.removeAttribute('href');
        openMapsLinkEl.classList.add('pointer-events-none', 'opacity-50');
      }
    }
  };

  const applyParsedLocation = ({ latitude, longitude, name, address }, statusText, { overwriteText = false } = {}) => {
    latEl.value = String(latitude);
    lngEl.value = String(longitude);
    const allowOverwrite = overwriteText || Boolean(statusText?.startsWith('Preset'));
    if (name !== undefined && nameEl && (allowOverwrite || !nameEl.value.trim())) {
      nameEl.value = name;
    }
    if (address !== undefined && addrEl && (allowOverwrite || !addrEl.value.trim())) {
      addrEl.value = address;
    }
    syncExternalLinks();
    if (statusText) setStatus(statusText, 'ok');
    if (typeof onUpdate === 'function') onUpdate();
  };

  mapBtnEl?.addEventListener('click', () => {
    if (typeof onOpenMap !== 'function') return;
    onOpenMap({
      initialLat: latEl.value.trim(),
      initialLng: lngEl.value.trim(),
      initialName: nameEl?.value.trim() || '',
      initialAddress: addrEl?.value.trim() || '',
      onConfirm: (picked) => {
        applyParsedLocation(
          picked,
          `Titik peta diterapkan: ${picked.latitude}, ${picked.longitude}`,
          { overwriteText: true }
        );
      },
    });
  });

  const renderPresets = () => {
    renderLocationPresetsTray(presetTrayEl, (preset) => {
      applyParsedLocation(preset, `Preset "${preset.name}" diterapkan.`);
    });
  };
  renderPresets();
  window.addEventListener('wa:location-presets-changed', renderPresets);

  const tryApplyPaste = ({ showError = false } = {}) => {
    const raw = pasteInputEl?.value.trim() || '';
    if (!raw) return false;
    const coords = parseLocationTextInput(raw);
    if (!coords) {
      if (showError) {
        setStatus('Format tautan Maps/koordinat belum dikenali. Contoh: -0.6258, 100.1204', 'warn');
      }
      return false;
    }
    applyParsedLocation(coords, `Koordinat diekstrak: ${coords.latitude}, ${coords.longitude}`);
    if (pasteInputEl) pasteInputEl.value = '';
    return true;
  };

  pasteBtnEl?.addEventListener('click', () => tryApplyPaste({ showError: true }));
  pasteInputEl?.addEventListener('change', () => tryApplyPaste({ showError: false }));
  pasteInputEl?.addEventListener('paste', () => {
    setTimeout(() => tryApplyPaste({ showError: false }), 20);
  });

  savePresetBtnEl?.addEventListener('click', () => {
    const lat = Number(latEl.value);
    const lng = Number(lngEl.value);
    if (latEl.value === '' || lngEl.value === '' || !isValidCoordPair(lat, lng)) {
      return showToast('Isi Latitude dan Longitude yang valid terlebih dahulu.', 'warn');
    }
    const presetName = nameEl?.value.trim() || `Titik ${lat.toFixed(4)}, ${lng.toFixed(4)}`;
    saveCustomLocationPreset({
      name: presetName,
      latitude: lat,
      longitude: lng,
      address: addrEl?.value.trim() || '',
    });
    showToast(`Preset "${presetName}" disimpan untuk pemakaian cepat.`, 'success');
  });

  gpsBtnEl?.addEventListener('click', () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setStatus('Browser tidak mendukung API Geolocation. Gunakan tautan Maps atau Preset.', 'err');
      return showToast('Browser tidak mendukung GPS perangkat.', 'warn');
    }
    if (window.isSecureContext === false) {
      setStatus(
        'Sensor GPS diblokir browser karena akses non-HTTPS (IP LAN). Gunakan HTTPS/localhost atau tempel link Google Maps / pilih Preset.',
        'warn'
      );
      return showToast('Sensor GPS butuh HTTPS atau localhost. Tempel link Google Maps sebagai alternatif.', 'warn');
    }

    const origHtml = gpsBtnEl.innerHTML;
    gpsBtnEl.disabled = true;
    const spanEl = gpsBtnEl.querySelector('span');
    if (spanEl) spanEl.textContent = 'Mengambil GPS...';
    setStatus('Meminta izin dan koordinat GPS perangkat...', 'muted');

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        gpsBtnEl.disabled = false;
        gpsBtnEl.innerHTML = origHtml;
        refreshIcons();
        const lat = roundCoord(pos.coords.latitude);
        const lng = roundCoord(pos.coords.longitude);
        const acc = Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null;
        applyParsedLocation(
          { latitude: lat, longitude: lng },
          `GPS perangkat terkunci${acc !== null ? ` (akurasi +- ${acc} m)` : ''}`
        );
        showToast('Koordinat GPS perangkat berhasil diambil.', 'success');
      },
      (err) => {
        gpsBtnEl.disabled = false;
        gpsBtnEl.innerHTML = origHtml;
        refreshIcons();
        let reason = 'Gagal mengambil lokasi GPS.';
        if (err?.code === 1) {
          reason = 'Izin lokasi ditolak browser. Aktifkan izin Location atau tempel tautan Google Maps.';
        } else if (err?.code === 2) {
          reason = 'Sinyal lokasi/GPS tidak tersedia saat ini. Tempel tautan Google Maps atau gunakan Preset.';
        } else if (err?.code === 3) {
          reason = 'Pengambilan GPS melebihi batas waktu. Coba lagi atau tempel tautan Google Maps.';
        }
        setStatus(reason, 'err');
        showToast(reason, 'warn');
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  });

  [latEl, lngEl, nameEl, addrEl].forEach((el) => {
    el?.addEventListener('input', () => {
      syncExternalLinks();
      if (typeof onUpdate === 'function') onUpdate();
    });
  });

  syncExternalLinks();
  return { syncExternalLinks };
}

export function bindPollBuilder({ textareaEl, builderEl, onUpdate }) {
  if (!textareaEl || !builderEl) return { syncFromTextarea: () => {} };

  const readLines = () => {
    const rawLines = String(textareaEl.value || '')
      .split(/\r?\n/)
      .map((x) => x.replace(/[\r\n]+/g, ''));
    const trimmedNonEmpty = rawLines.map((x) => x.trim()).filter(Boolean);
    if (trimmedNonEmpty.length >= 2) return trimmedNonEmpty.slice(0, 12);
    if (trimmedNonEmpty.length === 1) return [trimmedNonEmpty[0], ''];
    return ['', ''];
  };

  let rows = readLines();

  const writeTextarea = () => {
    const clean = rows.map((r) => r.trim()).filter(Boolean);
    textareaEl.value = clean.join('\n');
    if (typeof onUpdate === 'function') onUpdate();
  };

  const renderRows = () => {
    const filledCount = rows.map((r) => r.trim()).filter(Boolean).length;
    const seen = new Set();
    let hasDuplicate = false;
    rows.forEach((r) => {
      const k = r.trim().toLowerCase();
      if (!k) return;
      if (seen.has(k)) hasDuplicate = true;
      seen.add(k);
    });

    builderEl.innerHTML = `
      <div class="space-y-2">
        ${rows
          .map(
            (val, idx) => `
          <div class="flex items-center gap-1.5">
            <span class="w-5 text-center font-mono text-[11px] app-text-muted shrink-0">${idx + 1}.</span>
            <input
              type="text"
              maxlength="100"
              data-poll-opt-input="${idx}"
              value="${escapeHtml(val)}"
              placeholder="Opsi pilihan ${idx + 1}"
              class="app-input text-xs flex-1"
            />
            <button
              type="button"
              data-poll-opt-up="${idx}"
              aria-label="Naikkan opsi ${idx + 1}"
              ${idx === 0 ? 'disabled' : ''}
              class="app-btn app-btn-xs app-btn-secondary shrink-0 min-h-[38px] px-2"
              title="Naikkan opsi"
            >&uarr;</button>
            <button
              type="button"
              data-poll-opt-down="${idx}"
              aria-label="Turunkan opsi ${idx + 1}"
              ${idx === rows.length - 1 ? 'disabled' : ''}
              class="app-btn app-btn-xs app-btn-secondary shrink-0 min-h-[38px] px-2"
              title="Turunkan opsi"
            >&darr;</button>
            <button
              type="button"
              data-poll-opt-remove="${idx}"
              aria-label="Hapus opsi ${idx + 1}"
              ${rows.length <= 2 ? 'disabled' : ''}
              class="app-btn app-btn-xs app-btn-secondary shrink-0 min-h-[38px]"
            >
              <i data-lucide="trash-2" class="w-3.5 h-3.5 text-[var(--danger-text)] shrink-0" aria-hidden="true"></i>
            </button>
          </div>
        `
          )
          .join('')}
        <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
          <button
            type="button"
            data-poll-opt-add="1"
            ${rows.length >= 12 ? 'disabled' : ''}
            class="app-btn app-btn-xs app-btn-secondary"
          >
            <i data-lucide="plus" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>Tambah Opsi (${rows.length}/12)</span>
          </button>
          <span class="font-mono text-[11px] ${hasDuplicate ? 'text-[var(--amber-text)] font-semibold' : 'app-text-muted'}">
            ${hasDuplicate ? 'Ada opsi duplikat (akan digabung saat kirim)' : `${filledCount} opsi aktif (min. 2)`}
          </span>
        </div>
      </div>
    `;
    refreshIcons();
  };

  builderEl.addEventListener('input', (e) => {
    const input = e.target.closest('input[data-poll-opt-input]');
    if (!input) return;
    const idx = Number(input.dataset.pollOptInput);
    if (!Number.isFinite(idx) || idx < 0 || idx >= rows.length) return;
    rows[idx] = input.value;
    writeTextarea();
    const countSpan = builderEl.querySelector('span.font-mono:last-child');
    if (countSpan) {
      const filled = rows.map((r) => r.trim()).filter(Boolean);
      const unique = new Set(filled.map((x) => x.toLowerCase()));
      const dup = unique.size < filled.length;
      countSpan.className = `font-mono text-[11px] ${dup ? 'text-[var(--amber-text)] font-semibold' : 'app-text-muted'}`;
      countSpan.textContent = dup
        ? 'Ada opsi duplikat (akan digabung saat kirim)'
        : `${filled.length} opsi aktif (min. 2)`;
    }
  });

  builderEl.addEventListener('click', (e) => {
    const addBtn = e.target.closest('button[data-poll-opt-add]');
    if (addBtn) {
      if (rows.length < 12) {
        rows.push('');
        renderRows();
        const lastInput = builderEl.querySelector(`input[data-poll-opt-input="${rows.length - 1}"]`);
        lastInput?.focus();
      }
      return;
    }
    const upBtn = e.target.closest('button[data-poll-opt-up]');
    if (upBtn) {
      const idx = Number(upBtn.dataset.pollOptUp);
      if (idx > 0 && idx < rows.length) {
        [rows[idx - 1], rows[idx]] = [rows[idx], rows[idx - 1]];
        writeTextarea();
        renderRows();
      }
      return;
    }
    const downBtn = e.target.closest('button[data-poll-opt-down]');
    if (downBtn) {
      const idx = Number(downBtn.dataset.pollOptDown);
      if (idx >= 0 && idx < rows.length - 1) {
        [rows[idx], rows[idx + 1]] = [rows[idx + 1], rows[idx]];
        writeTextarea();
        renderRows();
      }
      return;
    }
    const rmBtn = e.target.closest('button[data-poll-opt-remove]');
    if (rmBtn) {
      const idx = Number(rmBtn.dataset.pollOptRemove);
      if (rows.length > 2 && Number.isFinite(idx)) {
        rows.splice(idx, 1);
        writeTextarea();
        renderRows();
      }
    }
  });

  const syncFromTextarea = () => {
    rows = readLines();
    renderRows();
  };

  textareaEl.classList.add('sr-only');
  textareaEl.tabIndex = -1;
  renderRows();
  return { syncFromTextarea };
}

function toLocalDatetimeValue(dt) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function bindEventQuickHelpers({ startEl, endEl, containerEl, onUpdate }) {
  if (!startEl || !containerEl) return;
  containerEl.addEventListener('click', (e) => {
    const startPresetBtn = e.target.closest('button[data-event-start-preset]');
    if (startPresetBtn) {
      const now = new Date();
      const preset = startPresetBtn.dataset.eventStartPreset;
      if (preset === 'today_1h') {
        now.setMinutes(0, 0, 0);
        now.setHours(now.getHours() + 1);
      } else if (preset === 'tomorrow_9') {
        now.setDate(now.getDate() + 1);
        now.setHours(9, 0, 0, 0);
      }
      startEl.value = toLocalDatetimeValue(now);
      if (typeof onUpdate === 'function') onUpdate();
      return;
    }

    const durBtn = e.target.closest('button[data-event-duration-min]');
    if (durBtn && endEl) {
      const mins = Number(durBtn.dataset.eventDurationMin || 60);
      const base = startEl.value ? new Date(startEl.value) : new Date();
      if (Number.isNaN(base.getTime())) return;
      if (!startEl.value) {
        base.setMinutes(0, 0, 0);
        startEl.value = toLocalDatetimeValue(base);
      }
      const endDt = new Date(base.getTime() + mins * 60000);
      endEl.value = toLocalDatetimeValue(endDt);
      if (typeof onUpdate === 'function') onUpdate();
    }
  });
}

export function inferMediaKinds({ mode, urlsText = '', uploadedFiles = [], urlMetaMap = null } = {}) {
  const result = {
    count: 0,
    hasImage: false,
    hasAudio: false,
    hasVideo: false,
    hasDocOrUnknown: false,
  };

  if (mode === 'file') {
    const files = Array.isArray(uploadedFiles) ? uploadedFiles : [];
    result.count = files.length;
    files.forEach((f) => {
      const mime = String(f?.mimetype || '').toLowerCase();
      if (mime.startsWith('image/')) result.hasImage = true;
      else if (mime.startsWith('audio/')) result.hasAudio = true;
      else if (mime.startsWith('video/')) result.hasVideo = true;
      else result.hasDocOrUnknown = true;
    });
    return result;
  }

  if (mode === 'url') {
    const urls = String(urlsText || '')
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);
    result.count = urls.length;
    urls.forEach((u) => {
      const meta = urlMetaMap instanceof Map ? urlMetaMap.get(u) : null;
      const probedKind = meta?.mediaKind || '';
      if (probedKind === 'image') {
        result.hasImage = true;
        return;
      }
      if (probedKind === 'audio') {
        result.hasAudio = true;
        return;
      }
      if (probedKind === 'video') {
        result.hasVideo = true;
        return;
      }
      if (probedKind === 'document') {
        result.hasDocOrUnknown = true;
        return;
      }
      const cleanPath = u.split('?')[0].toLowerCase();
      if (/\.(png|jpe?g|webp|gif|bmp)$/.test(cleanPath)) result.hasImage = true;
      else if (/\.(ogg|opus|mp3|wav|m4a|aac)$/.test(cleanPath)) result.hasAudio = true;
      else if (/\.(mp4|mov|webm|mkv|avi)$/.test(cleanPath)) result.hasVideo = true;
      else result.hasDocOrUnknown = true;
    });
    return result;
  }

  return result;
}

export function syncContextualMediaFlags({ flagsWrapEl, mode, urlsText = '', uploadedFiles = [], urlMetaMap = null, checks = {} } = {}) {
  if (!flagsWrapEl) return;
  const mediaActive = isMediaMode(mode);
  flagsWrapEl.classList.toggle('hidden', !mediaActive);
  if (!mediaActive) return;

  const kinds = inferMediaKinds({ mode, urlsText, uploadedFiles, urlMetaMap });
  const hasKnownSelection = kinds.count > 0;

  const showRules = {
    doc: true,
    sticker: !hasKnownSelection || kinds.hasImage || (mode === 'url' && kinds.hasDocOrUnknown),
    voice: !hasKnownSelection || kinds.hasAudio || (mode === 'url' && kinds.hasDocOrUnknown),
    hd: !hasKnownSelection || kinds.hasImage || kinds.hasVideo || (mode === 'url' && kinds.hasDocOrUnknown),
    viewOnce: !hasKnownSelection || kinds.hasImage || kinds.hasVideo || (mode === 'url' && kinds.hasDocOrUnknown),
    gif: !hasKnownSelection || kinds.hasVideo || (mode === 'url' && kinds.hasDocOrUnknown),
  };

  Object.entries(checks).forEach(([key, inputEl]) => {
    if (!inputEl) return;
    const allowed = showRules[key] !== false;
    const labelEl = inputEl.closest('label');
    if (labelEl) {
      labelEl.classList.toggle('hidden', !allowed);
    }
    if (!allowed && inputEl.checked) {
      inputEl.checked = false;
    }
  });
}

export function renderContentTypePillTray(trayEl, selectEl, { includeContact = true, driverType = 'wwebjs' } = {}) {
  if (!trayEl || !selectEl) return;
  const noneOptionValue = Array.from(selectEl.options).some((o) => o.value === 'none') ? 'none' : 'text';
  const currentVal = selectEl.value || noneOptionValue;
  const isCloud = driverType === 'cloud_api';

  const visibleDefs = RICH_CONTENT_DEFS.filter((def) => {
    if (!includeContact && def.value === 'contact') return false;
    const targetVal = def.value === 'text' ? noneOptionValue : def.value;
    return Array.from(selectEl.options).some((o) => o.value === targetVal);
  });

  trayEl.setAttribute('role', 'radiogroup');
  trayEl.innerHTML = visibleDefs
    .map((def) => {
      const optVal = def.value === 'text' ? noneOptionValue : def.value;
      const isSelected = currentVal === optVal;
      const unsupportedOnCloud = isCloud && def.requiresWwebjs;
      return `
        <button
          type="button"
          data-content-pill-val="${escapeHtml(optVal)}"
          role="radio"
          aria-checked="${isSelected ? 'true' : 'false'}"
          ${unsupportedOnCloud ? 'disabled title="Tidak didukung oleh akun Meta WhatsApp Cloud API"' : ''}
          class="app-content-type-pill ${isSelected ? 'is-active' : ''} ${unsupportedOnCloud ? 'opacity-50 cursor-not-allowed' : ''}"
        >
          <i data-lucide="${escapeHtml(def.icon)}" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
          <span>${escapeHtml(def.label)}</span>
        </button>
      `;
    })
    .join('');
  refreshIcons();

  if (!trayEl.dataset.boundPillClick) {
    trayEl.dataset.boundPillClick = '1';
    trayEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-content-pill-val]');
      if (!btn || btn.disabled) return;
      const nextVal = btn.dataset.contentPillVal;
      if (selectEl.value !== nextVal) {
        selectEl.value = nextVal;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  }
}

export function syncComposerMode({
  mode,
  composerWrapEl,
  labelEl,
  bodyEl,
  hintEl,
  flagsWrapEl,
  locationBoxEl,
  pollBoxEl,
  contactBoxEl,
  eventBoxEl,
  pillTrayEl,
  selectEl,
  includeContact = true,
  sessionDriverType = 'wwebjs',
  driverWarnEl = null,
  requireTextOnTextMode = false,
  urlsText = '',
  uploadedFiles = [],
  urlMetaMap = null,
  checks = {},
  defaultLabelHtml = 'Isi Pesan',
  defaultPlaceholder = 'Tulis pesan Anda...',
  captionPlaceholder = 'Tulis caption media (opsional)...',
  onAfterSync,
}) {
  const nonText = isRichNonTextMode(mode);
  const mediaMode = isMediaMode(mode);
  const isCloud = sessionDriverType === 'cloud_api';

  if (pillTrayEl && selectEl) {
    renderContentTypePillTray(pillTrayEl, selectEl, {
      includeContact,
      driverType: sessionDriverType,
    });
  }

  if (driverWarnEl) {
    const showWarn = isCloud && (mode === 'poll' || mode === 'event');
    driverWarnEl.classList.toggle('hidden', !showWarn);
  }

  if (composerWrapEl) {
    composerWrapEl.classList.toggle('hidden', nonText);
  }
  if (bodyEl) {
    bodyEl.disabled = nonText;
    if (requireTextOnTextMode) {
      if (mode === 'text' || mode === 'none') bodyEl.setAttribute('required', 'required');
      else bodyEl.removeAttribute('required');
    } else {
      bodyEl.removeAttribute('required');
    }
    bodyEl.placeholder = mediaMode ? captionPlaceholder : defaultPlaceholder;
    bodyEl.__richEditor?.syncStateAttributes();
  }
  if (labelEl) {
    if (mediaMode) {
      labelEl.textContent = 'Caption Media (opsional)';
    } else {
      labelEl.innerHTML = defaultLabelHtml;
    }
  }
  if (hintEl) {
    hintEl.classList.toggle('hidden', !nonText);
  }

  locationBoxEl?.classList.toggle('hidden', mode !== 'location');
  pollBoxEl?.classList.toggle('hidden', mode !== 'poll');
  contactBoxEl?.classList.toggle('hidden', mode !== 'contact');
  eventBoxEl?.classList.toggle('hidden', mode !== 'event');

  syncContextualMediaFlags({
    flagsWrapEl,
    mode,
    urlsText,
    uploadedFiles,
    urlMetaMap,
    checks,
  });

  if (typeof onAfterSync === 'function') onAfterSync();
}

export function renderRichPreviewCardHtml({
  mode,
  location = {},
  poll = {},
  contact = {},
  event = {},
  mediaItems = [],
  mediaUrls = [],
} = {}) {
  if (mode === 'location') {
    const latStr = String(location.latitude ?? '').trim();
    const lngStr = String(location.longitude ?? '').trim();
    const hasCoords = latStr !== '' && lngStr !== '' && isValidCoordPair(Number(latStr), Number(lngStr));
    const title = location.name || (hasCoords ? 'Pin Lokasi GPS' : 'Lokasi Peta (GPS)');
    const addr = location.address || (hasCoords ? `${latStr}, ${lngStr}` : 'Koordinat belum diisi');
    return `
      <div class="rounded-xl overflow-hidden border border-black/15 bg-black/10 space-y-1.5">
        <div class="h-20 bg-gradient-to-br from-emerald-900/35 via-teal-800/30 to-sky-900/30 relative flex items-center justify-center">
          <div class="flex flex-col items-center gap-0.5">
            <i data-lucide="map-pin" class="w-6 h-6 text-rose-300" aria-hidden="true"></i>
            <span class="font-mono text-[11px] bg-black/35 px-2 py-0.5 rounded-full">
              ${escapeHtml(hasCoords ? `${latStr}, ${lngStr}` : 'Menunggu GPS/koordinat')}
            </span>
          </div>
        </div>
        <div class="px-2.5 pb-2 space-y-0.5">
          <p class="font-bold text-xs truncate">${escapeHtml(title)}</p>
          <p class="text-[11px] opacity-85 line-clamp-2">${escapeHtml(addr)}</p>
        </div>
      </div>
    `;
  }

  if (mode === 'poll') {
    const title = poll.title || 'Pertanyaan Jajak Pendapat';
    const opts = Array.isArray(poll.options) && poll.options.length > 0 ? poll.options : ['Opsi 1', 'Opsi 2'];
    const multi = Boolean(poll.allowMultipleAnswers);
    return `
      <div class="rounded-xl border border-black/15 bg-black/10 p-2.5 space-y-2">
        <div class="flex items-start justify-between gap-2">
          <p class="font-bold text-xs">${escapeHtml(title)}</p>
          <span class="font-mono text-[11px] opacity-80 shrink-0">${multi ? 'Multi-pilih' : 'Pilih 1'}</span>
        </div>
        <div class="space-y-1">
          ${opts
            .slice(0, 6)
            .map(
              (o) => `
            <div class="flex items-center gap-2 text-[11px] bg-black/10 rounded-lg px-2 py-1">
              <span class="w-3.5 h-3.5 ${multi ? 'rounded' : 'rounded-full'} border border-current opacity-75 shrink-0"></span>
              <span class="truncate">${escapeHtml(o)}</span>
            </div>
          `
            )
            .join('')}
          ${opts.length > 6 ? `<p class="text-[11px] opacity-80">+${opts.length - 6} opsi lainnya</p>` : ''}
        </div>
      </div>
    `;
  }

  if (mode === 'contact') {
    const vName = contact.name || 'Nama Kontak vCard';
    const vPhone = contact.phone || '62812...';
    const sub = [contact.org, contact.title].filter(Boolean).join(' - ') || vPhone;
    const initials = escapeHtml(vName.slice(0, 2).toUpperCase());
    return `
      <div class="rounded-xl border border-black/15 bg-black/10 p-2.5 space-y-2">
        <div class="flex items-center gap-2.5">
          <span class="w-9 h-9 rounded-full bg-black/20 flex items-center justify-center font-bold text-xs shrink-0">${initials}</span>
          <div class="min-w-0 flex-1">
            <p class="font-bold text-xs truncate">${escapeHtml(vName)}</p>
            <p class="font-mono text-[11px] opacity-85 truncate">${escapeHtml(sub)}</p>
          </div>
        </div>
        <div class="border-t border-black/15 pt-1.5 text-center text-[11px] font-semibold opacity-90">
          Kirim Pesan | Simpan Kontak
        </div>
      </div>
    `;
  }

  if (mode === 'event') {
    const evName = event.name || 'Acara Terjadwal WhatsApp';
    const evLoc = event.location || 'Lokasi belum diisi';
    const startLabel = event.startTime ? event.startTime.replace('T', ' ') : 'Waktu belum dipilih';
    const callBadge =
      event.callType === 'video' ? 'Video Call WA' : event.callType === 'voice' ? 'Voice Call WA' : '';
    return `
      <div class="rounded-xl border border-black/15 bg-black/10 p-2.5 space-y-1.5">
        <div class="flex items-start gap-2">
          <span class="w-8 h-8 rounded-lg bg-black/20 flex items-center justify-center shrink-0">
            <i data-lucide="calendar-clock" class="w-4 h-4" aria-hidden="true"></i>
          </span>
          <div class="min-w-0 flex-1">
            <p class="font-bold text-xs truncate">${escapeHtml(evName)}</p>
            <p class="font-mono text-[11px] opacity-85 truncate">${escapeHtml(startLabel)} WIB</p>
            <p class="text-[11px] opacity-85 truncate">${escapeHtml(evLoc)}</p>
          </div>
        </div>
        ${callBadge ? `<p class="font-mono text-[11px] bg-black/15 rounded px-2 py-0.5 inline-block">${escapeHtml(callBadge)}</p>` : ''}
      </div>
    `;
  }

  if (mode === 'file' && mediaItems.length > 0) {
    const first = mediaItems[0];
    const mime = String(first?.mimetype || '');
    if (mime.startsWith('image/') && first.previewDataUrl) {
      return `
        <div class="rounded-xl overflow-hidden border border-black/15 bg-black/10">
          <img src="${escapeHtml(first.previewDataUrl)}" alt="Pratinjau gambar" class="max-h-40 w-full object-cover" />
          ${mediaItems.length > 1 ? `<p class="px-2.5 py-1 font-mono text-[11px]">+${mediaItems.length - 1} file lainnya</p>` : ''}
        </div>
      `;
    }
    const kindIcon = mime.startsWith('audio/') ? 'mic' : mime.startsWith('video/') ? 'film' : 'file-text';
    return `
      <div class="rounded-xl border border-black/15 bg-black/10 px-2.5 py-2 flex items-center gap-2 text-xs">
        <i data-lucide="${kindIcon}" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <span class="font-mono text-[11px] truncate flex-1">${escapeHtml(first.filename || 'Lampiran')}${mediaItems.length > 1 ? ` (+${mediaItems.length - 1})` : ''}</span>
      </div>
    `;
  }

  if (mode === 'url' && mediaUrls.length > 0) {
    return `
      <div class="rounded-xl border border-black/15 bg-black/10 px-2.5 py-2 flex items-center gap-2 text-xs">
        <i data-lucide="link-2" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <span class="font-mono text-[11px] truncate flex-1">${escapeHtml(mediaUrls[0])}${mediaUrls.length > 1 ? ` (+${mediaUrls.length - 1})` : ''}</span>
      </div>
    `;
  }

  return '';
}

let activeVcardPickerCallback = null;
let vcardPickerBound = false;
let vcardPickerContactsCache = [];

function renderVcardPickerContacts(query = '') {
  const listEl = byId('vcardPickerList');
  if (!listEl) return;
  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? vcardPickerContactsCache.filter((c) =>
        `${c.name || ''} ${c.phone_number || ''} ${c.notes || ''}`.toLowerCase().includes(q)
      )
    : vcardPickerContactsCache;

  if (filtered.length === 0) {
    listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Tidak ada kontak cocok pada akun ini.</p>';
    return;
  }

  listEl.innerHTML = filtered
    .map(
      (c, idx) => `
      <button
        type="button"
        data-pick-vcard-idx="${idx}"
        data-pick-vcard-name="${escapeHtml(c.name || c.phone_number)}"
        data-pick-vcard-phone="${escapeHtml(c.phone_number)}"
        data-pick-vcard-org="${escapeHtml(c.notes || '')}"
        class="w-full min-h-[44px] text-left rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-control)] hover:bg-[var(--bg-subtle)] p-2.5 flex items-center justify-between gap-2 transition-colors"
      >
        <div class="min-w-0">
          <p class="font-semibold app-text-primary truncate">${escapeHtml(c.name || c.phone_number)}</p>
          <p class="font-mono text-[11px] app-text-muted truncate">${escapeHtml(c.phone_number)}${c.notes ? ` | ${escapeHtml(c.notes)}` : ''}</p>
        </div>
        <span class="app-badge app-badge-emerald text-xs shrink-0">Pilih</span>
      </button>
    `
    )
    .join('');
}

export async function openVcardContactPicker({ sessionId, onSelect }) {
  const sid = String(sessionId || '').trim();
  if (!sid) {
    showToast('Pilih akun pengirim terlebih dahulu.', 'warn');
    return;
  }
  activeVcardPickerCallback = typeof onSelect === 'function' ? onSelect : null;
  const listEl = byId('vcardPickerList');
  const searchEl = byId('vcardPickerSearchInput');
  if (searchEl) searchEl.value = '';
  if (listEl) listEl.innerHTML = '<p class="text-xs app-text-muted py-4 text-center">Memuat buku kontak akun...</p>';

  if (!vcardPickerBound) {
    vcardPickerBound = true;
    searchEl?.addEventListener('input', () => renderVcardPickerContacts(searchEl.value));
    listEl?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-pick-vcard-idx]');
      if (!btn) return;
      const picked = {
        name: btn.dataset.pickVcardName || '',
        phone: btn.dataset.pickVcardPhone || '',
        org: btn.dataset.pickVcardOrg || '',
      };
      closeModal('vcardPickerModal');
      if (activeVcardPickerCallback) activeVcardPickerCallback(picked);
    });
  }

  openModal('vcardPickerModal');
  try {
    const res = await apiFetch(`/api/sessions/${encodeURIComponent(sid)}/contacts?optedOut=false&limit=100`);
    vcardPickerContactsCache = Array.isArray(res.data) ? res.data : [];
    renderVcardPickerContacts('');
  } catch (err) {
    if (listEl) {
      listEl.innerHTML = `<p class="text-xs text-[var(--danger-text)] py-4 text-center">Gagal memuat kontak: ${escapeHtml(err.message)}</p>`;
    }
  }
}

export const POLL_PRESETS = [
  {
    id: 'poll-kepuasan',
    label: 'Survei Kepuasan',
    title: 'Bagaimana penilaian Anda terhadap layanan RSUD Pariaman hari ini?',
    options: ['Sangat Puas', 'Puas', 'Cukup', 'Perlu Perbaikan'],
    multi: false,
  },
  {
    id: 'poll-kehadiran',
    label: 'Konfirmasi Hadir',
    title: 'Konfirmasi kehadiran jadwal kontrol Anda:',
    options: ['Hadir sesuai jadwal', 'Minta jadwalkan ulang', 'Berhalangan hadir'],
    multi: false,
  },
  {
    id: 'poll-sesi-poli',
    label: 'Pilih Jam Layanan',
    title: 'Pilih waktu pelayanan yang Anda pilih:',
    options: ['Pagi (08:00 - 11:00 WIB)', 'Siang (13:00 - 15:00 WIB)'],
    multi: false,
  },
];

export function bindPollPresetTray({ trayEl, titleEl, textareaEl, multiCheckEl, countEl, pollCtrl, onUpdate }) {
  if (titleEl && countEl) {
    const syncTitleCount = () => {
      countEl.textContent = `${titleEl.value.length}/255`;
    };
    titleEl.addEventListener('input', syncTitleCount);
    syncTitleCount();
  }
  if (!trayEl || !titleEl || !textareaEl) return;
  trayEl.innerHTML = POLL_PRESETS.map(
    (p) => `
      <button type="button" data-poll-preset="${escapeHtml(p.id)}" class="app-btn app-btn-xs app-btn-secondary">
        <i data-lucide="sparkles" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
        <span>${escapeHtml(p.label)}</span>
      </button>
    `
  ).join('');
  refreshIcons();

  trayEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-poll-preset]');
    if (!btn) return;
    const preset = POLL_PRESETS.find((x) => x.id === btn.dataset.pollPreset);
    if (!preset) return;
    titleEl.value = preset.title;
    textareaEl.value = preset.options.join('\n');
    if (multiCheckEl) multiCheckEl.checked = Boolean(preset.multi);
    if (countEl) countEl.textContent = `${titleEl.value.length}/255`;
    pollCtrl?.syncFromTextarea();
    if (typeof onUpdate === 'function') onUpdate();
  });
}

export const CONTACT_PRESETS_STORAGE_KEY = 'wa_gateway_contact_presets_v1';

export const DEFAULT_CONTACT_PRESETS = [
  {
    id: 'cpreset-igd',
    name: 'IGD RSUD Pariaman (24 Jam)',
    phone: '628116600118',
    org: 'Instalasi Gawat Darurat RSUD Pariaman',
    email: '',
    builtin: true,
  },
  {
    id: 'cpreset-cs',
    name: 'Pusat Informasi & Pendaftaran',
    phone: '628116600222',
    org: 'Layanan Pelanggan RSUD Pariaman',
    email: '',
    builtin: true,
  },
];

export function loadContactPresets() {
  try {
    const raw = localStorage.getItem(CONTACT_PRESETS_STORAGE_KEY);
    if (!raw) return [...DEFAULT_CONTACT_PRESETS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_CONTACT_PRESETS];
    const custom = parsed.filter((c) => c && !c.builtin && c.name && c.phone);
    return [...DEFAULT_CONTACT_PRESETS, ...custom];
  } catch {
    return [...DEFAULT_CONTACT_PRESETS];
  }
}

function saveCustomContactPresetItem({ name, phone, org = '', email = '' }) {
  const cleanName = String(name || '').trim();
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  if (!cleanName || cleanPhone.length < 5) return null;
  const custom = loadContactPresets().filter((c) => !c.builtin);
  const item = {
    id: `ccustom-${Date.now()}`,
    name: cleanName.slice(0, 80),
    phone: cleanPhone.startsWith('0') ? `62${cleanPhone.slice(1)}` : cleanPhone,
    org: String(org || '').trim().slice(0, 100),
    email: String(email || '').trim().slice(0, 100),
    builtin: false,
  };
  const next = [item, ...custom.filter((c) => c.name.toLowerCase() !== cleanName.toLowerCase())].slice(0, 10);
  try {
    localStorage.setItem(CONTACT_PRESETS_STORAGE_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent('wa:contact-presets-changed'));
  } catch {}
  return item;
}

export function bindContactPresetTray({ trayEl, saveBtnEl, nameEl, phoneEl, orgEl, emailEl, onUpdate }) {
  if (!trayEl) return;
  const render = () => {
    const list = loadContactPresets();
    trayEl.innerHTML = list
      .map(
        (c) => `
      <span class="inline-flex items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        <button type="button" data-vcard-preset-id="${escapeHtml(c.id)}" class="min-h-[34px] px-2.5 py-1 text-xs font-medium app-text-primary hover:bg-[var(--bg-hover)] inline-flex items-center gap-1.5">
          <i data-lucide="user-round" class="w-3.5 h-3.5 text-[var(--brand-surface-text)] shrink-0" aria-hidden="true"></i>
          <span>${escapeHtml(c.name)}</span>
        </button>
        ${
          !c.builtin
            ? `<button type="button" data-vcard-preset-del="${escapeHtml(c.id)}" aria-label="Hapus preset ${escapeHtml(c.name)}" class="min-h-[34px] px-2 text-xs text-[var(--danger-text)] hover:bg-[var(--danger-surface)] border-l border-[var(--border-subtle)]">&times;</button>`
            : ''
        }
      </span>
    `
      )
      .join('');
    refreshIcons();
  };
  render();
  window.addEventListener('wa:contact-presets-changed', render);

  trayEl.addEventListener('click', (e) => {
    const delBtn = e.target.closest('button[data-vcard-preset-del]');
    if (delBtn) {
      const next = loadContactPresets().filter((c) => !c.builtin && c.id !== delBtn.dataset.vcardPresetDel);
      try {
        localStorage.setItem(CONTACT_PRESETS_STORAGE_KEY, JSON.stringify(next));
        window.dispatchEvent(new CustomEvent('wa:contact-presets-changed'));
      } catch {}
      showToast('Preset kontak dihapus', 'info');
      return;
    }
    const pickBtn = e.target.closest('button[data-vcard-preset-id]');
    if (!pickBtn) return;
    const picked = loadContactPresets().find((c) => c.id === pickBtn.dataset.vcardPresetId);
    if (!picked) return;
    if (nameEl) nameEl.value = picked.name || '';
    if (phoneEl) phoneEl.value = picked.phone || '';
    if (orgEl) orgEl.value = picked.org || '';
    if (emailEl) emailEl.value = picked.email || '';
    if (typeof onUpdate === 'function') onUpdate();
  });

  saveBtnEl?.addEventListener('click', () => {
    const name = nameEl?.value.trim() || '';
    const phone = phoneEl?.value.trim() || '';
    const saved = saveCustomContactPresetItem({
      name,
      phone,
      org: orgEl?.value.trim() || '',
      email: emailEl?.value.trim() || '',
    });
    if (!saved) {
      return showToast('Isi nama tampilan dan nomor kontak valid dahulu untuk disimpan.', 'warn');
    }
    showToast(`Preset kontak "${saved.name}" disimpan.`, 'success');
  });
}

export function bindWaFormatToolbar({ toolbarEl, textareaEl }) {
  if (!toolbarEl || !textareaEl) return;
  if (toolbarEl.dataset.rteManaged === '1') return;
  toolbarEl.addEventListener('click', (e) => {
    if (toolbarEl.dataset.rteManaged === '1') return;
    const btn = e.target.closest('button[data-wa-fmt]');
    if (!btn || textareaEl.disabled) return;
    const fmt = btn.dataset.waFmt;
    if (textareaEl.__richEditor) {
      textareaEl.__richEditor.applyFormat(fmt === 'list' ? 'ul' : fmt);
      return;
    }
    const val = textareaEl.value || '';
    const start = textareaEl.selectionStart ?? val.length;
    const end = textareaEl.selectionEnd ?? val.length;
    const selected = val.slice(start, end);

    let insertText = '';
    let cursorOffsetStart = 0;
    let cursorOffsetEnd = 0;

    if (fmt === 'bold' || fmt === 'italic' || fmt === 'strike' || fmt === 'mono') {
      const ch = fmt === 'bold' ? '*' : fmt === 'italic' ? '_' : fmt === 'strike' ? '~' : '`';
      const inner = selected || 'teks';
      insertText = `${ch}${inner}${ch}`;
      cursorOffsetStart = selected ? insertText.length : 1;
      cursorOffsetEnd = selected ? insertText.length : 1 + inner.length;
    } else if (fmt === 'list') {
      if (selected) {
        insertText = selected
          .split(/\r?\n/)
          .map((line) => (line.trim().startsWith('- ') ? line : `- ${line}`))
          .join('\n');
        cursorOffsetStart = insertText.length;
        cursorOffsetEnd = insertText.length;
      } else {
        const prefix = start > 0 && val[start - 1] !== '\n' ? '\n- ' : '- ';
        insertText = `${prefix}`;
        cursorOffsetStart = insertText.length;
        cursorOffsetEnd = insertText.length;
      }
    } else if (fmt === 'spintax') {
      insertText = selected ? `{${selected}|alternatif}` : '{Halo|Selamat {{sapaan_waktu}}}';
      cursorOffsetStart = insertText.length;
      cursorOffsetEnd = insertText.length;
    }

    textareaEl.value = `${val.slice(0, start)}${insertText}${val.slice(end)}`;
    textareaEl.focus();
    textareaEl.setSelectionRange(start + cursorOffsetStart, start + cursorOffsetEnd);
    textareaEl.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

export function bindDropzoneAndPaste({ dropzoneEl, pasteTargetEl = null, fileInputEl, modeEl, slotKey, compressCheckboxEl, maxMb = 12, maxItems = 10 }) {
  if (!dropzoneEl || !fileInputEl) return;

  const ingestFiles = async (files) => {
    if (!files || files.length === 0) return;
    const autoCompress = compressCheckboxEl ? Boolean(compressCheckboxEl.checked) : true;
    await readFilesIntoMediaSlot(files, slotKey, { maxMb, maxItems, autoCompress });
    modeEl?.dispatchEvent(new CustomEvent('wa:media-slot-refresh'));
  };

  dropzoneEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzoneEl.classList.add('is-dragover');
  });
  dropzoneEl.addEventListener('dragleave', () => {
    dropzoneEl.classList.remove('is-dragover');
  });
  dropzoneEl.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzoneEl.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.length) {
      await ingestFiles(e.dataTransfer.files);
    }
  });

  const handlePaste = async (e) => {
    if (modeEl && modeEl.value !== 'file') return;
    const cbData = e.clipboardData || e.detail?.clipboardData;
    const itemFiles = Array.from(cbData?.items || [])
      .filter((it) => it.kind === 'file')
      .map((it) => it.getAsFile())
      .filter(Boolean);
    const files = cbData?.files?.length ? Array.from(cbData.files) : itemFiles;
    if (files.length === 0) return;
    e.preventDefault();
    await ingestFiles(files);
    showToast(`${files.length} file/gambar dari clipboard ditambahkan`, 'success');
  };

  dropzoneEl.addEventListener('paste', handlePaste);
  pasteTargetEl?.addEventListener('paste', handlePaste);
}

export function bindInlineVoiceRecorder({ btnEl, statusEl, modeEl, slotKey, audioCheckEl }) {
  if (!btnEl) return;
  let recorder = null;
  let stream = null;
  let timerId = null;

  const resetUi = () => {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    recorder = null;
    btnEl.classList.remove('app-btn-danger');
    btnEl.classList.add('app-btn-secondary');
    const sp = btnEl.querySelector('span');
    if (sp) sp.textContent = 'Rekam Suara';
    if (statusEl) {
      statusEl.textContent = 'Merekam 00:00';
      statusEl.classList.add('hidden');
    }
  };

  btnEl.addEventListener('click', async () => {
    if (recorder && recorder.state === 'recording') {
      recorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      return showToast('Browser tidak mendukung perekaman mikrofon di formulir ini.', 'warn');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredMime = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm'].find((m) =>
        MediaRecorder.isTypeSupported(m)
      );
      const chunks = [];
      recorder = preferredMime ? new MediaRecorder(stream, { mimeType: preferredMime }) : new MediaRecorder(stream);
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = async () => {
        const mime = recorder?.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type: mime });
        resetUi();
        if (blob.size < 400) return showToast('Rekaman suara terlalu singkat.', 'warn');
        const ext = mime.includes('ogg') ? 'ogg' : 'webm';
        const file = new File([blob], `voice-note-${Date.now()}.${ext}`, { type: mime });
        await readFilesIntoMediaSlot([file], slotKey, { maxMb: 12, maxItems: 10, autoCompress: false });
        if (audioCheckEl) audioCheckEl.checked = true;
        if (modeEl && modeEl.value !== 'file') {
          modeEl.value = 'file';
          modeEl.dispatchEvent(new Event('change', { bubbles: true }));
        } else {
          modeEl?.dispatchEvent(new CustomEvent('wa:media-slot-refresh'));
        }
        showToast('Rekaman Voice Note siap dikirim', 'success');
      };

      const started = Date.now();
      btnEl.classList.remove('app-btn-secondary');
      btnEl.classList.add('app-btn-danger');
      const sp = btnEl.querySelector('span');
      if (sp) sp.textContent = 'Selesai Rekam';
      if (statusEl) {
        statusEl.textContent = 'Merekam 00:00';
        statusEl.classList.remove('hidden');
      }
      timerId = setInterval(() => {
        const s = Math.floor((Date.now() - started) / 1000);
        const mm = String(Math.floor(s / 60)).padStart(2, '0');
        const ss = String(s % 60).padStart(2, '0');
        if (statusEl) statusEl.textContent = `Merekam ${mm}:${ss}`;
      }, 500);
      recorder.start();
    } catch (err) {
      resetUi();
      showToast(`Gagal mengakses mikrofon: ${err.message}`, 'error');
    }
  });
}

export function bindUrlMediaCards({ urlTextareaEl, cardsContainerEl, probeBtnEl, slotKey, onChanged }) {
  if (!urlTextareaEl || !cardsContainerEl) return;
  if (!(state.urlMediaMeta?.[slotKey] instanceof Map)) {
    state.urlMediaMeta = state.urlMediaMeta || {};
    state.urlMediaMeta[slotKey] = new Map();
  }
  const metaMap = state.urlMediaMeta[slotKey];

  const getUrls = () =>
    String(urlTextareaEl.value || '')
      .split(/[\r\n,]+/)
      .map((u) => u.trim())
      .filter(Boolean);

  const renderCards = () => {
    const urls = getUrls();
    if (urls.length === 0) {
      cardsContainerEl.innerHTML = '';
      cardsContainerEl.classList.add('hidden');
      return;
    }

    cardsContainerEl.classList.remove('hidden');
    cardsContainerEl.innerHTML = urls
      .map((u, idx) => {
        const meta = metaMap.get(u) || {};
        const validSyntax = /^https?:\/\/[^\s]+$/i.test(u);
        const isWebpage = meta.mediaKind === 'webpage';
        const isImg =
          meta.mediaKind === 'image' || /\.(png|jpe?g|webp|gif|bmp)(?:\?|$)/i.test(u);
        const kindLabel = !validSyntax
          ? 'Format URL salah'
          : meta.probed
            ? isWebpage
              ? 'Bukan file langsung (HTML)'
              : meta.reachable === false
                ? `Tak terjangkau (HTTP ${meta.status || 0})`
                : `${meta.contentType || meta.mediaKind}`
            : isImg
              ? 'Gambar (terdeteksi)'
              : 'Belum dites';
        const badgeCls =
          !validSyntax || isWebpage || (meta.probed && meta.reachable === false)
            ? 'app-badge app-badge-danger'
            : meta.probed && meta.reachable
              ? 'app-badge app-badge-emerald'
              : 'app-badge app-badge-neutral';
        return `
          <div class="app-subcard p-2 text-xs space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0 flex-1">
                ${
                  isImg && validSyntax
                    ? `<img src="${escapeHtml(u)}" data-url-thumb="1" alt="" class="w-8 h-8 rounded object-cover border border-[var(--border-subtle)] shrink-0" />`
                    : ''
                }
                <div class="min-w-0 flex-1">
                  <p class="font-mono text-[11px] app-text-primary truncate">${escapeHtml(u)}</p>
                  <span class="${badgeCls} text-[11px]">${escapeHtml(kindLabel)}</span>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                ${
                  urls.length > 1
                    ? `<button type="button" data-url-up="${idx}" ${idx === 0 ? 'disabled' : ''} class="app-btn app-btn-xs app-btn-secondary px-2">&uarr;</button>
                       <button type="button" data-url-down="${idx}" ${idx === urls.length - 1 ? 'disabled' : ''} class="app-btn app-btn-xs app-btn-secondary px-2">&darr;</button>`
                    : ''
                }
                <button type="button" data-url-remove="${idx}" aria-label="Hapus URL" class="app-btn app-btn-xs app-btn-secondary text-[var(--danger-text)] px-2">&times;</button>
              </div>
            </div>
            <input
              type="text"
              data-url-caption-idx="${idx}"
              value="${escapeHtml(meta.caption || '')}"
              placeholder="Caption khusus URL ke-${idx + 1} (opsional)..."
              class="app-input text-xs py-1"
            />
          </div>
        `;
      })
      .join('');
    cardsContainerEl.querySelectorAll('img[data-url-thumb]').forEach((imgEl) => {
      imgEl.addEventListener('error', () => {
        imgEl.classList.add('hidden');
      });
    });
  };

  urlTextareaEl.addEventListener('input', () => {
    renderCards();
    if (typeof onChanged === 'function') onChanged();
  });

  cardsContainerEl.addEventListener('input', (e) => {
    const inp = e.target.closest('input[data-url-caption-idx]');
    if (!inp) return;
    const urls = getUrls();
    const u = urls[Number(inp.dataset.urlCaptionIdx)];
    if (!u) return;
    const prev = metaMap.get(u) || {};
    metaMap.set(u, { ...prev, caption: inp.value });
  });

  cardsContainerEl.addEventListener('click', (e) => {
    const urls = getUrls();
    const rmBtn = e.target.closest('button[data-url-remove]');
    if (rmBtn) {
      urls.splice(Number(rmBtn.dataset.urlRemove), 1);
      urlTextareaEl.value = urls.join('\n');
      urlTextareaEl.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const upBtn = e.target.closest('button[data-url-up]');
    if (upBtn) {
      const i = Number(upBtn.dataset.urlUp);
      if (i > 0) {
        [urls[i - 1], urls[i]] = [urls[i], urls[i - 1]];
        urlTextareaEl.value = urls.join('\n');
        urlTextareaEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return;
    }
    const dnBtn = e.target.closest('button[data-url-down]');
    if (dnBtn) {
      const i = Number(dnBtn.dataset.urlDown);
      if (i >= 0 && i < urls.length - 1) {
        [urls[i], urls[i + 1]] = [urls[i + 1], urls[i]];
        urlTextareaEl.value = urls.join('\n');
        urlTextareaEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  });

  probeBtnEl?.addEventListener('click', async () => {
    const urls = getUrls().slice(0, 5);
    if (urls.length === 0) return showToast('Masukkan minimal 1 URL media terlebih dahulu.', 'warn');
    probeBtnEl.disabled = true;
    try {
      for (const u of urls) {
        try {
          const res = await apiFetch('/api/messages/probe-media-url', {
            method: 'POST',
            body: JSON.stringify({ url: u }),
          });
          const prev = metaMap.get(u) || {};
          metaMap.set(u, {
            ...prev,
            probed: true,
            reachable: Boolean(res?.data?.reachable),
            status: res?.data?.status || 0,
            contentType: res?.data?.contentType || '',
            mediaKind: res?.data?.mediaKind || 'unknown',
          });
        } catch (err) {
          const prev = metaMap.get(u) || {};
          metaMap.set(u, {
            ...prev,
            probed: true,
            reachable: false,
            status: 0,
            contentType: err.message,
            mediaKind: 'unknown',
          });
        }
      }
      renderCards();
      if (typeof onChanged === 'function') onChanged();
      showToast('Pemeriksaan tautan media selesai.', 'info');
    } finally {
      probeBtnEl.disabled = false;
    }
  });

  renderCards();
}

export function bindEventDurationReadout({ startEl, endEl, noteEl }) {
  if (!startEl || !noteEl) return;
  const update = () => {
    const startRaw = startEl.value || '';
    const endRaw = endEl?.value || '';
    noteEl.classList.remove(
      'hidden',
      'app-text-muted',
      'text-[var(--brand-surface-text)]',
      'text-[var(--amber-text)]',
      'text-[var(--danger-text)]'
    );
    if (!startRaw) {
      noteEl.textContent = '';
      noteEl.classList.add('hidden');
      return;
    }
    const startMs = new Date(`${startRaw}:00+07:00`).getTime();
    if (!Number.isFinite(startMs)) {
      noteEl.textContent = '';
      noteEl.classList.add('hidden');
      return;
    }
    if (startMs < Date.now() - 60000) {
      noteEl.textContent = 'Perhatian: waktu mulai yang dipilih berada di masa lalu.';
      noteEl.classList.add('text-[var(--amber-text)]');
      return;
    }
    if (endRaw) {
      const endMs = new Date(`${endRaw}:00+07:00`).getTime();
      if (Number.isFinite(endMs)) {
        if (endMs < startMs) {
          noteEl.textContent = 'Waktu selesai lebih awal dari waktu mulai.';
          noteEl.classList.add('text-[var(--danger-text)]');
          return;
        }
        const totalMins = Math.round((endMs - startMs) / 60000);
        const h = Math.floor(totalMins / 60);
        const m = totalMins % 60;
        noteEl.textContent = `Durasi acara: ${h > 0 ? `${h} jam ` : ''}${m} menit`;
        noteEl.classList.add('text-[var(--brand-surface-text)]');
        return;
      }
    }
    noteEl.textContent = 'Waktu mulai valid (durasi opsional).';
    noteEl.classList.add('app-text-muted');
  };

  startEl.addEventListener('input', update);
  startEl.addEventListener('change', update);
  endEl?.addEventListener('input', update);
  endEl?.addEventListener('change', update);
}

export function bindSessionDraftAutoSave({ key, fields = [] }) {
  const storageKey = `wa_gateway_draft_${key}`;
  try {
    const raw = sessionStorage.getItem(storageKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      fields.forEach(({ id, prop = 'value' }) => {
        const el = byId(id);
        if (el && parsed[id] !== undefined && !el[prop]) {
          el[prop] = parsed[id];
        }
      });
    }
  } catch {}

  const saveDraft = () => {
    try {
      const data = {};
      fields.forEach(({ id, prop = 'value' }) => {
        const el = byId(id);
        if (el) data[id] = el[prop];
      });
      sessionStorage.setItem(storageKey, JSON.stringify(data));
    } catch {}
  };

  fields.forEach(({ id }) => {
    const el = byId(id);
    el?.addEventListener('input', saveDraft);
    el?.addEventListener('change', saveDraft);
  });

  return {
    clear: () => {
      try {
        sessionStorage.removeItem(storageKey);
      } catch {}
    },
  };
}
