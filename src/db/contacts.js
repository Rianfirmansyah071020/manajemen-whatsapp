'use strict';

const core = require('./core');

const {
  getDb,
  isDbOpen,
  isFts5Available,
  invalidateGatewaySummaryStatsCache,
  invalidateMessageTokenCache,
  parseStrictBoolean,
  normalizeSqliteDateStr,
  buildPaginationMeta,
  escapeLikePattern,
  buildFts5MatchExpr,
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


function getContactTagsByIds(sessionId, ids = []) {
  const db = getDb();
  const cleanIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)));
  if (!sessionId || cleanIds.length === 0) return [];
  const ph = cleanIds.map(() => '?').join(', ');
  return db
    .prepare(`SELECT * FROM session_contact_tags WHERE session_id = ? AND id IN (${ph})`)
    .all(sessionId, ...cleanIds);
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
  is_opted_out = undefined,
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


function getSessionContactsByIds(sessionId, ids = []) {
  if (!sessionId || !Array.isArray(ids) || ids.length === 0) return [];
  const db = getDb();
  const cleanIds = Array.from(
    new Set(ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))
  );
  if (cleanIds.length === 0) return [];
  const out = [];
  const chunkSize = 400;
  for (let i = 0; i < cleanIds.length; i += chunkSize) {
    const chunk = cleanIds.slice(i, i + chunkSize);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT * FROM session_contacts WHERE session_id = ? AND id IN (${placeholders})`)
      .all(sessionId, ...chunk);
    const tagMap = getTagsMapForContactIds(rows.map((r) => r.id));
    for (const r of rows) {
      out.push(hydrateContact(r, tagMap.get(r.id) || []));
    }
  }
  return out;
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
    const cleanQ = String(q).trim();
    const ftsExpr = isFts5Available() ? buildFts5MatchExpr(cleanQ) : null;
    if (ftsExpr) {
      clauses.push(
        'c.id IN (SELECT f.rowid FROM session_contacts_fts f JOIN session_contacts sc ON sc.id = f.rowid WHERE sc.session_id = @session_id AND session_contacts_fts MATCH @qFts)'
      );
      params.qFts = ftsExpr;
    } else {
      clauses.push(
        "(c.phone_number LIKE @q ESCAPE '\\' OR c.name LIKE @q ESCAPE '\\' OR c.notes LIKE @q ESCAPE '\\' OR c.custom_fields_json LIKE @q ESCAPE '\\')"
      );
      params.q = `%${escapeLikePattern(cleanQ)}%`;
    }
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
      clauses.push(
        "(c.phone_number LIKE @q ESCAPE '\\' OR c.name LIKE @q ESCAPE '\\' OR c.notes LIKE @q ESCAPE '\\' OR c.custom_fields_json LIKE @q ESCAPE '\\')"
      );
      params.q = `%${escapeLikePattern(String(q).trim())}%`;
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
  if (rows.length > 0) {
    const blocked = getBlockedPhonesSet(
      sessionId,
      rows.map((r) => r.phone_number)
    );
    if (blocked.size > 0) {
      rows = rows.filter((r) => !blocked.has(normalizeBlocklistPhone(r.phone_number)));
    }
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
        const res = ins.run(cid, tagRow.id);
        affectedCount += Number(res.changes || 0);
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
    const cleanQ = String(q).trim();
    const ftsExpr = isFts5Available() ? buildFts5MatchExpr(cleanQ) : null;
    if (ftsExpr) {
      clauses.push(
        'c.id IN (SELECT f.rowid FROM session_contacts_fts f JOIN session_contacts sc ON sc.id = f.rowid WHERE sc.session_id = @session_id AND session_contacts_fts MATCH @qFts)'
      );
      params.qFts = ftsExpr;
    } else {
      clauses.push(
        "(c.phone_number LIKE @q ESCAPE '\\' OR c.name LIKE @q ESCAPE '\\' OR c.notes LIKE @q ESCAPE '\\' OR c.custom_fields_json LIKE @q ESCAPE '\\')"
      );
      params.q = `%${escapeLikePattern(cleanQ)}%`;
    }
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
      `SELECT DISTINCT c.id, c.phone_number, c.name, c.is_opted_out, c.notes, c.custom_fields_json
       FROM session_contacts c ${filter.joinSql}
       ${filter.whereSql}
       ORDER BY c.id DESC LIMIT @maxRows`
    )
    .iterate({ ...filter.params, maxRows: safeMax });

  return { total, maxRows: safeMax, customKeys, iterator };
}


function normalizeBlocklistPhone(rawPhone) {
  const key = canonicalPeerKey(rawPhone);
  return key && !key.endsWith('@g.us') ? key : '';
}


function isGlobalBlocklisted(rawPhone) {
  const clean = normalizeBlocklistPhone(rawPhone);
  if (!clean || !isDbOpen()) return false;
  const db = getDb();
  return Boolean(db.prepare('SELECT 1 FROM global_blocklist WHERE phone_number = ?').get(clean));
}


function getGlobalBlocklistedSet(phoneNumbers = []) {
  const set = new Set();
  if (!Array.isArray(phoneNumbers) || phoneNumbers.length === 0 || !isDbOpen()) return set;
  const normalized = Array.from(new Set(phoneNumbers.map(normalizeBlocklistPhone).filter(Boolean)));
  if (normalized.length === 0) return set;
  const db = getDb();
  for (let i = 0; i < normalized.length; i += 400) {
    const chunk = normalized.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT phone_number FROM global_blocklist WHERE phone_number IN (${ph})`)
      .all(...chunk);
    for (const r of rows) {
      set.add(r.phone_number);
    }
  }
  return set;
}


