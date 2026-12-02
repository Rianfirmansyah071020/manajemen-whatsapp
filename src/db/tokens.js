'use strict';

const core = require('./core');

const {
  getDb,
  isDbOpen,
  invalidateGatewaySummaryStatsCache,
  invalidateMessageTokenCache,
  parseStrictBoolean,
  normalizeSqliteDateStr,
  buildPaginationMeta,
  escapeLikePattern,
  parseJsonSafe,
  getWibTodayUtcBounds,
  canonicalPeerKey,
  hydrateMediaItems,
  ensureColumn,
  ensureDirectoryForFile,
  getGatewaySetting,
} = core;

const DEFAULT_MESSAGE_TOKENS = [
  {
    label: '{{sapaan_waktu}}',
    token_text: '{{sapaan_waktu}}',
    var_key: null,
    default_value: null,
    category: 'waktu',
    description: 'Sapaan otomatis WIB (pagi, siang, sore, malam)',
    sort_order: 10,
  },
  {
    label: '{{nama|Bapak/Ibu}}',
    token_text: '{{nama|Bapak/Ibu}}',
    var_key: null,
    default_value: null,
    category: 'kontak',
    description: 'Nama kontak penerima dengan cadangan Bapak/Ibu',
    sort_order: 20,
  },
  {
    label: '{{tanggal_hari_ini}}',
    token_text: '{{tanggal_hari_ini}}',
    var_key: null,
    default_value: null,
    category: 'waktu',
    description: 'Tanggal hari ini format DD/MM/YYYY WIB',
    sort_order: 30,
  },
  {
    label: '{{hari}}',
    token_text: '{{hari}}',
    var_key: null,
    default_value: null,
    category: 'waktu',
    description: 'Nama hari saat ini dalam Bahasa Indonesia',
    sort_order: 40,
  },
  {
    label: '{{jam}}',
    token_text: '{{jam}}',
    var_key: null,
    default_value: null,
    category: 'waktu',
    description: 'Jam saat ini format HH.MM WIB',
    sort_order: 50,
  },
  {
    label: '{{nama_akun}}',
    token_text: '{{nama_akun}}',
    var_key: null,
    default_value: null,
    category: 'akun',
    description: 'Nama akun WhatsApp pengirim',
    sort_order: 60,
  },
  {
    label: 'Spintax Salam',
    token_text: '{Halo|Selamat {{sapaan_waktu}}|Assalamualaikum}',
    var_key: null,
    default_value: null,
    category: 'spintax',
    description: 'Pilihan salam acak agar kalimat lebih alami',
    sort_order: 70,
  },
  {
    label: 'Salam Islami',
    token_text: '{Assalamualaikum Warahmatullahi Wabarakatuh|Assalamualaikum Wr. Wb.|Selamat {{sapaan_waktu}}}',
    var_key: null,
    default_value: null,
    category: 'spintax',
    description: 'Variasi salam pembuka Islami / umum secara acak',
    sort_order: 80,
  },
  {
    label: '{{nama_rs}}',
    token_text: '{{nama_rs}}',
    var_key: 'nama_rs',
    default_value: 'RSUD Prof. H. Muhammad Yamin, S.H. Pariaman',
    category: 'identitas',
    description: 'Nama resmi rumah sakit (otomatis terisi saat kirim)',
    sort_order: 90,
  },
  {
    label: '{{footer_rsud}}',
    token_text: '{{footer_rsud}}',
    var_key: 'footer_rsud',
    default_value: 'RSUD Pariaman - Layanan Informasi Pasien',
    category: 'identitas',
    description: 'Identitas instansi untuk catatan kaki pesan',
    sort_order: 100,
  },
  {
    label: '{{poli|Poliklinik}}',
    token_text: '{{poli|Poliklinik}}',
    var_key: 'poli',
    default_value: 'Poliklinik Rawat Jalan',
    category: 'layanan',
    description: 'Nama poliklinik tujuan (mengambil dari data kontak/CSV jika ada)',
    sort_order: 110,
  },
  {
    label: '{{nomor_cs}}',
    token_text: '{{nomor_cs}}',
    var_key: 'nomor_cs',
    default_value: '0811-6600-000',
    category: 'layanan',
    description: 'Nomor pusat informasi & pengaduan pasien',
    sort_order: 120,
  },
  {
    label: '{{jam_pendaftaran}}',
    token_text: '{{jam_pendaftaran}}',
    var_key: 'jam_pendaftaran',
    default_value: 'Senin-Jumat pukul 07.30 - 12.00 WIB',
    category: 'layanan',
    description: 'Jam operasional loket pendaftaran poliklinik',
    sort_order: 130,
  },
  {
    label: '{{alamat_rs}}',
    token_text: '{{alamat_rs}}',
    var_key: 'alamat_rs',
    default_value: 'Jl. Prof. M. Yamin SH No. 5, Pariaman',
    category: 'identitas',
    description: 'Alamat lengkap lokasi rumah sakit',
    sort_order: 140,
  },
  {
    label: 'Spintax Penutup',
    token_text: '{Terima kasih atas perhatian Bapak/Ibu.|Mohon hadir 15 menit sebelum jadwal pelayanan.|Semoga lekas sembuh dan sehat selalu.}',
    var_key: null,
    default_value: null,
    category: 'spintax',
    description: 'Kalimat penutup ramah dengan variasi acak anti-bot',
    sort_order: 150,
  },
  {
    label: 'Catatan Opt-Out',
    token_text: 'Balas *STOP* jika tidak ingin menerima pesan pengingat ini.',
    var_key: null,
    default_value: null,
    category: 'kepatuhan',
    description: 'Pemberitahuan berhenti berlangganan broadcast sesuai etika WA',
    sort_order: 160,
  },
];


