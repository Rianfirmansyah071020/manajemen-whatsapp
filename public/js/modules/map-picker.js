import { apiFetch } from './api.js';
import { byId, closeModal, openModal, refreshIcons, showToast } from './ui.js';
import { loadLocationPresets } from './rich-composer.js';

const { debounce, escapeHtml } = window.GwUtils;

export const LOCATION_HISTORY_STORAGE_KEY = 'wa_gateway_location_history_v1';

const DEFAULT_CENTER = {
  latitude: -0.6258,
  longitude: 100.1204,
  name: 'RSUD Pariaman',
  address: 'Jl. Prof. M. Yamin SH No. 5, Kampung Baru, Pariaman',
};

let mapInstance = null;
let markerInstance = null;
let accuracyCircle = null;
let modalBound = false;
let confirmCallback = null;
let tileErrorCount = 0;
let suppressReverseAfterPick = false;
let manualNameEdited = false;
let manualAddrEdited = false;
let latestReverseSeq = 0;

function roundCoord(n) {
  return Number(Number(n).toFixed(6));
}

function isValidCoord(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export function loadLocationHistory() {
  try {
    const raw = localStorage.getItem(LOCATION_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && isValidCoord(Number(x.latitude), Number(x.longitude)))
      .slice(0, 6);
  } catch {
    return [];
  }
}

export function recordLocationHistory({ latitude, longitude, name = '', address = '' }) {
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!isValidCoord(lat, lng)) return;
  const rLat = roundCoord(lat);
  const rLng = roundCoord(lng);
  const cleanName = String(name || '').trim().slice(0, 100);
  const cleanAddr = String(address || '').trim().slice(0, 220);

  const existing = loadLocationHistory().filter(
    (item) => Math.abs(Number(item.latitude) - rLat) > 0.0002 || Math.abs(Number(item.longitude) - rLng) > 0.0002
  );
  const entry = {
    id: `hist-${Date.now()}`,
    latitude: rLat,
    longitude: rLng,
    name: cleanName || `Titik ${rLat}, ${rLng}`,
    address: cleanAddr,
  };
  try {
    localStorage.setItem(LOCATION_HISTORY_STORAGE_KEY, JSON.stringify([entry, ...existing].slice(0, 6)));
  } catch {
    // Ignore storage quota issues.
  }
}

function setStatusBadge(text, tone = 'muted') {
  const el = byId('mapPickerStatusText');
  if (!el) return;
  el.textContent = text;
  el.classList.remove(
    'app-text-muted',
    'text-[var(--brand-surface-text)]',
    'text-[var(--amber-text)]',
    'text-[var(--danger-text)]'
  );
  if (tone === 'ok') el.classList.add('text-[var(--brand-surface-text)]');
  else if (tone === 'warn') el.classList.add('text-[var(--amber-text)]');
  else if (tone === 'err') el.classList.add('text-[var(--danger-text)]');
  else el.classList.add('app-text-muted');
}

function renderQuickLocalSuggestions() {
  const box = byId('mapPickerQuickList');
  if (!box) return;
  const presets = loadLocationPresets().slice(0, 4);
  const history = loadLocationHistory().slice(0, 4);
  const items = [
    ...presets.map((p) => ({ ...p, badge: 'Preset' })),
    ...history.map((h) => ({ ...h, badge: 'Terakhir' })),
  ];
  box.innerHTML = items
    .map(
      (it, idx) => `
      <button
        type="button"
        data-map-pick-quick="${idx}"
        data-lat="${escapeHtml(it.latitude)}"
        data-lng="${escapeHtml(it.longitude)}"
        data-name="${escapeHtml(it.name || '')}"
        data-addr="${escapeHtml(it.address || '')}"
        class="min-h-[36px] px-2.5 py-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)] text-xs inline-flex items-center gap-1.5 transition-colors"
        title="${escapeHtml(it.address || `${it.latitude}, ${it.longitude}`)}"
      >
        <i data-lucide="${it.badge === 'Terakhir' ? 'history' : 'map-pin'}" class="w-3.5 h-3.5 text-[var(--brand-surface-text)] shrink-0" aria-hidden="true"></i>
        <span class="truncate max-w-[160px]">${escapeHtml(it.name)}</span>
      </button>
    `
    )
    .join('');
  refreshIcons();
}