function getBlockedPhonesSet(sessionId, phoneNumbers = []) {
  const blocked = new Set();
  if (!Array.isArray(phoneNumbers) || phoneNumbers.length === 0 || !isDbOpen()) return blocked;
  const normalized = Array.from(new Set(phoneNumbers.map(normalizeBlocklistPhone).filter(Boolean)));
  if (normalized.length === 0) return blocked;
  const db = getDb();
  const globalOptOutEnabled = getGatewaySetting('global_optout_enabled', 'false') === 'true';

  for (let i = 0; i < normalized.length; i += 400) {
    const chunk = normalized.slice(i, i + 400);
    const ph = chunk.map(() => '?').join(', ');

    const gbRows = db
      .prepare(`SELECT phone_number FROM global_blocklist WHERE phone_number IN (${ph})`)
      .all(...chunk);
    for (const r of gbRows) blocked.add(r.phone_number);

    if (globalOptOutEnabled) {
      const optRows = db
        .prepare(`SELECT DISTINCT phone_number FROM session_contacts WHERE is_opted_out = 1 AND phone_number IN (${ph})`)
        .all(...chunk);
      for (const r of optRows) blocked.add(r.phone_number);
    } else if (sessionId) {
      const optRows = db
        .prepare(
          `SELECT phone_number FROM session_contacts WHERE session_id = ? AND is_opted_out = 1 AND phone_number IN (${ph})`
        )
        .all(sessionId, ...chunk);
      for (const r of optRows) blocked.add(r.phone_number);
    }
  }
  return blocked;
}


function isNumberOptedOutOrBlocked(sessionId, phoneNumber) {
  const clean = normalizeBlocklistPhone(phoneNumber);
  if (!clean || !isDbOpen()) return false;
  return getBlockedPhonesSet(sessionId, [clean]).has(clean);
}


function addGlobalBlocklist({ phone_number, reason = null, source = 'manual', created_by_user_id = null } = {}) {
  const clean = normalizeBlocklistPhone(phone_number);
  if (!clean) return null;
  const db = getDb();
  db.prepare(
    `INSERT INTO global_blocklist (phone_number, reason, source, created_by_user_id)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(phone_number) DO UPDATE SET
       reason = COALESCE(excluded.reason, global_blocklist.reason),
       source = excluded.source`
  ).run(
    clean,
    reason ? String(reason).trim().slice(0, 250) : null,
    String(source || 'manual').trim().slice(0, 40),
    created_by_user_id ? Number(created_by_user_id) : null
  );
  return db.prepare('SELECT * FROM global_blocklist WHERE phone_number = ?').get(clean) || null;
}


