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

function hydrateContact(row, tags = []) {
  if (!row) return null;
  const cf = parseJsonSafe(row.custom_fields_json || '{}', {});
  return {
    ...row,
    custom_fields: typeof cf === 'object' && cf && !Array.isArray(cf) ? cf : {},
    is_opted_out: Boolean(row.is_opted_out),
    tags,
  };
}


function getTagsMapForContactIds(contactIds = []) {
  const db = getDb();
  const map = new Map();
  if (!Array.isArray(contactIds) || contactIds.length === 0) return map;
  const chunkSize = 400;
  for (let i = 0; i < contactIds.length; i += chunkSize) {
    const chunk = contactIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT m.contact_id, t.id, t.name, t.color
         FROM session_contact_tag_map m
         JOIN session_contact_tags t ON t.id = m.tag_id
         WHERE m.contact_id IN (${placeholders})
         ORDER BY t.name ASC`
      )
      .all(...chunk);
    for (const r of rows) {
      if (!map.has(r.contact_id)) map.set(r.contact_id, []);
      map.get(r.contact_id).push({ id: r.id, name: r.name, color: r.color });
    }
  }
  return map;
}


function createContactTag({ session_id, name, color = 'emerald' }) {
  const db = getDb();
  const cleanName = String(name || '').trim();
  const existing = db
    .prepare('SELECT * FROM session_contact_tags WHERE session_id = ? AND lower(name) = lower(?)')
    .get(session_id, cleanName);
  if (existing) return existing;
  const info = db
    .prepare('INSERT INTO session_contact_tags (session_id, name, color) VALUES (?, ?, ?)')
    .run(session_id, cleanName, color || 'emerald');
  return getContactTagById(info.lastInsertRowid);
}


function getContactTagById(id) {
  const db = getDb();
  return db.prepare('SELECT * FROM session_contact_tags WHERE id = ?').get(Number(id)) || null;
}


function listContactTags(sessionId) {
  const db = getDb();
  return db
    .prepare(
      `SELECT t.*, COUNT(m.contact_id) AS contact_count
       FROM session_contact_tags t
       LEFT JOIN session_contact_tag_map m ON m.tag_id = t.id
       WHERE t.session_id = ?
       GROUP BY t.id
       ORDER BY t.name ASC`
    )
    .all(sessionId);
}


function deleteContactTag(id) {
  const db = getDb();
  return db.prepare('DELETE FROM session_contact_tags WHERE id = ?').run(Number(id)).changes > 0;
}


function updateContactTag(id, fields = {}) {
  const db = getDb();
  const existing = getContactTagById(id);
  if (!existing) return null;
  const nextName = fields.name !== undefined ? String(fields.name).trim() : existing.name;
  const nextColor = fields.color !== undefined ? String(fields.color).trim() || 'emerald' : existing.color;
  db.prepare('UPDATE session_contact_tags SET name = ?, color = ? WHERE id = ?').run(
    nextName,
    nextColor,
    Number(id)
  );
  return getContactTagById(id);
}


function setContactTags(contactId, sessionId, tagIds = []) {
  const db = getDb();
  const cleanIds = Array.from(new Set((tagIds || []).map((n) => Number(n)).filter((n) => n > 0)));
  const delStmt = db.prepare('DELETE FROM session_contact_tag_map WHERE contact_id = ?');
  const validStmt =
    cleanIds.length > 0
      ? db.prepare('SELECT id FROM session_contact_tags WHERE id = ? AND session_id = ?')
      : null;
  const insStmt =
    cleanIds.length > 0
      ? db.prepare('INSERT OR IGNORE INTO session_contact_tag_map (contact_id, tag_id) VALUES (?, ?)')
      : null;

  const tx = db.transaction(() => {
    delStmt.run(Number(contactId));
    if (cleanIds.length === 0) return;
    for (const tid of cleanIds) {
      if (validStmt.get(tid, sessionId)) {
        insStmt.run(Number(contactId), tid);
      }
    }
  });
  tx();
}


function upsertSessionContact({
  session_id,
  phone_number,
  name = '',
  notes = null,
  custom_fields = {},
  is_opted_out = false,
  source = 'manual',
  tagIds = null,
}) {
  const db = getDb();
  const cleanPhone = String(phone_number || '').trim();
  const cfJson = JSON.stringify(
    custom_fields && typeof custom_fields === 'object' && !Array.isArray(custom_fields) ? custom_fields : {}
  );

  const tx = db.transaction(() => {
    const existing = db
      .prepare('SELECT * FROM session_contacts WHERE session_id = ? AND phone_number = ?')
      .get(session_id, cleanPhone);

    let contactId;
    if (existing) {
      const mergedFields = {
        ...parseJsonSafe(existing.custom_fields_json || '{}', {}),
        ...(custom_fields && typeof custom_fields === 'object' ? custom_fields : {}),
      };
      db.prepare(
        `UPDATE session_contacts
         SET name = @name,
             notes = @notes,
             custom_fields_json = @custom_fields_json,
             is_opted_out = @is_opted_out,
             updated_at = datetime('now')
         WHERE id = @id`
      ).run({
        id: existing.id,
        name: String(name || '').trim() || existing.name || '',
        notes: notes !== undefined && notes !== null ? String(notes).trim() : existing.notes,
        custom_fields_json: JSON.stringify(mergedFields),
        is_opted_out:
          is_opted_out !== null && is_opted_out !== undefined
            ? is_opted_out
              ? 1
              : 0
            : Number(existing.is_opted_out ? 1 : 0),
      });
      contactId = existing.id;
    } else {
      const info = db
        .prepare(
          `INSERT INTO session_contacts (
             session_id, phone_number, name, notes, custom_fields_json, is_opted_out, source
           ) VALUES (@session_id, @phone_number, @name, @notes, @custom_fields_json, @is_opted_out, @source)`
        )
        .run({
          session_id,
          phone_number: cleanPhone,
          name: String(name || '').trim(),
          notes: notes ? String(notes).trim() : null,
          custom_fields_json: cfJson,
          is_opted_out: is_opted_out ? 1 : 0,
          source: source || 'manual',
        });
      contactId = Number(info.lastInsertRowid);
    }

    if (Array.isArray(tagIds)) {
      setContactTags(contactId, session_id, tagIds);
    }
    return contactId;
  });

  const cid = tx();
  return getSessionContactById(cid);
}


function bulkUpsertSessionContacts(sessionId, items = [], { tagId = null, source = 'csv' } = {}) {
  const db = getDb();
  let upserted = 0;

  const findStmt = db.prepare(
    'SELECT id, name, notes, custom_fields_json FROM session_contacts WHERE session_id = ? AND phone_number = ?'
  );
  const updateStmt = db.prepare(
    `UPDATE session_contacts
     SET name = @name,
         notes = @notes,
         custom_fields_json = @custom_fields_json,
         updated_at = datetime('now')
     WHERE id = @id`
  );
  const insertStmt = db.prepare(
    `INSERT INTO session_contacts (
       session_id, phone_number, name, notes, custom_fields_json, is_opted_out, source
     ) VALUES (@session_id, @phone_number, @name, @notes, @custom_fields_json, 0, @source)`
  );
  const insTagMap = tagId
    ? db.prepare('INSERT OR IGNORE INTO session_contact_tag_map (contact_id, tag_id) VALUES (?, ?)')
    : null;

  const tx = db.transaction(() => {
    for (const item of items) {
      const cleanPhone = String(item.phone_number || '').trim();
      if (!cleanPhone) continue;
      const customFields =
        item.custom_fields && typeof item.custom_fields === 'object' ? item.custom_fields : {};

      const existing = findStmt.get(sessionId, cleanPhone);

      let contactId;
      if (existing) {
        const merged = {
          ...parseJsonSafe(existing.custom_fields_json || '{}', {}),
          ...customFields,
        };
        updateStmt.run({
          id: existing.id,
          name: String(item.name || '').trim() || existing.name || '',
          notes: item.notes !== undefined && item.notes !== null ? String(item.notes).trim() : existing.notes,
          custom_fields_json: JSON.stringify(merged),
        });
        contactId = existing.id;
      } else {
        const info = insertStmt.run({
          session_id: sessionId,
          phone_number: cleanPhone,
          name: String(item.name || '').trim(),
          notes: item.notes ? String(item.notes).trim() : null,
          custom_fields_json: JSON.stringify(customFields),
          source,
        });
        contactId = Number(info.lastInsertRowid);
      }

      if (insTagMap && tagId) {
        insTagMap.run(contactId, Number(tagId));
      }
      upserted += 1;
    }
  });

  tx();
  return { upserted };
}


function getSessionContactById(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM session_contacts WHERE id = ?').get(Number(id));
  if (!row) return null;
  const tagMap = getTagsMapForContactIds([row.id]);
  return hydrateContact(row, tagMap.get(row.id) || []);
}


function getSessionContactByPhone(sessionId, phoneNumber) {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM session_contacts WHERE session_id = ? AND phone_number = ?')
    .get(sessionId, String(phoneNumber || '').trim());
  if (!row) return null;
  const tagMap = getTagsMapForContactIds([row.id]);
  return hydrateContact(row, tagMap.get(row.id) || []);
}


function listSessionContacts(sessionId, { q, tagId, optedOut, page = 1, limit = 50 } = {}) {
  const db = getDb();
  const clauses = ['c.session_id = @session_id'];
  const params = { session_id: sessionId };
  let joinSql = '';

  if (tagId) {
    joinSql = 'JOIN session_contact_tag_map m ON m.contact_id = c.id';
    clauses.push('m.tag_id = @tag_id');
    params.tag_id = Number(tagId);
  }
  if (optedOut !== undefined && optedOut !== '') {
    clauses.push('c.is_opted_out = @opted_out');
    params.opted_out = optedOut === true || optedOut === 'true' || optedOut === '1' ? 1 : 0;
  }
  if (q && String(q).trim()) {
    clauses.push(
      "(c.phone_number LIKE @q ESCAPE '\\' OR c.name LIKE @q ESCAPE '\\' OR c.notes LIKE @q ESCAPE '\\' OR c.custom_fields_json LIKE @q ESCAPE '\\')"
    );
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }

  const whereSql = `WHERE ${clauses.join(' AND ')}`;
  const total = db
    .prepare(`SELECT COUNT(DISTINCT c.id) AS cnt FROM session_contacts c ${joinSql} ${whereSql}`)
    .get(params).cnt;
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.min(Math.max(Number(page) || 1, 1), totalPages);
  const offset = (safePage - 1) * safeLimit;

  const rawRows = db
    .prepare(
      `SELECT DISTINCT c.* FROM session_contacts c ${joinSql} ${whereSql}
       ORDER BY c.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: safeLimit, offset });

  const tagMap = getTagsMapForContactIds(rawRows.map((r) => r.id));
  const rows = rawRows.map((r) => hydrateContact(r, tagMap.get(r.id) || []));
  return { rows, total, page: safePage, limit: safeLimit, totalPages };
}