const triggerReverseLookup = debounce(async (lat, lng) => {
  const seq = ++latestReverseSeq;
  setStatusBadge('Mencari nama jalan & alamat titik pin...', 'muted');
  try {
    const res = await apiFetch(`/api/geo/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`, {
      cacheTtlMs: 60000,
    });
    if (seq !== latestReverseSeq) return;
    const d = res?.data || {};
    if (res?.offline) {
      setStatusBadge('Koordinat dipilih (pencarian alamat offline - isi nama/alamat opsional).', 'warn');
      return;
    }
    const nameEl = byId('mapPickerNameInput');
    const addrEl = byId('mapPickerAddrInput');
    if (nameEl && !manualNameEdited && d.name) nameEl.value = d.name;
    if (addrEl && !manualAddrEdited && d.address) addrEl.value = d.address;
    setStatusBadge(
      d.address ? `Alamat terdeteksi: ${d.address}` : 'Koordinat pin diperbarui.',
      'ok'
    );
  } catch {
    if (seq === latestReverseSeq) {
      setStatusBadge('Koordinat pin diperbarui (mode manual).', 'muted');
    }
  }
}, 420);

function updateCoordReadout(lat, lng) {
  const latEl = byId('mapPickerLatInput');
  const lngEl = byId('mapPickerLngInput');
  const cleanLat = roundCoord(lat);
  const cleanLng = roundCoord(lng);
  if (latEl) latEl.value = String(cleanLat);
  if (lngEl) lngEl.value = String(cleanLng);
}

function movePinTo(lat, lng, { triggerReverse = true, panMap = false, zoom = null } = {}) {
  const rLat = roundCoord(lat);
  const rLng = roundCoord(lng);
  if (!isValidCoord(rLat, rLng)) return;
  updateCoordReadout(rLat, rLng);

  if (markerInstance) {
    markerInstance.setLatLng([rLat, rLng]);
  }
  if (mapInstance && panMap) {
    mapInstance.setView([rLat, rLng], zoom || Math.max(mapInstance.getZoom(), 16), { animate: true });
  }
  if (triggerReverse && !suppressReverseAfterPick) {
    manualNameEdited = false;
    manualAddrEdited = false;
    triggerReverseLookup(rLat, rLng);
  }
  suppressReverseAfterPick = false;
}

function hideSearchResults() {
  byId('mapPickerSearchResults')?.classList.add('hidden');
}

async function runLocationSearch(queryText) {
  const resultsBox = byId('mapPickerSearchResults');
  if (!resultsBox) return;
  const q = String(queryText || '').trim();
  if (q.length < 2) {
    hideSearchResults();
    return;
  }

  const lower = q.toLowerCase();
  const localMatches = [
    ...loadLocationPresets().map((p) => ({ ...p, source: 'Preset' })),
    ...loadLocationHistory().map((h) => ({ ...h, source: 'Terakhir' })),
  ].filter((item) => `${item.name || ''} ${item.address || ''}`.toLowerCase().includes(lower));

  resultsBox.classList.remove('hidden');
  resultsBox.innerHTML = localMatches.length > 0
    ? localMatches.map((m) => renderSearchResultButton(m)).join('') +
      '<p class="text-[11px] app-text-muted px-2 py-1">Mencari alamat di peta...</p>'
    : '<p class="text-xs app-text-muted px-2 py-2">Mencari lokasi...</p>';

  try {
    const res = await apiFetch(`/api/geo/search?q=${encodeURIComponent(q)}`, { cacheTtlMs: 60000 });
    const remoteList = (Array.isArray(res?.data) ? res.data : []).map((r) => ({ ...r, source: 'Peta' }));
    const combined = [...localMatches, ...remoteList];
    if (combined.length === 0) {
      resultsBox.innerHTML = res?.offline
        ? '<p class="text-xs text-[var(--amber-text)] px-2 py-2">Pencarian online tidak tersedia (offline). Gunakan Preset atau klik langsung di peta.</p>'
        : '<p class="text-xs app-text-muted px-2 py-2">Lokasi tidak ditemukan. Coba nama jalan atau kota lain.</p>';
      return;
    }
    resultsBox.innerHTML = combined.slice(0, 10).map((item) => renderSearchResultButton(item)).join('');
  } catch {
    if (localMatches.length > 0) {
      resultsBox.innerHTML = localMatches.map((m) => renderSearchResultButton(m)).join('');
    } else {
      resultsBox.innerHTML = '<p class="text-xs text-[var(--danger-text)] px-2 py-2">Gagal mencari lokasi.</p>';
    }
  }
}

function renderSearchResultButton(item) {
  return `
    <button
      type="button"
      data-map-search-pick="1"
      data-lat="${escapeHtml(item.latitude)}"
      data-lng="${escapeHtml(item.longitude)}"
      data-name="${escapeHtml(item.name || '')}"
      data-addr="${escapeHtml(item.address || '')}"
      class="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[var(--bg-hover)] flex items-start justify-between gap-2 text-xs transition-colors"
    >
      <div class="min-w-0 flex-1">
        <p class="font-semibold app-text-primary truncate">${escapeHtml(item.name || 'Titik Lokasi')}</p>
        <p class="text-[11px] app-text-muted truncate">${escapeHtml(item.address || `${item.latitude}, ${item.longitude}`)}</p>
      </div>
      <span class="app-badge app-badge-neutral text-[11px] shrink-0">${escapeHtml(item.source || 'Peta')}</span>
    </button>
  `;
}

