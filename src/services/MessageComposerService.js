const db = require('../config/db');

const BUILTIN_VAR_NAMES = new Set([
  'sapaan_waktu',
  'tanggal_hari_ini',
  'hari',
  'jam',
  'nama_akun',
  'session_id',
]);

const HARI_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function getJakartaParts(date = new Date()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const hourNum = Number(parts.hour) % 24;
    return {
      year: parts.year,
      month: parts.month,
      day: parts.day,
      hour: hourNum,
      minute: parts.minute,
      dayIndex: dayMap[parts.weekday] ?? date.getDay(),
    };
  } catch {
    return {
      year: String(date.getFullYear()),
      month: String(date.getMonth() + 1).padStart(2, '0'),
      day: String(date.getDate()).padStart(2, '0'),
      hour: date.getHours(),
      minute: String(date.getMinutes()).padStart(2, '0'),
      dayIndex: date.getDay(),
    };
  }
}

function getGreetingTimeWord(date = new Date()) {
  const { hour } = getJakartaParts(date);
  if (hour >= 4 && hour <= 10) return 'pagi';
  if (hour >= 11 && hour <= 14) return 'siang';
  if (hour >= 15 && hour <= 17) return 'sore';
  return 'malam';
}

function getBuiltInTokens(session = null, now = new Date()) {
  const parts = getJakartaParts(now);
  return {
    sapaan_waktu: getGreetingTimeWord(now),
    tanggal_hari_ini: `${parts.day}/${parts.month}/${parts.year}`,
    hari: HARI_ID[parts.dayIndex] || 'Hari ini',
    jam: `${String(parts.hour).padStart(2, '0')}.${parts.minute}`,
    nama_akun: session?.account_name || session?.session_id || 'Tim Layanan',
    session_id: session?.session_id || '',
  };
}

function normalizeVariablesMap(variables = {}, session = null, now = new Date(), customDefaults = null) {
  const merged = {};
  let resolvedDefaults = customDefaults;
  if (!resolvedDefaults) {
    try {
      if (db && typeof db.isDbOpen === 'function' && db.isDbOpen()) {
        resolvedDefaults = db.getResolvedCustomTokenDefaults(session?.session_id || null);
      }
    } catch {
      resolvedDefaults = null;
    }
  }
  if (resolvedDefaults && typeof resolvedDefaults === 'object') {
    for (const [k, v] of Object.entries(resolvedDefaults)) {
      if (v === undefined || v === null) continue;
      const key = String(k).trim().toLowerCase();
      if (!key || BUILTIN_VAR_NAMES.has(key)) continue;
      merged[key] = String(v);
    }
  }

  const builtIn = getBuiltInTokens(session, now);
  for (const [k, v] of Object.entries(builtIn)) {
    merged[k.toLowerCase()] = String(v ?? '');
  }

  for (const [k, v] of Object.entries(variables || {})) {
    if (v === undefined || v === null) continue;
    const key = String(k).trim().toLowerCase();
    if (!key) continue;
    merged[key] = String(v);
  }

  // Alias Indonesian and English field keys.
  if (merged.name && !merged.nama) merged.nama = merged.name;
  if (merged.nama && !merged.name) merged.name = merged.nama;
  if (merged.phone && !merged.nomor) merged.nomor = merged.phone;
  if (merged.phone_number && !merged.nomor) merged.nomor = merged.phone_number;
  if (merged.to && !merged.nomor) merged.nomor = merged.to;
  if (merged.notes && !merged.keterangan) merged.keterangan = merged.notes;
  if (merged.keterangan && !merged.notes) merged.notes = merged.keterangan;

  return merged;
}

function interpolateVariables(text, normalizedMap = {}) {
  return String(text || '').replace(/\{\{\s*([^}|]+?)(?:\|([^}]*))?\s*\}\}/g, (_match, rawKey, fallback) => {
    const key = String(rawKey || '').trim().toLowerCase();
    const val = normalizedMap[key];
    if (val !== undefined && String(val).trim() !== '') {
      return String(val);
    }
    if (fallback !== undefined) {
      return String(fallback).trim();
    }
    return '';
  });
}

function resolveSpintax(text, randomFn = Math.random) {
  let result = String(text || '');
  // Match innermost single-brace blocks containing '|', skipping literal double-brace {{...}}.
  const pattern = /\{([^{}]+?\|[^{}]*?)\}/g;
  for (let pass = 0; pass < 10; pass += 1) {
    let changed = false;
    result = result.replace(pattern, (fullMatch, inner, offset, str) => {
      const isDoubleBrace =
        offset > 0 && str[offset - 1] === '{' && str[offset + fullMatch.length] === '}';
      if (isDoubleBrace) return fullMatch;
      changed = true;
      const options = inner.split('|');
      const idx = Math.floor(randomFn() * options.length);
      return options[Math.min(idx, options.length - 1)] || '';
    });
    if (!changed) break;
  }
  return result;
}