function removeGlobalBlocklist(phoneOrId) {
  const db = getDb();
  const str = String(phoneOrId || '').trim();
  if (!str) return false;
  if (/^\d+$/.test(str) && Number(str) < 1_000_000) {
    const byId = db.prepare('DELETE FROM global_blocklist WHERE id = ?').run(Number(str));
    if (byId.changes > 0) return true;
  }
  const clean = normalizeBlocklistPhone(str);
  if (!clean) return false;
  return db.prepare('DELETE FROM global_blocklist WHERE phone_number = ?').run(clean).changes > 0;
}


function listGlobalBlocklist({ q = '', page = 1, limit = 50 } = {}) {
  const db = getDb();
  const cleanQ = String(q || '').trim();
  const params = {};
  let whereSql = '';
  if (cleanQ) {
    whereSql = "WHERE (phone_number LIKE @q ESCAPE '\\' OR COALESCE(reason, '') LIKE @q ESCAPE '\\')";
    params.q = `%${escapeLikePattern(cleanQ)}%`;
  }
  const total = db.prepare(`SELECT COUNT(*) AS cnt FROM global_blocklist ${whereSql}`).get(params).cnt;
  const pg = buildPaginationMeta(total, page, limit, 200);
  const rows = db
    .prepare(
      `SELECT gb.*, u.username AS created_by_username
       FROM global_blocklist gb
       LEFT JOIN users u ON u.id = gb.created_by_user_id
       ${whereSql}
       ORDER BY gb.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pg.limit, offset: pg.offset });
  return { rows, total: pg.total, page: pg.page, limit: pg.limit, totalPages: pg.totalPages };
}


function findDuplicateContacts(sessionId) {
  const db = getDb();
  const rawRows = db
    .prepare('SELECT * FROM session_contacts WHERE session_id = ? ORDER BY id ASC')
    .all(sessionId);
  const tagMap = getTagsMapForContactIds(rawRows.map((r) => r.id));
  const contacts = rawRows.map((r) => hydrateContact(r, tagMap.get(r.id) || []));

  const byCanonicalPhone = new Map();
  const byName = new Map();

  for (const c of contacts) {
    const cPhone = canonicalPeerKey(c.phone_number);
    if (cPhone) {
      if (!byCanonicalPhone.has(cPhone)) byCanonicalPhone.set(cPhone, []);
      byCanonicalPhone.get(cPhone).push(c);
    }
    const normName = String(c.name || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    if (normName && normName.length >= 2) {
      if (!byName.has(normName)) byName.set(normName, []);
      byName.get(normName).push(c);
    }
  }

  const groups = [];
  const seenKeySet = new Set();

  for (const [phoneKey, items] of byCanonicalPhone.entries()) {
    if (items.length > 1) {
      const signature = items
        .map((x) => x.id)
        .sort((a, b) => a - b)
        .join(',');
      seenKeySet.add(signature);
      groups.push({
        matchType: 'phone',
        matchKey: phoneKey,
        contacts: items,
      });
    }
  }

  for (const [nameKey, items] of byName.entries()) {
    if (items.length > 1) {
      const signature = items
        .map((x) => x.id)
        .sort((a, b) => a - b)
        .join(',');
      if (!seenKeySet.has(signature)) {
        seenKeySet.add(signature);
        groups.push({
          matchType: 'name',
          matchKey: items[0].name,
          contacts: items,
        });
      }
    }
  }

  return groups;
}


function mergeContacts(sessionId, { primaryId, duplicateIds = [] } = {}) {
  const db = getDb();
  const primaryNum = Number(primaryId);
  if (!Number.isInteger(primaryNum) || primaryNum <= 0) {
    throw new Error('primaryId tidak valid');
  }
  const cleanDupIds = Array.from(
    new Set(
      (Array.isArray(duplicateIds) ? duplicateIds : [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0 && id !== primaryNum)
    )
  );
  if (cleanDupIds.length === 0) {
    throw new Error('Pilih minimal 1 kontak duplikat untuk digabung');
  }

  const tx = db.transaction(() => {
    const primary = getSessionContactById(primaryNum);
    if (!primary || primary.session_id !== sessionId) {
      throw new Error('Kontak utama tidak ditemukan di sesi ini');
    }

    const dups = cleanDupIds
      .map((id) => getSessionContactById(id))
      .filter((c) => c && c.session_id === sessionId);
    if (dups.length === 0) {
      throw new Error('Kontak duplikat tidak ditemukan di sesi ini');
    }

    let mergedName = String(primary.name || '').trim();
    const noteParts = [];
    if (primary.notes && String(primary.notes).trim()) {
      noteParts.push(String(primary.notes).trim());
    }
    const mergedCf = { ...(primary.custom_fields || {}) };
    let optedOut = Boolean(primary.is_opted_out);
    let latestMsgAt = primary.last_messaged_at || null;
    const tagIdSet = new Set((primary.tags || []).map((t) => Number(t.id)));

    for (const dup of dups) {
      if (!mergedName && dup.name && String(dup.name).trim()) {
        mergedName = String(dup.name).trim();
      }
      if (dup.notes && String(dup.notes).trim()) {
        const trimmed = String(dup.notes).trim();
        if (!noteParts.includes(trimmed)) noteParts.push(trimmed);
      }
      if (dup.custom_fields && typeof dup.custom_fields === 'object') {
        for (const [k, v] of Object.entries(dup.custom_fields)) {
          if (mergedCf[k] === undefined || mergedCf[k] === null || mergedCf[k] === '') {
            mergedCf[k] = v;
          }
        }
      }
      if (dup.is_opted_out) optedOut = true;
      if (dup.last_messaged_at && (!latestMsgAt || dup.last_messaged_at > latestMsgAt)) {
        latestMsgAt = dup.last_messaged_at;
      }
      for (const t of dup.tags || []) {
        tagIdSet.add(Number(t.id));
      }
    }

    db.prepare(
      `UPDATE session_contacts
       SET name = ?, notes = ?, custom_fields_json = ?, is_opted_out = ?, last_messaged_at = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      mergedName,
      noteParts.length > 0 ? noteParts.join('\n') : null,
      JSON.stringify(mergedCf),
      optedOut ? 1 : 0,
      latestMsgAt,
      primary.id
    );

    const insertTagStmt = db.prepare(
      'INSERT OR IGNORE INTO session_contact_tag_map (contact_id, tag_id) VALUES (?, ?)'
    );
    for (const tid of tagIdSet) {
      insertTagStmt.run(primary.id, tid);
    }

    const delPh = dups.map(() => '?').join(', ');
    db.prepare(`DELETE FROM session_contacts WHERE session_id = ? AND id IN (${delPh})`).run(
      sessionId,
      ...dups.map((d) => d.id)
    );

    return {
      contact: getSessionContactById(primary.id),
      mergedCount: dups.length,
    };
  });

  return tx();
}


