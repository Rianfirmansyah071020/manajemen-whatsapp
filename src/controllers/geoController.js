'use strict';

const fs = require('fs');
const path = require('path');
const { normalizeLocationPayload } = require('../utils/richPayload');
const { sendServerError } = require('../utils/errorSanitizer');

const SEARCH_CACHE = new Map();
const REVERSE_CACHE = new Map();
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const REVERSE_CACHE_TTL_MS = 30 * 60 * 1000;
const TILE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 400;
const MAX_TILE_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'wa-multi-gateway/1.0 (RSUD-Pariaman-Dashboard)';

let fetchImpl = (...args) => fetch(...args);

function setFetchImpl(fn) {
  fetchImpl = typeof fn === 'function' ? fn : (...args) => fetch(...args);
}

function getGeoCacheDir() {
  return path.resolve(
    process.env.GEO_CACHE_DIR || path.join(__dirname, '..', '..', 'data', 'geo_cache')
  );
}

function getCachedEntry(map, key, ttlMs) {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ttlMs) {
    map.delete(key);
    return null;
  }
  return hit.value;
}

function setCachedEntry(map, key, value) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { ts: Date.now(), value });
}

function resolveTileUrlTemplate() {
  const raw = String(process.env.OSM_TILE_URL_TEMPLATE || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png').trim();
  if (/^https:\/\/[a-z0-9.-]+\/.*\{z\}.*\{x\}.*\{y\}/i.test(raw)) {
    return raw;
  }
  return 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
}

function buildReverseResult(lat, lng, payload = {}) {
  const addr = payload.address && typeof payload.address === 'object' ? payload.address : {};
  const street = [addr.road || addr.pedestrian || addr.footway || '', addr.house_number || '']
    .filter(Boolean)
    .join(' ')
    .trim();
  const area = [
    addr.village || addr.suburb || addr.neighbourhood || addr.hamlet || '',
    addr.city_district || addr.district || '',
    addr.city || addr.town || addr.county || addr.regency || '',
    addr.state || '',
  ]
    .filter(Boolean)
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .join(', ');

  const primaryName =
    String(payload.name || '').trim() ||
    String(addr.amenity || addr.building || addr.hospital || addr.clinic || addr.office || '').trim() ||
    street ||
    String(addr.village || addr.suburb || '').trim() ||
    (payload.display_name ? String(payload.display_name).split(',')[0].trim() : '');

  const formattedAddress = [street, area].filter(Boolean).join(', ') || String(payload.display_name || '').trim();
  return {
    latitude: lat,
    longitude: lng,
    name: primaryName.slice(0, 120),
    address: formattedAddress.slice(0, 240),
    displayName: String(payload.display_name || formattedAddress || '').trim().slice(0, 300),
  };
}

async function getMapTile(req, res) {
  try {
    const zRaw = String(req.params.z || '');
    const xRaw = String(req.params.x || '');
    const fileRaw = String(req.params.file || '');
    const yMatch = fileRaw.match(/^(\d+)\.png$/);

    if (!/^\d{1,2}$/.test(zRaw) || !/^\d{1,7}$/.test(xRaw) || !yMatch) {
      return res.status(400).json({ success: false, error: 'Koordinat tile tidak valid' });
    }

    const z = Number(zRaw);
    const x = Number(xRaw);
    const y = Number(yMatch[1]);
    const maxCoord = 2 ** z;

    if (!Number.isInteger(z) || z < 0 || z > 19 || x < 0 || x >= maxCoord || y < 0 || y >= maxCoord) {
      return res.status(400).json({ success: false, error: 'Batas koordinat tile peta di luar jangkauan' });
    }

    const cacheDir = getGeoCacheDir();
    const tileDir = path.join(cacheDir, String(z), String(x));
    const tileFile = path.join(tileDir, `${y}.png`);

    try {
      const stat = await fs.promises.stat(tileFile);
      if (stat.isFile() && stat.size > 0 && Date.now() - stat.mtimeMs <= TILE_CACHE_TTL_MS) {
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'public, max-age=604800');
        res.setHeader('X-Geo-Cache', 'HIT');
        return res.sendFile(tileFile);
      }
    } catch {
      // Proceed to upstream on local cache miss/stat failure.
    }

    const template = resolveTileUrlTemplate();
    const targetUrl = template
      .replace('{z}', String(z))
      .replace('{x}', String(x))
      .replace('{y}', String(y));

    try {
      const upstream = await fetchImpl(targetUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'image/png,image/*;q=0.8',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!upstream || !upstream.ok) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(404).end();
      }
      const ctype = String(upstream.headers?.get?.('content-type') || '').toLowerCase();
      if (ctype && !ctype.startsWith('image/')) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(502).end();
      }
      const ab = await upstream.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length === 0 || buf.length > MAX_TILE_BYTES) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(404).end();
      }

      try {
        await fs.promises.mkdir(tileDir, { recursive: true });
        const tmpFile = path.join(tileDir, `${y}.${process.pid}.${Date.now()}.tmp`);
        await fs.promises.writeFile(tmpFile, buf);
        await fs.promises.rename(tmpFile, tileFile);
      } catch {
        // Disk cache write error must not fail tile response.
      }

      res.setHeader('Content-Type', ctype || 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=604800');
      res.setHeader('X-Geo-Cache', 'MISS');
      return res.send(buf);
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(404).end();
    }
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function searchLocation(req, res) {
  try {
    const q = String(req.query.q || '')
      .replace(/[\r\n]+/g, ' ')
      .trim();
    if (q.length < 2) {
      return res.status(400).json({ success: false, error: 'Kata kunci pencarian lokasi minimal 2 karakter' });
    }
    if (q.length > 150) {
      return res.status(400).json({ success: false, error: 'Kata kunci pencarian maksimal 150 karakter' });
    }

    const cacheKey = q.toLowerCase();
    const cached = getCachedEntry(SEARCH_CACHE, cacheKey, SEARCH_CACHE_TTL_MS);
    if (cached) {
      return res.json({ success: true, cached: true, data: cached });
    }

    const baseNominatim = String(process.env.NOMINATIM_BASE_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, '');
    const searchUrl = `${baseNominatim}/search?format=jsonv2&addressdetails=1&limit=8&countrycodes=id&q=${encodeURIComponent(q)}`;

    try {
      const upstream = await fetchImpl(searchUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          'Accept-Language': 'id,en;q=0.7',
        },
        signal: AbortSignal.timeout(6000),
      });
      if (!upstream || !upstream.ok) {
        return res.json({ success: true, offline: true, data: [] });
      }
      const list = await upstream.json();
      const mapped = (Array.isArray(list) ? list : [])
        .map((item) => {
          const locRes = normalizeLocationPayload({ latitude: item?.lat, longitude: item?.lon });
          if (!locRes.value) return null;
          const info = buildReverseResult(locRes.value.latitude, locRes.value.longitude, item);
          return {
            ...info,
            type: String(item?.type || item?.class || 'place'),
          };
        })
        .filter(Boolean);

      setCachedEntry(SEARCH_CACHE, cacheKey, mapped);
      return res.json({ success: true, data: mapped });
    } catch {
      return res.json({ success: true, offline: true, data: [] });
    }
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function reverseGeocode(req, res) {
  try {
    const locCheck = normalizeLocationPayload({
      latitude: req.query.lat ?? req.query.latitude,
      longitude: req.query.lng ?? req.query.lon ?? req.query.longitude,
    });
    if (locCheck.error || !locCheck.value) {
      return res.status(400).json({
        success: false,
        error: locCheck.error || 'Parameter lat dan lng wajib diisi dengan koordinat valid',
      });
    }

    const { latitude, longitude } = locCheck.value;
    const cacheKey = `${latitude.toFixed(5)},${longitude.toFixed(5)}`;
    const cached = getCachedEntry(REVERSE_CACHE, cacheKey, REVERSE_CACHE_TTL_MS);
    if (cached) {
      return res.json({ success: true, cached: true, data: cached });
    }

    const baseNominatim = String(process.env.NOMINATIM_BASE_URL || 'https://nominatim.openstreetmap.org').replace(/\/+$/, '');
    const revUrl = `${baseNominatim}/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=18&addressdetails=1`;

    try {
      const upstream = await fetchImpl(revUrl, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json',
          'Accept-Language': 'id,en;q=0.7',
        },
        signal: AbortSignal.timeout(6000),
      });
      if (!upstream || !upstream.ok) {
        return res.json({
          success: true,
          offline: true,
          data: { latitude, longitude, name: '', address: '', displayName: '' },
        });
      }
      const json = await upstream.json();
      const result = buildReverseResult(latitude, longitude, json);
      setCachedEntry(REVERSE_CACHE, cacheKey, result);
      return res.json({ success: true, data: result });
    } catch {
      return res.json({
        success: true,
        offline: true,
        data: { latitude, longitude, name: '', address: '', displayName: '' },
      });
    }
  } catch (err) {
    return sendServerError(res, err);
  }
}

function resetGeoCaches() {
  SEARCH_CACHE.clear();
  REVERSE_CACHE.clear();
}

module.exports = {
  getMapTile,
  reverseGeocode,
  resetGeoCaches,
  searchLocation,
  setFetchImpl,
};
