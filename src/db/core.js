'use strict';

const fs = require('fs');
const path = require('path');

const state = {
  dbInstance: null,
  currentDbPath: null,
  fts5Available: false,
  settingsCache: new Map(),
  settingsCacheLoaded: false,
  summaryStatsCache: new Map(),
  analyticsCache: new Map(),
  messageTokenDefaultsCache: new Map(),
};

let initDbFn = null;

function registerInitDb(fn) {
  initDbFn = fn;
}

function getDb() {
  if (!state.dbInstance) {
    if (typeof initDbFn !== 'function') {
      throw new Error('Database schema initializer not registered');
    }
    return initDbFn();
  }
  return state.dbInstance;
}

function setDbState({ dbInstance, currentDbPath, fts5Available }) {
  if (dbInstance !== undefined) state.dbInstance = dbInstance;
  if (currentDbPath !== undefined) state.currentDbPath = currentDbPath;
  if (fts5Available !== undefined) state.fts5Available = Boolean(fts5Available);
}

function isFts5Available() {
  return Boolean(state.fts5Available);
}

function closeDb() {
  state.fts5Available = false;
  state.settingsCache.clear();
  state.settingsCacheLoaded = false;
  state.summaryStatsCache.clear();
  state.analyticsCache.clear();
  state.messageTokenDefaultsCache.clear();
  if (state.dbInstance) {
    try {
      state.dbInstance.pragma('wal_checkpoint(TRUNCATE)');
      state.dbInstance.pragma('optimize');
    } catch {
      // Ignore on in-memory or read-only DBs.
    }
    state.dbInstance.close();
    state.dbInstance = null;
  }
}

function isDbOpen() {
  return Boolean(state.dbInstance && state.dbInstance.open !== false);
}

function pingDb() {
  if (!isDbOpen()) return false;
  try {
    state.dbInstance.prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}

const SUMMARY_STATS_TTL_MS = 1500;

function invalidateGatewaySummaryStatsCache() {
  state.summaryStatsCache.clear();
  state.analyticsCache.clear();
  notifyMetricsMutation();
  const role = String(process.env.GATEWAY_ROLE || 'all').trim().toLowerCase();
  if (role !== 'all' || process.env.GATEWAY_CLUSTER === 'true') {
    publishRuntimeCacheInvalidation('summary');
  }
}


function invalidateMessageTokenCache() {
  state.messageTokenDefaultsCache.clear();
  const role = String(process.env.GATEWAY_ROLE || 'all').trim().toLowerCase();
  if (role !== 'all' || process.env.GATEWAY_CLUSTER === 'true') {
    publishRuntimeCacheInvalidation('tokens');
  }
}


let cacheInvalidationPublisher = null;
let customSynonymsInvalidator = null;
let auditLogObserver = null;
let campaignTouchedObserver = null;
let metricsMutationObserver = null;

function setCacheInvalidationPublisher(fn) {
  cacheInvalidationPublisher = typeof fn === 'function' ? fn : null;
}

function setCustomSynonymsInvalidator(fn) {
  customSynonymsInvalidator = typeof fn === 'function' ? fn : null;
}

function setAuditLogObserver(fn) {
  auditLogObserver = typeof fn === 'function' ? fn : null;
}

function setCampaignTouchedObserver(fn) {
  campaignTouchedObserver = typeof fn === 'function' ? fn : null;
}

function setMetricsMutationObserver(fn) {
  metricsMutationObserver = typeof fn === 'function' ? fn : null;
}

function notifyAuditLogCreated(row) {
  if (auditLogObserver && row) {
    try {
      auditLogObserver(row);
    } catch {}
  }
}

function notifyCampaignsTouched(campaignIds) {
  if (campaignTouchedObserver && campaignIds && (campaignIds.size > 0 || (Array.isArray(campaignIds) && campaignIds.length > 0))) {
    try {
      campaignTouchedObserver(campaignIds);
    } catch {}
  }
}

function notifyMetricsMutation() {
  if (metricsMutationObserver) {
    try {
      metricsMutationObserver();
    } catch {}
  }
}

function publishRuntimeCacheInvalidation(scope = 'all') {
  if (cacheInvalidationPublisher) {
    try {
      cacheInvalidationPublisher(scope);
    } catch {}
  }
}

function invalidateRuntimeCaches(scope = 'all') {
  if (scope === 'all' || scope === 'summary' || scope === 'analytics') {
    state.summaryStatsCache.clear();
    state.analyticsCache.clear();
  }
  if (scope === 'all' || scope === 'tokens') {
    invalidateMessageTokenCache();
  }
  if (scope === 'all' || scope === 'settings') {
    state.settingsCache.clear();
    state.settingsCacheLoaded = false;
  }
  if (scope === 'all' || scope === 'synonyms') {
    global.__waCustomSynonymsVersion = (global.__waCustomSynonymsVersion || 0) + 1;
    if (customSynonymsInvalidator) {
      try {
        customSynonymsInvalidator();
      } catch {}
    }
  }
}


function parseStrictBoolean(val, fallback = undefined) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (val === 1) return true;
    if (val === 0) return false;
    return fallback;
  }
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}