function updateSessionContact(id, fields = {}) {
  const db = getDb();
  const existing = getSessionContactById(id);
  if (!existing) return null;

  const sets = ["updated_at = datetime('now')"];
  const params = { id: Number(id) };
  if (fields.phone_number !== undefined) {
    sets.push('phone_number = @phone_number');
    params.phone_number = String(fields.phone_number).trim();
  }
  if (fields.name !== undefined) {
    sets.push('name = @name');
    params.name = String(fields.name || '').trim();
  }
  if (fields.notes !== undefined) {
    sets.push('notes = @notes');
    params.notes = fields.notes ? String(fields.notes).trim() : null;
  }
  if (fields.custom_fields !== undefined) {
    sets.push('custom_fields_json = @custom_fields_json');
    params.custom_fields_json = JSON.stringify(
      fields.custom_fields && typeof fields.custom_fields === 'object' ? fields.custom_fields : {}
    );
  }
  if (fields.is_opted_out !== undefined) {
    sets.push('is_opted_out = @is_opted_out');
    params.is_opted_out = fields.is_opted_out ? 1 : 0;
  }

  db.prepare(`UPDATE session_contacts SET ${sets.join(', ')} WHERE id = @id`).run(params);
  if (Array.isArray(fields.tagIds)) {
    setContactTags(id, existing.session_id, fields.tagIds);
  }
  return getSessionContactById(id);
}