function seedDefaultMessageTokensInDb(targetDb, { minSortOrder = null } = {}) {
  const findExisting = targetDb.prepare(
    'SELECT id FROM message_tokens WHERE session_id IS NULL AND is_system = 1 AND token_text = ? LIMIT 1'
  );
  const insertStmt = targetDb.prepare(
    `INSERT INTO message_tokens (
       owner_user_id, session_id, label, token_text, var_key, default_value,
       category, description, sort_order, is_shared, is_system
     ) VALUES (NULL, NULL, @label, @token_text, @var_key, @default_value, @category, @description, @sort_order, 1, 1)`
  );
  let addedCount = 0;
  const tx = targetDb.transaction(() => {
    for (const preset of DEFAULT_MESSAGE_TOKENS) {
      if (minSortOrder !== null && Number(preset.sort_order ?? 0) < Number(minSortOrder)) {
        continue;
      }
      if (!findExisting.get(preset.token_text)) {
        insertStmt.run(preset);
        addedCount += 1;
      }
    }
  });
  tx();
  return addedCount;
}


function hydrateMessageToken(row) {
  if (!row) return null;
  return {
    ...row,
    sort_order: Number(row.sort_order ?? 100),
    is_shared: Boolean(row.is_shared),
    is_system: Boolean(row.is_system),
  };
}


function createMessageToken({
  owner_user_id = null,
  session_id = null,
  label,
  token_text,
  var_key = null,
  default_value = null,
  category = 'umum',
  description = null,
  sort_order = 100,
  is_shared = true,
  is_system = false,
}) {
  const db = getDb();
  const cleanVarKey = var_key ? String(var_key).trim().toLowerCase() : null;
  const cleanDefault = default_value !== undefined && default_value !== null && String(default_value).trim() !== ''
    ? String(default_value).trim()
    : null;
  const info = db
    .prepare(
      `INSERT INTO message_tokens (
         owner_user_id, session_id, label, token_text, var_key, default_value,
         category, description, sort_order, is_shared, is_system
       ) VALUES (
         @owner_user_id, @session_id, @label, @token_text, @var_key, @default_value,
         @category, @description, @sort_order, @is_shared, @is_system
       )`
    )
    .run({
      owner_user_id,
      session_id: session_id || null,
      label: String(label || '').trim(),
      token_text: String(token_text || '').trim(),
      var_key: cleanVarKey,
      default_value: cleanDefault,
      category: String(category || 'umum').trim() || 'umum',
      description: description ? String(description).trim() : null,
      sort_order: Number.isFinite(Number(sort_order)) ? Math.round(Number(sort_order)) : 100,
      is_shared: is_shared ? 1 : 0,
      is_system: is_system ? 1 : 0,
    });
  invalidateMessageTokenCache();
  return getMessageTokenById(info.lastInsertRowid);
}


function getMessageTokenById(id) {
  const db = getDb();
  return hydrateMessageToken(
    db.prepare('SELECT * FROM message_tokens WHERE id = ?').get(Number(id)) || null
  );
}


function buildMessageTokenVisibilityClause(
  { userId = null, isAdmin = false, accessibleSessionIds = null } = {},
  params = {}
) {
  if (isAdmin) return null;
  const visibility = ['(session_id IS NULL AND is_shared = 1)'];
  if (userId) {
    visibility.push('owner_user_id = @uid');
    params.uid = Number(userId);
  }
  if (Array.isArray(accessibleSessionIds) && accessibleSessionIds.length > 0) {
    const ph = accessibleSessionIds.map((_, idx) => `@mtsid_${idx}`);
    accessibleSessionIds.forEach((sid, idx) => {
      params[`mtsid_${idx}`] = sid;
    });
    const sessionAccessExpr = userId ? '(is_shared = 1 OR owner_user_id IS NULL OR owner_user_id = @uid)' : '1 = 1';
    visibility.push(`(session_id IS NOT NULL AND session_id IN (${ph.join(', ')}) AND ${sessionAccessExpr})`);
  }
  return `(${visibility.join(' OR ')})`;
}