function initLeafletMapIfReady(lat, lng) {
  const canvas = byId('mapPickerCanvas');
  const offlineBanner = byId('mapPickerOfflineNote');
  if (!canvas || typeof window.L === 'undefined') {
    offlineBanner?.classList.remove('hidden');
    return;
  }

  if (mapInstance) {
    mapInstance.setView([lat, lng], 16);
    if (markerInstance) markerInstance.setLatLng([lat, lng]);
    setTimeout(() => mapInstance?.invalidateSize(), 120);
    return;
  }

  const L = window.L;
  L.Icon.Default.imagePath = '/vendor/leaflet/images/';

  tileErrorCount = 0;
  mapInstance = L.map(canvas, {
    center: [lat, lng],
    zoom: 16,
    zoomControl: true,
    attributionControl: true,
  });

  const tileLayer = L.tileLayer('/geo-tiles/{z}/{x}/{y}.png', {
    maxZoom: 19,
    minZoom: 3,
    attribution: '&copy; OpenStreetMap',
  });

  tileLayer.on('tileload', () => {
    tileErrorCount = 0;
    offlineBanner?.classList.add('hidden');
  });
  tileLayer.on('tileerror', () => {
    tileErrorCount += 1;
    if (tileErrorCount >= 4) {
      offlineBanner?.classList.remove('hidden');
    }
  });
  tileLayer.addTo(mapInstance);

  markerInstance = L.marker([lat, lng], { draggable: true }).addTo(mapInstance);
  markerInstance.on('dragend', () => {
    const pos = markerInstance.getLatLng();
    movePinTo(pos.lat, pos.lng, { triggerReverse: true, panMap: false });
  });

  mapInstance.on('click', (ev) => {
    movePinTo(ev.latlng.lat, ev.latlng.lng, { triggerReverse: true, panMap: false });
  });

  setTimeout(() => mapInstance?.invalidateSize(), 150);
}