function normalizeVariantPool(primaryBody, variants = []) {
  const pool = [];
  const main = String(primaryBody || '').trim();
  if (main) pool.push(main);
  if (Array.isArray(variants)) {
    for (const v of variants) {
      const cleaned = String(v || '').trim();
      if (cleaned && !pool.includes(cleaned)) {
        pool.push(cleaned);
      }
    }
  }
  return pool;
}

function pickVariant(primaryBody, variants = [], recipientIndex = 0, mode = 'rotate', randomFn = Math.random) {
  const pool = normalizeVariantPool(primaryBody, variants);
  if (pool.length === 0) return '';
  if (pool.length === 1) return pool[0];
  if (mode === 'random') {
    const idx = Math.floor(randomFn() * pool.length);
    return pool[Math.min(idx, pool.length - 1)];
  }
  const safeIdx = Math.abs(Number(recipientIndex) || 0) % pool.length;
  return pool[safeIdx];
}

function escapeSpintaxDelimiters(raw) {
  return String(raw ?? '')
    .replace(/\{/g, '\uE000')
    .replace(/\}/g, '\uE001');
}

function unescapeSpintaxDelimiters(raw) {
  return String(raw ?? '')
    .replace(/\uE000/g, '{')
    .replace(/\uE001/g, '}');
}

function composeMessage({
  body,
  variants = [],
  variables = {},
  session = null,
  recipientIndex = 0,
  variantMode = 'rotate',
  now = new Date(),
  randomFn = Math.random,
} = {}) {
  const selectedTemplate = pickVariant(body, variants, recipientIndex, variantMode, randomFn);
  if (!selectedTemplate) return '';

  const rawVarMap = normalizeVariablesMap(variables, session, now);
  const safeVarMap = {};
  for (const [k, v] of Object.entries(rawVarMap)) {
    safeVarMap[k] = escapeSpintaxDelimiters(v);
  }
  // Escape { and } inside user data so contact fields cannot inject Spintax syntax.
  let out = interpolateVariables(selectedTemplate, safeVarMap);
  out = resolveSpintax(out, randomFn);
  out = interpolateVariables(out, safeVarMap);
  out = unescapeSpintaxDelimiters(out);
  // Tidy accidental double spaces within lines while preserving line breaks.
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trimEnd())
    .join('\n')
    .trim();

  return out;
}

function previewVariations({
  body,
  variants = [],
  variables = {},
  session = null,
  count = 3,
  now = new Date(),
} = {}) {
  const safeCount = Math.min(Math.max(Number(count) || 3, 1), 10);
  const results = [];
  for (let i = 0; i < safeCount; i += 1) {
    results.push(
      composeMessage({
        body,
        variants,
        variables,
        session,
        recipientIndex: i,
        variantMode: i === 0 ? 'rotate' : 'random',
        now,
      })
    );
  }
  return results;
}

function extractVariableNames(sources = []) {
  const list = Array.isArray(sources) ? sources : [sources];
  const found = new Set();
  const regex = /\{\{\s*([^}|]+?)(?:\|[^}]*)?\s*\}\}/g;
  for (const text of list) {
    let m;
    const str = String(text || '');
    while ((m = regex.exec(str)) !== null) {
      const name = String(m[1] || '').trim().toLowerCase();
      if (name && !BUILTIN_VAR_NAMES.has(name)) {
        found.add(name);
      }
    }
  }
  return Array.from(found);
}

function computeTypingDelayMs(text) {
  const len = String(text || '').length;
  if (len <= 0) return 0;
  return Math.min(Math.max(Math.round(len * 24), 800), 2600);
}

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