function getSessionContactsMapByPhones(sessionId, phoneNumbers = []) {
  const db = getDb();
  const cleanPhones = Array.from(
    new Set((phoneNumbers || []).map((p) => String(p || '').trim()).filter(Boolean))
  );
  const map = new Map();
  if (cleanPhones.length === 0) return map;

  const chunkSize = 400;
  for (let i = 0; i < cleanPhones.length; i += chunkSize) {
    const chunk = cleanPhones.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT * FROM session_contacts WHERE session_id = ? AND phone_number IN (${placeholders})`)
      .all(sessionId, ...chunk);
    for (const r of rows) {
      map.set(r.phone_number, hydrateContact(r, []));
    }
  }
  return map;
}


function setContactOptOutByPhone(sessionId, phoneNumber, isOptedOut = true) {
  const db = getDb();
  const res = db
    .prepare(
      `UPDATE session_contacts
       SET is_opted_out = ?, updated_at = datetime('now')
       WHERE session_id = ? AND phone_number = ?`
    )
    .run(isOptedOut ? 1 : 0, sessionId, String(phoneNumber || '').trim());
  return res.changes > 0;
}


function deleteSessionContact(id) {
  const db = getDb();
  return db.prepare('DELETE FROM session_contacts WHERE id = ?').run(Number(id)).changes > 0;
}


function deleteSessionContactsBulk(
  sessionId,
  { contactIds = [], all = false, tagId = null, q = null, optedOut = undefined } = {}
) {
  const db = getDb();
  if (all) {
    const clauses = ['c.session_id = @session_id'];
    const params = { session_id: sessionId };
    let joinSql = '';

    if (tagId) {
      joinSql = 'JOIN session_contact_tag_map m ON m.contact_id = c.id';
      clauses.push('m.tag_id = @tag_id');
      params.tag_id = Number(tagId);
    }
    if (optedOut !== undefined && optedOut !== '' && optedOut !== null) {
      clauses.push('c.is_opted_out = @opted_out');
      params.opted_out = optedOut === true || optedOut === 'true' || optedOut === '1' ? 1 : 0;
    }
    if (q && String(q).trim()) {
      clauses.push('(c.phone_number LIKE @q OR c.name LIKE @q OR c.notes LIKE @q OR c.custom_fields_json LIKE @q)');
      params.q = `%${String(q).trim()}%`;
    }

    if (clauses.length === 1 && !joinSql) {
      const res = db.prepare('DELETE FROM session_contacts WHERE session_id = ?').run(sessionId);
      return { deletedCount: res.changes };
    }

    const res = db
      .prepare(
        `DELETE FROM session_contacts
         WHERE session_id = @session_id
           AND id IN (SELECT c.id FROM session_contacts c ${joinSql} WHERE ${clauses.join(' AND ')})`
      )
      .run(params);
    return { deletedCount: res.changes };
  }

  const cleanIds = Array.from(
    new Set((contactIds || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))
  );
  if (cleanIds.length === 0) return { deletedCount: 0 };

  let deletedCount = 0;
  const tx = db.transaction(() => {
    const chunkSize = 200;
    for (let i = 0; i < cleanIds.length; i += chunkSize) {
      const chunk = cleanIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const res = db
        .prepare(`DELETE FROM session_contacts WHERE session_id = ? AND id IN (${placeholders})`)
        .run(sessionId, ...chunk);
      deletedCount += res.changes;
    }
  });
  tx();
  return { deletedCount };
}


function touchContactsLastMessaged(sessionId, phoneNumbers = []) {
  const db = getDb();
  const stmt = db.prepare(
    `UPDATE session_contacts
     SET last_messaged_at = datetime('now')
     WHERE session_id = ? AND phone_number = ?`
  );
  const tx = db.transaction(() => {
    for (const num of phoneNumbers) {
      stmt.run(sessionId, String(num || '').trim());
    }
  });
  tx();
}


function getActiveContactsForCampaign(sessionId, { tagId = null, contactIds = [] } = {}) {
  const db = getDb();
  let rows = [];
  if (tagId) {
    rows = db
      .prepare(
        `SELECT DISTINCT c.*
         FROM session_contacts c
         JOIN session_contact_tag_map m ON m.contact_id = c.id
         WHERE c.session_id = ? AND m.tag_id = ? AND c.is_opted_out = 0
         ORDER BY c.id ASC`
      )
      .all(sessionId, Number(tagId));
  } else if (Array.isArray(contactIds) && contactIds.length > 0) {
    const cleanIds = Array.from(new Set(contactIds.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)));
    if (cleanIds.length === 0) return [];
    const chunkSize = 400;
    for (let i = 0; i < cleanIds.length; i += chunkSize) {
      const chunk = cleanIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const part = db
        .prepare(
          `SELECT * FROM session_contacts
           WHERE session_id = ? AND is_opted_out = 0 AND id IN (${placeholders})
           ORDER BY id ASC`
        )
        .all(sessionId, ...chunk);
      rows.push(...part);
    }
    rows.sort((a, b) => a.id - b.id);
  } else {
    rows = db
      .prepare('SELECT * FROM session_contacts WHERE session_id = ? AND is_opted_out = 0 ORDER BY id ASC')
      .all(sessionId);
  }
  return rows.map((r) => hydrateContact(r, []));
}


function bulkActionSessionContacts(sessionId, { contactIds = [], action, tagId = null } = {}) {
  const db = getDb();
  const cleanIds = Array.from(
    new Set((contactIds || []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))
  );
  if (cleanIds.length === 0) return { affectedCount: 0 };

  let affectedCount = 0;
  const tx = db.transaction(() => {
    const validIds = [];
    const chunkSize = 400;
    for (let i = 0; i < cleanIds.length; i += chunkSize) {
      const chunk = cleanIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(`SELECT id FROM session_contacts WHERE session_id = ? AND id IN (${placeholders})`)
        .all(sessionId, ...chunk);
      for (const r of rows) validIds.push(r.id);
    }
    if (validIds.length === 0) return;

    if (action === 'opt_out' || action === 'opt_in') {
      const flag = action === 'opt_out' ? 1 : 0;
      for (let i = 0; i < validIds.length; i += chunkSize) {
        const chunk = validIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const res = db
          .prepare(
            `UPDATE session_contacts
             SET is_opted_out = ?, updated_at = datetime('now')
             WHERE session_id = ? AND id IN (${placeholders})`
          )
          .run(flag, sessionId, ...chunk);
        affectedCount += res.changes;
      }
      return;
    }

    if (action === 'add_tag' && tagId) {
      const tagRow = db
        .prepare('SELECT id FROM session_contact_tags WHERE id = ? AND session_id = ?')
        .get(Number(tagId), sessionId);
      if (!tagRow) return;
      const ins = db.prepare(
        'INSERT OR IGNORE INTO session_contact_tag_map (contact_id, tag_id) VALUES (?, ?)'
      );
      for (const cid of validIds) {
        ins.run(cid, tagRow.id);
        affectedCount += 1;
      }
      return;
    }

    if (action === 'remove_tag' && tagId) {
      for (let i = 0; i < validIds.length; i += chunkSize) {
        const chunk = validIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => '?').join(', ');
        const res = db
          .prepare(
            `DELETE FROM session_contact_tag_map
             WHERE tag_id = ? AND contact_id IN (${placeholders})`
          )
          .run(Number(tagId), ...chunk);
        affectedCount += res.changes;
      }
    }
  });
  tx();
  return { affectedCount };
}


function buildContactsExportFilter(sessionId, { q, tagId, optedOut } = {}) {
  const clauses = ['c.session_id = @session_id'];
  const params = { session_id: sessionId };
  let joinSql = '';

  if (tagId) {
    joinSql = 'JOIN session_contact_tag_map m ON m.contact_id = c.id';
    clauses.push('m.tag_id = @tag_id');
    params.tag_id = Number(tagId);
  }
  if (optedOut !== undefined && optedOut !== '' && optedOut !== null) {
    clauses.push('c.is_opted_out = @opted_out');
    params.opted_out = optedOut === true || optedOut === 'true' || optedOut === '1' ? 1 : 0;
  }
  if (q && String(q).trim()) {
    clauses.push(
      "(c.phone_number LIKE @q ESCAPE '\\' OR c.name LIKE @q ESCAPE '\\' OR c.notes LIKE @q ESCAPE '\\' OR c.custom_fields_json LIKE @q ESCAPE '\\')"
    );
    params.q = `%${escapeLikePattern(String(q).trim())}%`;
  }
  return { joinSql, whereSql: `WHERE ${clauses.join(' AND ')}`, params };
}


function listAllContactsForExport(sessionId, { q, tagId, optedOut } = {}) {
  const db = getDb();
  const filter = buildContactsExportFilter(sessionId, { q, tagId, optedOut });
  const rawRows = db
    .prepare(
      `SELECT DISTINCT c.* FROM session_contacts c ${filter.joinSql}
       ${filter.whereSql}
       ORDER BY c.id DESC LIMIT 5000`
    )
    .all(filter.params);
  const tagMap = getTagsMapForContactIds(rawRows.map((r) => r.id));
  return rawRows.map((r) => hydrateContact(r, tagMap.get(r.id) || []));
}


function prepareContactsCsvExport(sessionId, { q, tagId, optedOut, maxRows = 50000 } = {}) {
  const db = getDb();
  const filter = buildContactsExportFilter(sessionId, { q, tagId, optedOut });
  const safeMax = Math.min(Math.max(Math.floor(Number(maxRows) || 50000), 1), 200000);
  const total = db
    .prepare(`SELECT COUNT(DISTINCT c.id) AS cnt FROM session_contacts c ${filter.joinSql} ${filter.whereSql}`)
    .get(filter.params).cnt;

  let customKeys = [];
  try {
    customKeys = db
      .prepare(
        `SELECT DISTINCT j.key AS k
         FROM (
           SELECT DISTINCT c.id, c.custom_fields_json
           FROM session_contacts c ${filter.joinSql} ${filter.whereSql}
           ORDER BY c.id DESC LIMIT @maxRows
         ) sub,
         json_each(CASE WHEN json_valid(sub.custom_fields_json) AND json_type(sub.custom_fields_json) = 'object' THEN sub.custom_fields_json ELSE '{}' END) j
         ORDER BY j.key ASC`
      )
      .all({ ...filter.params, maxRows: safeMax })
      .map((r) => r.k);
  } catch {
    customKeys = [];
  }

  const iterator = db
    .prepare(
      `SELECT DISTINCT c.id, c.phone_number, c.name, c.is_opted_out, c.notes, c.custom_fields_json,
              (
                SELECT GROUP_CONCAT(name, ' | ')
                FROM (
                  SELECT t.name
                  FROM session_contact_tag_map m
                  JOIN session_contact_tags t ON t.id = m.tag_id
                  WHERE m.contact_id = c.id
                  ORDER BY t.name ASC
                )
              ) AS tag_names
       FROM session_contacts c ${filter.joinSql}
       ${filter.whereSql}
       ORDER BY c.id DESC LIMIT @maxRows`
    )
    .iterate({ ...filter.params, maxRows: safeMax });

  return { total, maxRows: safeMax, customKeys, iterator };
}


module.exports = {
  getTagsMapForContactIds,
  createContactTag,
  getContactTagById,
  listContactTags,
  deleteContactTag,
  updateContactTag,
  setContactTags,
  upsertSessionContact,
  bulkUpsertSessionContacts,
  getSessionContactById,
  getSessionContactByPhone,
  listSessionContacts,
  updateSessionContact,
  getSessionContactsMapByPhones,
  setContactOptOutByPhone,
  deleteSessionContact,
  deleteSessionContactsBulk,
  touchContactsLastMessaged,
  getActiveContactsForCampaign,
  bulkActionSessionContacts,
  listAllContactsForExport,
  prepareContactsCsvExport,
};