function listOptedOutSessionContacts(sessionId) {
  if (!sessionId || !isDbOpen()) return [];
  const db = getDb();
  return db
    .prepare(
      `SELECT id, session_id, phone_number, name, notes, source, updated_at
       FROM session_contacts
       WHERE session_id = ? AND is_opted_out = 1
       ORDER BY updated_at DESC, id DESC`
    )
    .all(String(sessionId).trim());
}


module.exports = {
  getTagsMapForContactIds,
  createContactTag,
  getContactTagById,
  getContactTagsByIds,
  listContactTags,
  deleteContactTag,
  updateContactTag,
  setContactTags,
  upsertSessionContact,
  bulkUpsertSessionContacts,
  getSessionContactById,
  getSessionContactsByIds,
  getSessionContactByPhone,
  listSessionContacts,
  updateSessionContact,
  getSessionContactsMapByPhones,
  setContactOptOutByPhone,
  listOptedOutSessionContacts,
  deleteSessionContact,
  deleteSessionContactsBulk,
  touchContactsLastMessaged,
  getActiveContactsForCampaign,
  bulkActionSessionContacts,
  listAllContactsForExport,
  prepareContactsCsvExport,
  normalizeBlocklistPhone,
  isGlobalBlocklisted,
  getGlobalBlocklistedSet,
  getBlockedPhonesSet,
  isNumberOptedOutOrBlocked,
  addGlobalBlocklist,
  removeGlobalBlocklist,
  listGlobalBlocklist,
  findDuplicateContacts,
  mergeContacts,
};