function queryMessageTokens({
  userId = null,
  isAdmin = false,
  accessibleSessionIds = null,
  session_id = '',
  include_global = true,
  q = '',
  category = '',
  page = 1,
  limit = 25,
} = {}) {
  const db = getDb();
  const clauses = [];
  const params = {};

  const vis = buildMessageTokenVisibilityClause({ userId, isAdmin, accessibleSessionIds }, params);
  if (vis) clauses.push(vis);

  const filterSid = String(session_id || '').trim();
  if (filterSid === '__global__') {
    clauses.push('session_id IS NULL');
  } else if (filterSid) {
    clauses.push(include_global ? '(session_id = @filter_session_id OR session_id IS NULL)' : 'session_id = @filter_session_id');
    params.filter_session_id = filterSid;
  }

  if (category && String(category).trim()) {
    clauses.push('LOWER(category) = LOWER(@category)');
    params.category = String(category).trim();
  }

  if (q && String(q).trim()) {
    clauses.push(
      "(label LIKE @q ESCAPE '\\' OR token_text LIKE @q ESCAPE '\\' OR COALESCE(var_key, '') LIKE @q ESCAPE '\\' OR COALESCE(default_value, '') LIKE @q ESCAPE '\\' OR category LIKE @q ESCAPE '\\' OR COALESCE(description, '') LIKE @q ESCAPE '\\')"
    );
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM message_tokens ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(
      `SELECT * FROM message_tokens ${whereSql} ORDER BY sort_order ASC, id ASC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset })
    .map(hydrateMessageToken);

  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function updateMessageToken(id, fields = {}) {
  const db = getDb();
  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };
  for (const key of ['label', 'token_text', 'category', 'description', 'session_id', 'var_key', 'default_value']) {
    if (fields[key] !== undefined) {
      sets.push(`${key} = @${key}`);
      if (key === 'var_key') {
        params[key] = fields[key] ? String(fields[key]).trim().toLowerCase() : null;
      } else if (key === 'session_id' || key === 'description' || key === 'default_value') {
        params[key] = fields[key] !== null && String(fields[key]).trim() !== '' ? String(fields[key]).trim() : null;
      } else if (key === 'category') {
        params[key] = String(fields[key] || 'umum').trim() || 'umum';
      } else {
        params[key] = String(fields[key] || '').trim();
      }
    }
  }
  if (fields.sort_order !== undefined) {
    sets.push('sort_order = @sort_order');
    params.sort_order = Number.isFinite(Number(fields.sort_order)) ? Math.round(Number(fields.sort_order)) : 100;
  }
  if (fields.is_shared !== undefined) {
    sets.push('is_shared = @is_shared');
    params.is_shared = fields.is_shared ? 1 : 0;
  }
  db.prepare(`UPDATE message_tokens SET ${sets.join(', ')} WHERE id = @id`).run(params);
  invalidateMessageTokenCache();
  return getMessageTokenById(id);
}


function deleteMessageToken(id) {
  const db = getDb();
  const deleted = db.prepare('DELETE FROM message_tokens WHERE id = ?').run(Number(id)).changes > 0;
  if (deleted) invalidateMessageTokenCache();
  return deleted;
}


function restoreDefaultMessageTokens() {
  const db = getDb();
  const addedCount = seedDefaultMessageTokensInDb(db);
  if (addedCount > 0) invalidateMessageTokenCache();
  return { addedCount, totalSystemDefaults: DEFAULT_MESSAGE_TOKENS.length };
}


function getResolvedCustomTokenDefaults(sessionId = null) {
  const cacheKey = sessionId ? String(sessionId) : '__global__';
  if (core.state.messageTokenDefaultsCache.has(cacheKey)) {
    return core.state.messageTokenDefaultsCache.get(cacheKey);
  }
  const db = getDb();
  const rows = sessionId
    ? db
        .prepare(
          `SELECT session_id, var_key, default_value
           FROM message_tokens
           WHERE var_key IS NOT NULL AND TRIM(var_key) != ''
             AND default_value IS NOT NULL AND TRIM(default_value) != ''
             AND ((session_id IS NULL AND is_shared = 1) OR session_id = ?)
           ORDER BY CASE WHEN session_id IS NULL THEN 0 ELSE 1 END ASC, sort_order ASC, id ASC`
        )
        .all(String(sessionId))
    : db
        .prepare(
          `SELECT session_id, var_key, default_value
           FROM message_tokens
           WHERE var_key IS NOT NULL AND TRIM(var_key) != ''
             AND default_value IS NOT NULL AND TRIM(default_value) != ''
             AND session_id IS NULL AND is_shared = 1
           ORDER BY sort_order ASC, id ASC`
        )
        .all();

  const resolved = {};
  for (const r of rows) {
    const k = String(r.var_key || '').trim().toLowerCase();
    const v = String(r.default_value || '').trim();
    if (k && v) {
      resolved[k] = v;
    }
  }
  core.state.messageTokenDefaultsCache.set(cacheKey, resolved);
  return resolved;
}


module.exports = {
  createMessageToken,
  getMessageTokenById,
  queryMessageTokens,
  updateMessageToken,
  deleteMessageToken,
  restoreDefaultMessageTokens,
  getResolvedCustomTokenDefaults,
  seedDefaultMessageTokensInDb,
};