function parseDateSafeUtc(raw) {
  const str = String(raw || '').trim();
  if (!str) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(str)) {
    const iso = `${str.replace(' ', 'T')}Z`;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const fallback = new Date(str);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function advanceJakartaOnce(wibDt, recurrence, anchorDay = wibDt.getUTCDate()) {
  if (recurrence === 'daily') {
    wibDt.setUTCDate(wibDt.getUTCDate() + 1);
    return true;
  }
  if (recurrence === 'weekly') {
    wibDt.setUTCDate(wibDt.getUTCDate() + 7);
    return true;
  }
  if (recurrence === 'monthly') {
    const nextMonthIndex = wibDt.getUTCMonth() + 1;
    const targetYear = wibDt.getUTCFullYear() + Math.floor(nextMonthIndex / 12);
    const targetMonth = nextMonthIndex % 12;
    const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    wibDt.setUTCDate(1);
    wibDt.setUTCFullYear(targetYear, targetMonth, Math.min(anchorDay, lastDayOfTargetMonth));
    return true;
  }
  return false;
}

function parseCronField(fieldStr, min, max) {
  const clean = String(fieldStr || '').trim();
  if (!clean) return null;
  const allowed = new Set();
  for (const part of clean.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) return null;
    const stepParts = trimmed.split('/');
    if (stepParts.length > 2) return null;
    const step = stepParts.length === 2 ? Number(stepParts[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;
    const rangeStr = stepParts[0];
    let lo = min;
    let hi = max;
    if (rangeStr !== '*') {
      const bounds = rangeStr.split('-');
      if (bounds.length > 2) return null;
      lo = Number(bounds[0]);
      hi = bounds.length === 2 ? Number(bounds[1]) : lo;
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        return null;
      }
    }
    for (let val = lo; val <= hi; val += step) {
      allowed.add(val);
    }
  }
  return allowed.size > 0 ? allowed : null;
}

function validateCronExpression(rawExpr) {
  const parts = String(rawExpr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length !== 5) {
    return { ok: false, error: 'Ekspresi Cron harus memiliki tepat 5 field: menit jam tgl bulan hari (WIB)' };
  }
  const minSet = parseCronField(parts[0], 0, 59);
  const hrSet = parseCronField(parts[1], 0, 23);
  const domSet = parseCronField(parts[2], 1, 31);
  const monSet = parseCronField(parts[3], 1, 12);
  const rawDow = parseCronField(parts[4], 0, 7);
  if (!minSet || !hrSet || !domSet || !monSet || !rawDow) {
    return { ok: false, error: 'Sintaks field ekspresi Cron tidak valid' };
  }
  const dowSet = new Set();
  for (const d of rawDow) dowSet.add(d === 7 ? 0 : d);
  return {
    ok: true,
    expr: parts.join(' '),
    minSet,
    hrSet,
    domSet,
    monSet,
    dowSet,
    domWild: parts[2].trim() === '*',
    dowWild: parts[4].trim() === '*',
  };
}

function computeNextCronRun(cronExpr, { fromDate = new Date() } = {}) {
  const parsed = validateCronExpression(cronExpr);
  if (!parsed.ok) return null;
  const startUtcMs = (fromDate instanceof Date ? fromDate : parseDateSafeUtc(fromDate) || new Date()).getTime();
  // Step forward in WIB minutes cleanly (up to 366 days ahead for sparse schedules).
  const startMinWib = Math.floor((startUtcMs + JAKARTA_OFFSET_MS) / 60000) + 1;
  const maxIterations = 366 * 24 * 60;
  for (let i = 0; i < maxIterations; i += 1) {
    const candWibMs = (startMinWib + i) * 60000;
    const d = new Date(candWibMs);
    const mon = d.getUTCMonth() + 1;
    if (!parsed.monSet.has(mon)) continue;
    const dom = d.getUTCDate();
    const dow = d.getUTCDay();
    const domMatch = parsed.domSet.has(dom);
    const dowMatch = parsed.dowSet.has(dow);
    const dayMatch =
      !parsed.domWild && !parsed.dowWild ? domMatch || dowMatch : domMatch && dowMatch;
    if (!dayMatch) continue;
    if (!parsed.hrSet.has(d.getUTCHours())) continue;
    if (!parsed.minSet.has(d.getUTCMinutes())) continue;
    return new Date(candWibMs - JAKARTA_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
  }
  return null;
}

function computeNextRecurrence(currentDateStr, recurrence, options = {}) {
  if (recurrence === 'cron' && options.cronExpression) {
    const baseParsed = parseDateSafeUtc(currentDateStr) || new Date();
    const refMs = options.advancePast
      ? options.advancePast instanceof Date
        ? options.advancePast.getTime()
        : new Date(options.advancePast).getTime()
      : baseParsed.getTime();
    const effectiveBase = Number.isFinite(refMs) && refMs > baseParsed.getTime() ? new Date(refMs) : baseParsed;
    return computeNextCronRun(options.cronExpression, { fromDate: effectiveBase });
  }
  const parsed = parseDateSafeUtc(currentDateStr);
  if (!parsed) return null;

  // Shift into WIB calendar coordinates so monthly/daily rollovers align with Asia/Jakarta days.
  const wibDt = new Date(parsed.getTime() + JAKARTA_OFFSET_MS);
  const anchorDay = wibDt.getUTCDate();
  if (!advanceJakartaOnce(wibDt, recurrence, anchorDay)) {
    return null;
  }

  if (options.advancePast) {
    const refMs =
      options.advancePast instanceof Date
        ? options.advancePast.getTime()
        : new Date(options.advancePast).getTime();
    if (Number.isFinite(refMs) && wibDt.getTime() - JAKARTA_OFFSET_MS <= refMs) {
      if (recurrence === 'daily' || recurrence === 'weekly') {
        const stepMs = (recurrence === 'weekly' ? 7 : 1) * 24 * 60 * 60 * 1000;
        const currentUtcMs = wibDt.getTime() - JAKARTA_OFFSET_MS;
        const behindSteps = Math.floor((refMs - currentUtcMs) / stepMs) + 1;
        wibDt.setTime(wibDt.getTime() + behindSteps * stepMs);
      } else {
        for (let guard = 0; guard < 240 && wibDt.getTime() - JAKARTA_OFFSET_MS <= refMs; guard += 1) {
          advanceJakartaOnce(wibDt, recurrence, anchorDay);
        }
      }
    }
  }

  const nextUtc = new Date(wibDt.getTime() - JAKARTA_OFFSET_MS);
  return nextUtc.toISOString().slice(0, 19).replace('T', ' ');
}

function isWithinTimeRange(startHHMM, endHHMM, now = new Date(), { equalMeansFullDay = false } = {}) {
  const parseMinutes = (hhmm) => {
    const [h, m] = String(hhmm || '').split(':').map((n) => Number(n));
    if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
    return ((h % 24) * 60) + (m % 60);
  };

  const startMin = parseMinutes(startHHMM);
  const endMin = parseMinutes(endHHMM);
  if (startMin === null || endMin === null) return false;
  if (startMin === endMin) return Boolean(equalMeansFullDay);

  const { hour, minute } = getJakartaParts(now);
  const currentMin = (hour * 60) + Number(minute);

  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}

function isWithinQuietHours(startHHMM = '21:00', endHHMM = '07:00', now = new Date()) {
  return isWithinTimeRange(startHHMM, endHHMM, now, { equalMeansFullDay: false });
}

function isWithinActiveWindow(startHHMM, endHHMM, now = new Date()) {
  if (!startHHMM || !endHHMM) return true;
  return isWithinTimeRange(startHHMM, endHHMM, now, { equalMeansFullDay: true });
}

function isWithinActiveDays(activeDays, now = new Date()) {
  if (!activeDays || (Array.isArray(activeDays) && activeDays.length === 0)) return true;
  const rawList = Array.isArray(activeDays)
    ? activeDays
    : String(activeDays || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
  if (rawList.length === 0) return true;
  const validDays = new Set(rawList.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6));
  if (validDays.size === 0) return true;
  const { dayIndex } = getJakartaParts(now);
  return validDays.has(dayIndex);
}

function validateSafeRegexPattern(rawPattern) {
  const pattern = String(rawPattern || '').trim();
  if (!pattern) {
    return { ok: false, error: 'Pola regex tidak boleh kosong' };
  }
  if (pattern.length > 256) {
    return { ok: false, error: 'Pola regex maksimal 256 karakter' };
  }
  // Guard against common nested-quantifier ReDoS patterns.
  if (
    /\((?:[^()\\]|\\.)*[+*{](?:[^()\\]|\\.)*\)\s*[+*{]/.test(pattern) ||
    /\\[1-9]/.test(pattern)
  ) {
    return { ok: false, error: 'Pola regex terlalu kompleks atau berisiko nested quantifier (ReDoS)' };
  }
  try {
    const compiled = new RegExp(pattern, 'i');
    return { ok: true, regex: compiled };
  } catch (err) {
    return { ok: false, error: `Pola regex tidak valid: ${err.message}` };
  }
}

function getQuietHoursResumeDelayMs(startHHMM = '21:00', endHHMM = '07:00', now = new Date()) {
  if (!isWithinQuietHours(startHHMM, endHHMM, now)) return 0;
  const [eh, em] = String(endHHMM || '07:00').split(':').map((n) => Number(n));
  if (!Number.isFinite(eh) || !Number.isFinite(em)) return 5 * 60 * 1000;
  const endMin = ((eh % 24) * 60) + (em % 60);
  const { hour, minute } = getJakartaParts(now);
  const curMin = (hour * 60) + Number(minute);
  let diffMin = endMin - curMin;
  if (diffMin <= 0) diffMin += 24 * 60;
  return Math.max(60_000, diffMin * 60_000 + 5000);
}

module.exports = {
  BUILTIN_VAR_NAMES,
  getGreetingTimeWord,
  getBuiltInTokens,
  interpolateVariables,
  resolveSpintax,
  normalizeVariantPool,
  pickVariant,
  composeMessage,
  previewVariations,
  extractVariableNames,
  computeTypingDelayMs,
  validateCronExpression,
  computeNextCronRun,
  computeNextRecurrence,
  isWithinQuietHours,
  isWithinActiveWindow,
  isWithinActiveDays,
  validateSafeRegexPattern,
  getQuietHoursResumeDelayMs,
};