function normalizeSqliteDateStr(raw) {
  const str = String(raw || '').trim();
  if (!str) return str;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) return str;
  let iso = str.includes('T') ? str : str.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(iso)) {
    iso = `${iso}Z`;
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return str;
  return dt.toISOString().slice(0, 19).replace('T', ' ');
}


function buildPaginationMeta(total, page, limit, maxLimit = 200) {
  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 25), 1), maxLimit);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(Math.max(Math.floor(Number(page) || 1), 1), totalPages);
  return { total, page: safePage, limit: safeLimit, totalPages, offset: (safePage - 1) * safeLimit };
}


function escapeLikePattern(raw) {
  return String(raw || '').replace(/[\\%_]/g, '\\$&');
}


function ensureDirectoryForFile(filePath) {
  if (!filePath || filePath === ':memory:') return;
  const dir = path.dirname(path.resolve(filePath));
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}


function ensureColumn(db, tableName, columnName, columnDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some((c) => c.name === columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef}`);
  }
}


function buildFts5MatchExpr(rawQuery) {
  const clean = String(rawQuery || '').trim();
  if (!clean) return null;
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  // Trigram tokenizer requires at least 3 codepoints per search token.
  if (!tokens.every((t) => Array.from(t).length >= 3)) {
    return null;
  }
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}


function parseJsonSafe(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}


function getWibTodayUtcBounds() {
  const nowWib = new Date(Date.now() + 7 * 3600 * 1000);
  const wibYmd = nowWib.toISOString().slice(0, 10);
  const startMs = Date.parse(`${wibYmd}T00:00:00.000+07:00`);
  return {
    wibYmd,
    startMs,
    startUtc: new Date(startMs).toISOString().slice(0, 19).replace('T', ' '),
    endUtc: new Date(startMs + 86400_000).toISOString().slice(0, 19).replace('T', ' '),
  };
}


function appendWibDateRangeClauses(clauses, params, colExpr, dateFrom, dateTo) {
  if (dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom).trim())) {
    const startMs = Date.parse(`${String(dateFrom).trim()}T00:00:00.000+07:00`);
    if (Number.isFinite(startMs)) {
      clauses.push(`${colExpr} >= @dateFromStart`);
      params.dateFromStart = new Date(startMs).toISOString().slice(0, 19).replace('T', ' ');
    }
  }
  if (dateTo && /^\d{4}-\d{2}-\d{2}$/.test(String(dateTo).trim())) {
    const endMs = Date.parse(`${String(dateTo).trim()}T23:59:59.999+07:00`);
    if (Number.isFinite(endMs)) {
      clauses.push(`${colExpr} <= @dateToEnd`);
      params.dateToEnd = new Date(endMs).toISOString().slice(0, 19).replace('T', ' ');
    }
  }
}


function canonicalPeerKey(rawTarget) {
  const str = String(rawTarget || '').trim();
  if (!str) return '';
  if (str.endsWith('@g.us') || str.endsWith('@lid') || str.endsWith('@newsletter')) return str;
  let digits = str.split('@')[0].replace(/\D/g, '');
  if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
  return digits || str;
}


function hydrateMediaItems(row, urlField = 'media_url', mimeField = 'media_mime', filenameField = 'media_filename') {
  if (!row) return [];
  const parsed = parseJsonSafe(row.media_items_json || '[]', []);
  if (Array.isArray(parsed) && parsed.length > 0) {
    return parsed.filter((it) => it && typeof it === 'object' && (it.url || it.mediaUrl || it.mediaRef));
  }
  if (row[urlField]) {
    return [
      {
        url: row[urlField],
        mimetype: row[mimeField] || null,
        filename: row[filenameField] || null,
      },
    ];
  }
  return [];
}


function ensureSettingsCache(db) {
  if (state.settingsCacheLoaded) return;
  const rows = db.prepare('SELECT key, value FROM gateway_settings ORDER BY key ASC').all();
  state.settingsCache.clear();
  for (const r of rows) {
    state.settingsCache.set(r.key, r.value);
  }
  state.settingsCacheLoaded = true;
}


function getGatewaySetting(key, fallback = null) {
  if (!state.dbInstance) return fallback;
  ensureSettingsCache(state.dbInstance);
  return state.settingsCache.has(key) ? state.settingsCache.get(key) : fallback;
}


function getAllGatewaySettings() {
  const db = getDb();
  ensureSettingsCache(db);
  const map = {};
  for (const [k, v] of state.settingsCache.entries()) {
    map[k] = v;
  }
  return map;
}


function setGatewaySettings(entries = {}) {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO gateway_settings (key, value, updated_at)
     VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  );
  const pendingCacheUpdates = [];
  const tx = db.transaction((obj) => {
    for (const [k, v] of Object.entries(obj)) {
      const strVal = String(v);
      stmt.run(k, strVal);
      pendingCacheUpdates.push([k, strVal]);
    }
  });
  ensureSettingsCache(db);
  tx(entries);
  for (const [k, strVal] of pendingCacheUpdates) {
    state.settingsCache.set(k, strVal);
  }
  publishRuntimeCacheInvalidation('settings');
  return getAllGatewaySettings();
}


function getDbStatsMeta() {
  if (!state.currentDbPath || state.currentDbPath === ':memory:') {
    return { path: ':memory:', sizeBytes: 0, walBytes: 0 };
  }
  let mainBytes = 0;
  let walBytes = 0;
  try {
    mainBytes = fs.statSync(state.currentDbPath).size;
  } catch {
    // Ignore missing db file
  }
  try {
    walBytes = fs.statSync(`${state.currentDbPath}-wal`).size;
  } catch {
    // Ignore missing -wal file
  }
  return { path: state.currentDbPath, sizeBytes: mainBytes + walBytes, walBytes };
}


module.exports = {
  state,
  registerInitDb,
  setDbState,
  getDb,
  closeDb,
  isDbOpen,
  pingDb,
  isFts5Available,
  SUMMARY_STATS_TTL_MS,
  invalidateGatewaySummaryStatsCache,
  invalidateMessageTokenCache,
  invalidateRuntimeCaches,
  setCacheInvalidationPublisher,
  setCustomSynonymsInvalidator,
  setAuditLogObserver,
  setCampaignTouchedObserver,
  setMetricsMutationObserver,
  notifyAuditLogCreated,
  notifyCampaignsTouched,
  notifyMetricsMutation,
  publishRuntimeCacheInvalidation,
  parseStrictBoolean,
  normalizeSqliteDateStr,
  buildPaginationMeta,
  escapeLikePattern,
  buildFts5MatchExpr,
  ensureDirectoryForFile,
  ensureColumn,
  parseJsonSafe,
  getWibTodayUtcBounds,
  appendWibDateRangeClauses,
  canonicalPeerKey,
  hydrateMediaItems,
  ensureSettingsCache,
  getGatewaySetting,
  getAllGatewaySettings,
  setGatewaySettings,
  getDbStatsMeta,
};