function bindMapModalEventsOnce() {
  if (modalBound) return;
  modalBound = true;

  const searchInput = byId('mapPickerSearchInput');
  const debouncedSearch = debounce(() => runLocationSearch(searchInput?.value || ''), 360);
  searchInput?.addEventListener('input', debouncedSearch);
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runLocationSearch(searchInput.value);
    } else if (e.key === 'Escape') {
      hideSearchResults();
    }
  });

  byId('btnMapPickerSearch')?.addEventListener('click', () => {
    runLocationSearch(searchInput?.value || '');
  });

  byId('mapPickerSearchResults')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-map-search-pick]');
    if (!btn) return;
    const lat = Number(btn.dataset.lat);
    const lng = Number(btn.dataset.lng);
    const name = btn.dataset.name || '';
    const addr = btn.dataset.addr || '';
    suppressReverseAfterPick = Boolean(name || addr);
    if (byId('mapPickerNameInput') && name) byId('mapPickerNameInput').value = name;
    if (byId('mapPickerAddrInput')) byId('mapPickerAddrInput').value = addr;
    manualNameEdited = false;
    manualAddrEdited = false;
    movePinTo(lat, lng, { triggerReverse: !suppressReverseAfterPick, panMap: true, zoom: 17 });
    setStatusBadge(`Dipilih: ${name || `${lat}, ${lng}`}`, 'ok');
    hideSearchResults();
  });

  byId('mapPickerQuickList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-map-pick-quick]');
    if (!btn) return;
    const lat = Number(btn.dataset.lat);
    const lng = Number(btn.dataset.lng);
    const name = btn.dataset.name || '';
    const addr = btn.dataset.addr || '';
    suppressReverseAfterPick = true;
    if (byId('mapPickerNameInput')) byId('mapPickerNameInput').value = name;
    if (byId('mapPickerAddrInput')) byId('mapPickerAddrInput').value = addr;
    manualNameEdited = false;
    manualAddrEdited = false;
    movePinTo(lat, lng, { triggerReverse: false, panMap: true, zoom: 17 });
    setStatusBadge(`Titik cepat "${name}" dipilih.`, 'ok');
  });

  byId('mapPickerNameInput')?.addEventListener('input', () => {
    manualNameEdited = true;
  });
  byId('mapPickerAddrInput')?.addEventListener('input', () => {
    manualAddrEdited = true;
  });

  const syncManualCoordEdit = () => {
    const lat = Number(byId('mapPickerLatInput')?.value);
    const lng = Number(byId('mapPickerLngInput')?.value);
    if (isValidCoord(lat, lng)) {
      markerInstance?.setLatLng([lat, lng]);
      mapInstance?.setView([lat, lng], mapInstance.getZoom());
    }
  };
  byId('mapPickerLatInput')?.addEventListener('change', syncManualCoordEdit);
  byId('mapPickerLngInput')?.addEventListener('change', syncManualCoordEdit);

  byId('btnMapPickerGps')?.addEventListener('click', () => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      return showToast('Browser tidak mendukung sensor GPS.', 'warn');
    }
    if (window.isSecureContext === false) {
      setStatusBadge('GPS otomatis butuh HTTPS/localhost. Ketuk atau cari lokasi langsung di peta.', 'warn');
      return showToast('Sensor GPS butuh HTTPS/localhost. Silakan ketuk peta langsung.', 'warn');
    }
    const gpsBtn = byId('btnMapPickerGps');
    if (gpsBtn) gpsBtn.disabled = true;
    setStatusBadge('Mengambil koordinat GPS perangkat...', 'muted');

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (gpsBtn) gpsBtn.disabled = false;
        const lat = roundCoord(pos.coords.latitude);
        const lng = roundCoord(pos.coords.longitude);
        const acc = Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy) : null;
        if (mapInstance && window.L) {
          if (accuracyCircle) accuracyCircle.remove();
          accuracyCircle = window.L.circle([lat, lng], {
            radius: Math.min(Math.max(Number(pos.coords.accuracy || 30), 15), 1000),
            color: '#10b981',
            fillColor: '#10b981',
            fillOpacity: 0.14,
            weight: 1.5,
          }).addTo(mapInstance);
        }
        manualNameEdited = false;
        manualAddrEdited = false;
        movePinTo(lat, lng, { triggerReverse: true, panMap: true, zoom: 17 });
        setStatusBadge(`GPS terkunci${acc !== null ? ` (akurasi +- ${acc} m)` : ''}`, 'ok');
      },
      (err) => {
        if (gpsBtn) gpsBtn.disabled = false;
        const reason =
          err?.code === 1
            ? 'Izin GPS ditolak. Geser/ketuk peta secara manual untuk menaruh pin.'
            : 'Gagal memperoleh sinyal GPS. Ketuk atau cari lokasi di peta.';
        setStatusBadge(reason, 'warn');
        showToast(reason, 'warn');
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 }
    );
  });

  byId('btnMapPickerConfirm')?.addEventListener('click', () => {
    const latRaw = byId('mapPickerLatInput')?.value.trim() || '';
    const lngRaw = byId('mapPickerLngInput')?.value.trim() || '';
    const lat = Number(latRaw);
    const lng = Number(lngRaw);
    if (latRaw === '' || lngRaw === '' || !isValidCoord(lat, lng)) {
      return showToast('Pilih titik koordinat yang valid pada peta terlebih dahulu.', 'warn');
    }
    const result = {
      latitude: roundCoord(lat),
      longitude: roundCoord(lng),
      name: byId('mapPickerNameInput')?.value.trim() || '',
      address: byId('mapPickerAddrInput')?.value.trim() || '',
    };
    recordLocationHistory(result);
    closeModal('mapPickerModal');
    if (typeof confirmCallback === 'function') {
      confirmCallback(result);
    }
  });
}

export function openInteractiveMapPicker({
  initialLat = null,
  initialLng = null,
  initialName = '',
  initialAddress = '',
  onConfirm = null,
} = {}) {
  bindMapModalEventsOnce();
  confirmCallback = typeof onConfirm === 'function' ? onConfirm : null;

  const parsedLat = Number(initialLat);
  const parsedLng = Number(initialLng);
  const hasInitial =
    initialLat !== null &&
    initialLat !== '' &&
    initialLng !== null &&
    initialLng !== '' &&
    isValidCoord(parsedLat, parsedLng);

  const startLat = hasInitial ? roundCoord(parsedLat) : DEFAULT_CENTER.latitude;
  const startLng = hasInitial ? roundCoord(parsedLng) : DEFAULT_CENTER.longitude;

  if (byId('mapPickerSearchInput')) byId('mapPickerSearchInput').value = '';
  hideSearchResults();
  if (byId('mapPickerNameInput')) {
    byId('mapPickerNameInput').value = hasInitial ? String(initialName || '') : DEFAULT_CENTER.name;
  }
  if (byId('mapPickerAddrInput')) {
    byId('mapPickerAddrInput').value = hasInitial ? String(initialAddress || '') : DEFAULT_CENTER.address;
  }
  manualNameEdited = Boolean(hasInitial && (initialName || initialAddress));
  manualAddrEdited = Boolean(hasInitial && initialAddress);
  updateCoordReadout(startLat, startLng);
  renderQuickLocalSuggestions();
  setStatusBadge('Ketuk peta, geser pin, atau cari nama lokasi untuk mengisi koordinat otomatis.', 'muted');

  openModal('mapPickerModal');
  setTimeout(() => initLeafletMapIfReady(startLat, startLng), 40);
}
