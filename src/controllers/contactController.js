const db = require('../config/db');
const SessionManager = require('../services/SessionManager');
const RealtimeBus = require('../services/RealtimeBus');
const { normalizePhoneDigits } = require('../services/SessionManager');
const { streamCsvExport } = require('../utils/csvStream');
const { sendServerError, sanitizeClientErrorMessage } = require('../utils/errorSanitizer');
const { parseXlsxBuffer } = require('../utils/xlsxParser');

function requireSessionOr404(sessionId, res) {
  const existing = db.getSessionById(sessionId);
  if (!existing) {
    res.status(404).json({ success: false, error: 'Sesi tidak ditemukan' });
    return null;
  }
  return existing;
}

function validateSessionTagIds(sessionId, rawTagIds) {
  if (!Array.isArray(rawTagIds)) return [];
  const requestedIds = [];
  for (const rawId of rawTagIds) {
    const tid = Number(rawId);
    if (!Number.isFinite(tid) || tid <= 0) continue;
    requestedIds.push(tid);
  }
  if (requestedIds.length === 0) return [];
  const tags = db.getContactTagsByIds(sessionId, requestedIds);
  const foundSet = new Set(tags.map((t) => t.id));
  for (const tid of requestedIds) {
    if (!foundSet.has(tid)) {
      const err = new Error(`Tag kontak #${tid} tidak ditemukan pada sesi ini`);
      err.statusCode = 400;
      throw err;
    }
  }
  return Array.from(new Set(requestedIds));
}

function parseCsvRow(line, delimiter = ',') {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

function detectCsvDelimiter(firstLine) {
  const line = String(firstLine || '');
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === ',') commas += 1;
      else if (ch === ';') semis += 1;
    }
  }
  return semis > commas ? ';' : ',';
}

function splitCsvRecords(rawText) {
  const cleaned = String(rawText || '').replace(/^\uFEFF/, '');
  const records = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '"') {
      if (inQuotes && cleaned[i + 1] === '"') {
        cur += '""';
        i += 1;
      } else {
        inQuotes = !inQuotes;
        cur += ch;
      }
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && cleaned[i + 1] === '\n') i += 1;
      if (cur.trim()) records.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) records.push(cur.trim());
  return records;
}

function parseFlexibleCsvText(csvText, { includeDiagnostics = false } = {}) {
  const lines = splitCsvRecords(csvText);
  if (lines.length === 0) {
    return includeDiagnostics
      ? { items: [], totalRows: 0, duplicateCount: 0, invalidRows: [] }
      : [];
  }

  const delimiter = detectCsvDelimiter(lines[0]);
  const firstCols = parseCsvRow(lines[0], delimiter).map((h) => h.toLowerCase().trim());
  const looksLikeHeader = firstCols.some((h) =>
    ['nomor', 'phone', 'phone_number', 'to', 'no_hp', 'hp', 'wa', 'nama', 'name'].includes(h)
  );

  const headers = looksLikeHeader ? firstCols : ['nomor', 'nama', 'keterangan'];
  const startIdx = looksLikeHeader ? 1 : 0;

  const phoneHeaders = new Set(['nomor', 'phone', 'phone_number', 'to', 'no_hp', 'hp', 'wa', 'telepon']);
  const nameHeaders = new Set(['nama', 'name', 'full_name', 'nama_lengkap']);
  const notesHeaders = new Set(['notes', 'catatan', 'keterangan']);

  const parsedRows = [];
  const invalidRows = [];
  const seenPhones = new Set();
  let duplicateCount = 0;

  for (let i = startIdx; i < lines.length; i += 1) {
    const cols = parseCsvRow(lines[i], delimiter);
    let rawPhone = '';
    let name = '';
    let notes = '';
    const custom_fields = {};

    headers.forEach((rawKey, idx) => {
      const val = String(cols[idx] ?? '').trim();
      const key = String(rawKey || `kolom_${idx + 1}`).trim().toLowerCase();
      if (!val) return;
      if (!rawPhone && phoneHeaders.has(key)) {
        rawPhone = val;
      } else if (!name && nameHeaders.has(key)) {
        name = val;
      } else if (!notes && notesHeaders.has(key)) {
        notes = val;
        custom_fields[key] = val;
      } else {
        custom_fields[key] = val;
      }
    });

    if (!rawPhone && cols[0]) {
      rawPhone = cols[0];
    }
    const digits = normalizePhoneDigits(rawPhone);
    if (digits.length < 8 || digits.length > 16) {
      invalidRows.push({
        line: i + 1,
        raw: String(rawPhone || lines[i] || '').slice(0, 60),
        reason: 'Nomor telepon harus 8-16 digit',
      });
      continue;
    }
    if (seenPhones.has(digits)) {
      duplicateCount += 1;
      if (includeDiagnostics) continue;
    }
    seenPhones.add(digits);

    parsedRows.push({
      phone_number: digits,
      name,
      notes,
      custom_fields,
    });
  }
  if (includeDiagnostics) {
    return {
      items: parsedRows,
      totalRows: Math.max(0, lines.length - startIdx),
      duplicateCount,
      invalidRows,
    };
  }
  return parsedRows;
}

function mapImportObjectRows(rawRecords = [], columnMap = null, { sheetName = null, detectedHeaders = null } = {}) {
  const items = [];
  const invalidRows = [];
  const seen = new Set();
  let duplicateCount = 0;
  const phoneCol = columnMap?.phoneCol ? String(columnMap.phoneCol).trim() : '';
  const nameCol = columnMap?.nameCol ? String(columnMap.nameCol).trim() : '';
  const notesCol = columnMap?.notesCol ? String(columnMap.notesCol).trim() : '';
  const mappedCustomCols = Array.isArray(columnMap?.customCols)
    ? new Set(columnMap.customCols.map((c) => String(c).trim()).filter(Boolean))
    : null;

  rawRecords.forEach((r, idx) => {
    const rec = r && typeof r === 'object' ? r : {};
    const rawPhone = phoneCol
      ? rec[phoneCol] ?? ''
      : rec.phone_number ?? rec.nomor ?? rec.to ?? rec.phone ?? '';
    const digits = normalizePhoneDigits(rawPhone);
    if (digits.length < 8 || digits.length > 16) {
      invalidRows.push({
        line: idx + 1,
        raw: String(rawPhone).slice(0, 60),
        reason: 'Nomor telepon harus 8-16 digit',
      });
      return;
    }
    if (seen.has(digits)) {
      duplicateCount += 1;
      return;
    }
    seen.add(digits);
    const rawName = nameCol ? rec[nameCol] ?? '' : rec.name ?? rec.nama ?? '';
    const rawNotes = notesCol ? rec[notesCol] ?? null : rec.notes ?? rec.catatan ?? null;
    const customFields = { ...(rec.custom_fields || {}) };
    const skipCols = new Set([
      'phone_number',
      'nomor',
      'to',
      'phone',
      'name',
      'nama',
      'notes',
      'catatan',
      'custom_fields',
      ...(phoneCol ? [phoneCol] : []),
      ...(nameCol ? [nameCol] : []),
      ...(notesCol ? [notesCol] : []),
    ]);
    for (const [k, v] of Object.entries(rec)) {
      if (skipCols.has(k)) continue;
      if (mappedCustomCols && !mappedCustomCols.has(k)) continue;
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        customFields[k.toLowerCase()] = String(v).trim();
      }
    }
    items.push({
      phone_number: digits,
      name: String(rawName || '').trim(),
      notes: rawNotes !== undefined && rawNotes !== null && String(rawNotes).trim() ? String(rawNotes).trim() : null,
      custom_fields: customFields,
    });
  });

  return {
    items,
    totalRows: rawRecords.length,
    duplicateCount,
    invalidRows,
    sheetName,
    detectedHeaders,
  };
}

function buildInvalidRowsCsv(invalidRows = []) {
  if (!Array.isArray(invalidRows) || invalidRows.length === 0) return '';
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['baris,nilai_mentah,alasan'];
  for (const r of invalidRows) {
    lines.push([r.line, r.raw, r.reason].map(esc).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function prepareContactImportData(body = {}) {
  const columnMap = body?.columnMap && typeof body.columnMap === 'object' ? body.columnMap : null;
  if (body?.xlsxBase64) {
    const cleanB64 = String(body.xlsxBase64).replace(/^data:[^;]+;base64,/, '').trim();
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length > 15 * 1024 * 1024) {
      const err = new Error('Ukuran file XLSX melebihi batas 15 MB');
      err.statusCode = 400;
      throw err;
    }
    const parsed = parseXlsxBuffer(buf);
    return mapImportObjectRows(parsed.records || [], columnMap, {
      sheetName: parsed.sheetName || null,
      detectedHeaders: parsed.headers || [],
    });
  }
  if (Array.isArray(body?.rows)) {
    return mapImportObjectRows(body.rows, columnMap);
  }
  if (body?.csvText) {
    return parseFlexibleCsvText(body.csvText, { includeDiagnostics: true });
  }
  return { items: [], totalRows: 0, duplicateCount: 0, invalidRows: [] };
}

async function listContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const result = db.listSessionContacts(sessionId, {
      q: req.query.q ? String(req.query.q).trim() : undefined,
      tagId: req.query.tagId ? Number(req.query.tagId) : undefined,
      optedOut: req.query.optedOut,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    return res.json({
      success: true,
      data: result.rows,
      pagination: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createOrUpdateContact(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const digits = normalizePhoneDigits(req.body?.phone_number || req.body?.to || '');
    if (digits.length < 8 || digits.length > 16) {
      return res.status(400).json({
        success: false,
        error: 'Nomor telepon tidak valid (minimal 8 digit, contoh 0812... atau 62812...)',
      });
    }

    const validatedTagIds = Array.isArray(req.body?.tagIds)
      ? validateSessionTagIds(sessionId, req.body.tagIds)
      : null;

    const contact = db.upsertSessionContact({
      session_id: sessionId,
      phone_number: digits,
      name: String(req.body?.name || req.body?.nama || '').trim(),
      notes: req.body?.notes !== undefined ? String(req.body.notes).trim() : null,
      custom_fields: req.body?.custom_fields || {},
      is_opted_out:
        req.body?.is_opted_out !== undefined
          ? db.parseStrictBoolean(req.body.is_opted_out, false) === true
          : null,
      source: 'manual',
      tagIds: validatedTagIds,
    });

    if (
      contact?.is_opted_out &&
      db.getGatewaySetting('global_optout_enabled', 'false') === 'true' &&
      typeof db.addGlobalBlocklist === 'function'
    ) {
      db.addGlobalBlocklist({
        phone_number: digits,
        reason: `Opt-out via kontak sesi ${sessionId}`,
        source: 'session_optout',
        created_by_user_id: req.auth?.userId || null,
      });
    }

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contact.upsert',
      target: sessionId,
      detail: `${digits}${contact?.name ? ` (${contact.name})` : ''}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contact', action: 'upserted', contactId: contact?.id || null, count: 1 },
      { scope: 'session', sessionId }
    );
    if (contact?.is_opted_out && db.getGatewaySetting('global_optout_enabled', 'false') === 'true') {
      RealtimeBus.emitRealtime('contacts:changed', { kind: 'global_blocklist', action: 'blocked', count: 1 }, { scope: 'master' });
    }

    return res.status(201).json({ success: true, data: contact });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    return sendServerError(res, err);
  }
}

async function updateContact(req, res) {
  try {
    const { sessionId, contactId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const existing = db.getSessionContactById(contactId);
    if (!existing || existing.session_id !== sessionId) {
      return res.status(404).json({ success: false, error: 'Kontak tidak ditemukan pada sesi ini' });
    }

    const fields = { ...req.body };
    if (fields.is_opted_out !== undefined) {
      fields.is_opted_out = db.parseStrictBoolean(fields.is_opted_out, existing.is_opted_out);
    }
    if (fields.phone_number !== undefined) {
      const digits = normalizePhoneDigits(fields.phone_number);
      if (digits.length < 8 || digits.length > 16) {
        return res.status(400).json({ success: false, error: 'Nomor telepon tidak valid' });
      }
      fields.phone_number = digits;
    }
    if (fields.tagIds !== undefined) {
      fields.tagIds = validateSessionTagIds(sessionId, fields.tagIds);
    }

    const updated = db.updateSessionContact(contactId, fields);
    if (
      fields.is_opted_out === true &&
      db.getGatewaySetting('global_optout_enabled', 'false') === 'true' &&
      typeof db.addGlobalBlocklist === 'function'
    ) {
      db.addGlobalBlocklist({
        phone_number: updated?.phone_number || existing.phone_number,
        reason: `Opt-out via kontak sesi ${sessionId}`,
        source: 'session_optout',
        created_by_user_id: req.auth?.userId || null,
      });
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contact.update',
      target: sessionId,
      detail: `${updated?.phone_number || existing.phone_number}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contact', action: 'updated', contactId: Number(contactId), count: 1 },
      { scope: 'session', sessionId }
    );
    if (fields.is_opted_out === true && db.getGatewaySetting('global_optout_enabled', 'false') === 'true') {
      RealtimeBus.emitRealtime('contacts:changed', { kind: 'global_blocklist', action: 'blocked', count: 1 }, { scope: 'master' });
    }
    return res.json({ success: true, data: updated });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    if (String(err?.message || '').includes('UNIQUE constraint')) {
      return res.status(409).json({
        success: false,
        error: 'Nomor telepon tersebut sudah digunakan kontak lain pada sesi ini',
      });
    }
    return sendServerError(res, err);
  }
}

async function deleteContact(req, res) {
  try {
    const { sessionId, contactId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const existing = db.getSessionContactById(contactId);
    if (!existing || existing.session_id !== sessionId) {
      return res.status(404).json({ success: false, error: 'Kontak tidak ditemukan pada sesi ini' });
    }
    db.deleteSessionContact(contactId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contact.delete',
      target: sessionId,
      detail: `${existing.phone_number} (#${contactId})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contact', action: 'deleted', contactId: Number(contactId), count: 1 },
      { scope: 'session', sessionId }
    );
    return res.json({ success: true, message: 'Kontak dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function bulkDeleteContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const all = req.body?.all === true || req.query?.all === 'true';
    const contactIds = Array.isArray(req.body?.contactIds) ? req.body.contactIds : [];

    if (!all && contactIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Pilih minimal 1 kontak untuk dihapus atau tentukan all: true',
      });
    }

    const result = db.deleteSessionContactsBulk(sessionId, {
      all,
      contactIds,
      tagId: req.body?.tagId ?? req.query?.tagId ?? null,
      q: req.body?.q ?? req.query?.q ?? null,
      optedOut: req.body?.optedOut ?? req.query?.optedOut,
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: all ? 'contacts.delete_all' : 'contacts.bulk_delete',
      target: sessionId,
      detail: `Hapus ${result.deletedCount} kontak`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contacts_bulk', action: 'deleted', count: Number(result.deletedCount || 0) },
      { scope: 'session', sessionId }
    );

    return res.json({
      success: true,
      data: result,
      message: `${result.deletedCount} kontak berhasil dihapus`,
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function dryRunImportContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const { items, totalRows, duplicateCount, invalidRows, sheetName, detectedHeaders } =
      prepareContactImportData(req.body || {});
    return res.json({
      success: true,
      data: {
        totalRows,
        validCount: items.length,
        duplicateCount,
        invalidCount: invalidRows.length,
        invalidRows: invalidRows.slice(0, 100),
        hasMoreInvalid: invalidRows.length > 100,
        invalidRowsCsv: buildInvalidRowsCsv(invalidRows),
        previewRows: items.slice(0, 10),
        ...(sheetName ? { sheetName } : {}),
        ...(Array.isArray(detectedHeaders) ? { detectedHeaders } : {}),
      },
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    return sendServerError(res, err);
  }
}

async function importContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const { items, duplicateCount, invalidRows } = prepareContactImportData(req.body || {});

    if (items.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Tidak ada kontak valid untuk diimpor (periksa kolom nomor telepon)',
      });
    }

    const maxImport = Math.max(100, Number(process.env.MAX_IMPORT_CONTACTS || 5000) || 5000);
    if (items.length > maxImport) {
      return res.status(400).json({
        success: false,
        error: `Maksimal ${maxImport} kontak dalam sekali impor (diterima ${items.length}). Pecah file menjadi beberapa batch.`,
      });
    }

    let resolvedTagId = req.body?.tagId ? Number(req.body.tagId) : null;
    if (resolvedTagId) {
      const existingTag = db.getContactTagById(resolvedTagId);
      if (!existingTag || existingTag.session_id !== sessionId) {
        return res.status(400).json({
          success: false,
          error: 'Tag tujuan tidak ditemukan pada sesi ini',
        });
      }
    } else if (req.body?.tagName && String(req.body.tagName).trim()) {
      const tag = db.createContactTag({
        session_id: sessionId,
        name: String(req.body.tagName).trim(),
      });
      resolvedTagId = tag.id;
    }

    const result = db.bulkUpsertSessionContacts(sessionId, items, {
      tagId: resolvedTagId,
      source: req.body?.xlsxBase64 ? 'xlsx' : 'csv',
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contacts.import',
      target: sessionId,
      detail: `Impor ${result.upserted} kontak${resolvedTagId ? ` ke tag #${resolvedTagId}` : ''}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contacts_bulk', action: 'imported', count: Number(result.upserted || 0), tagId: resolvedTagId || null },
      { scope: 'session', sessionId }
    );

    return res.status(201).json({
      success: true,
      data: {
        importedCount: result.upserted,
        duplicateCount: duplicateCount || 0,
        skippedInvalidCount: invalidRows.length,
        invalidRows: invalidRows.slice(0, 100),
        invalidRowsCsv: buildInvalidRowsCsv(invalidRows),
        tagId: resolvedTagId,
      },
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ success: false, error: err.message });
    }
    return sendServerError(res, err);
  }
}

async function syncContactsFromWhatsApp(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const result = await SessionManager.syncSessionContacts(sessionId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contacts.sync_wa',
      target: sessionId,
      detail: `Sinkron ${result.syncedCount} kontak WhatsApp`,
      ip_address: req.ip || null,
    });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(err) });
  }
}

async function listTags(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    return res.json({ success: true, data: db.listContactTags(sessionId) });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function createTag(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const name = String(req.body?.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, error: 'Nama tag/label kontak wajib diisi' });
    }
    const created = db.createContactTag({
      session_id: sessionId,
      name,
      color: String(req.body?.color || 'emerald').trim(),
    });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'tag.create',
      target: sessionId,
      detail: `${name} (#${created.id})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'tag', action: 'created', tagId: created.id, count: 1 },
      { scope: 'session', sessionId }
    );
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE constraint')) {
      return res.status(409).json({ success: false, error: 'Nama tag tersebut sudah ada pada sesi ini' });
    }
    return sendServerError(res, err);
  }
}

async function updateTag(req, res) {
  try {
    const { sessionId, tagId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const existing = db.getContactTagById(tagId);
    if (!existing || existing.session_id !== sessionId) {
      return res.status(404).json({ success: false, error: 'Tag kontak tidak ditemukan' });
    }
    const patch = {};
    if (req.body?.name !== undefined) {
      const cleanName = String(req.body.name || '').trim();
      if (!cleanName) {
        return res.status(400).json({ success: false, error: 'Nama tag tidak boleh kosong' });
      }
      patch.name = cleanName;
    }
    if (req.body?.color !== undefined) {
      patch.color = String(req.body.color || 'emerald').trim() || 'emerald';
    }
    const updated = db.updateContactTag(tagId, patch);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'tag.update',
      target: sessionId,
      detail: `Ubah tag #${tagId} -> ${updated?.name || existing.name}`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'tag', action: 'updated', tagId: Number(tagId), count: 1 },
      { scope: 'session', sessionId }
    );
    return res.json({ success: true, data: updated });
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE constraint')) {
      return res.status(409).json({ success: false, error: 'Nama tag tersebut sudah ada pada sesi ini' });
    }
    return sendServerError(res, err);
  }
}

async function deleteTag(req, res) {
  try {
    const { sessionId, tagId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const existing = db.getContactTagById(tagId);
    if (!existing || existing.session_id !== sessionId) {
      return res.status(404).json({ success: false, error: 'Tag kontak tidak ditemukan' });
    }
    db.deleteContactTag(tagId);
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'tag.delete',
      target: sessionId,
      detail: `${existing.name} (#${tagId})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'tag', action: 'deleted', tagId: Number(tagId), count: 1 },
      { scope: 'session', sessionId }
    );
    return res.json({ success: true, message: 'Tag dihapus' });
  } catch (err) {
    return sendServerError(res, err);
  }
}

function csvSafeCell(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

async function exportContactsCsv(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const maxExportRows = Number(process.env.EXPORT_MAX_ROWS || 50000);
    const { total, maxRows, customKeys, iterator } = db.prepareContactsCsvExport(sessionId, {
      q: req.query.q ? String(req.query.q).trim() : undefined,
      tagId: req.query.tagId ? Number(req.query.tagId) : undefined,
      optedOut: req.query.optedOut,
      maxRows: maxExportRows,
    });

    const headers = ['nomor', 'nama', 'tags', 'opt_out', 'notes', ...customKeys];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="contacts-${sessionId}.csv"`);
    res.setHeader('X-Export-Total', String(total));
    res.setHeader('X-Export-Truncated', total > maxRows ? 'true' : 'false');

    await streamCsvExport(res, {
      iterator,
      headerLine: `\uFEFF${headers.map(csvSafeCell).join(',')}\r\n`,
      formatBatch: (batch) => {
        const needsLookup = batch.some((r) => r.tag_names === undefined);
        const tagMap = needsLookup ? db.getTagsMapForContactIds(batch.map((r) => r.id)) : null;
        return batch.map((c) => {
          let cf = {};
          try {
            cf = JSON.parse(c.custom_fields_json || '{}') || {};
          } catch {}
          const tagsText =
            c.tag_names !== undefined
              ? c.tag_names || ''
              : (tagMap.get(c.id) || []).map((t) => t.name).join(' | ');
          const rowValues = [
            c.phone_number,
            c.name || '',
            tagsText,
            c.is_opted_out ? 'ya' : 'tidak',
            c.notes || '',
            ...customKeys.map((k) => cf[k] || ''),
          ];
          return rowValues.map(csvSafeCell).join(',');
        });
      },
    });

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contacts.export_csv',
      target: sessionId,
      detail: `Ekspor kontak CSV (${total} baris tersedia)`,
      ip_address: req.ip || null,
    });
    return undefined;
  } catch (err) {
    if (!res.headersSent) {
      return sendServerError(res, err);
    }
    return res.end();
  }
}

async function bulkActionContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const contactIds = Array.isArray(req.body?.contactIds) ? req.body.contactIds : [];
    const action = String(req.body?.action || '').trim();
    const tagId = req.body?.tagId ? Number(req.body.tagId) : null;

    if (contactIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Pilih minimal 1 kontak terlebih dahulu' });
    }
    if (!['opt_out', 'opt_in', 'add_tag', 'remove_tag'].includes(action)) {
      return res.status(400).json({ success: false, error: 'Aksi massal tidak valid' });
    }
    if (action === 'add_tag' || action === 'remove_tag') {
      if (!tagId) {
        return res.status(400).json({ success: false, error: 'tagId wajib dipilih' });
      }
      const existingTag = db.getContactTagById(tagId);
      if (!existingTag || existingTag.session_id !== sessionId) {
        return res.status(400).json({ success: false, error: 'Tag kontak tidak ditemukan pada sesi ini' });
      }
    }

    const result = db.bulkActionSessionContacts(sessionId, { contactIds, action, tagId });
    if (
      action === 'opt_out' &&
      db.getGatewaySetting('global_optout_enabled', 'false') === 'true' &&
      typeof db.addGlobalBlocklist === 'function'
    ) {
      const batchContacts =
        typeof db.getSessionContactsByIds === 'function'
          ? db.getSessionContactsByIds(sessionId, contactIds)
          : contactIds.map((cid) => db.getSessionContactById(cid)).filter(Boolean);
      for (const c of batchContacts) {
        if (c && c.session_id === sessionId && c.is_opted_out) {
          db.addGlobalBlocklist({
            phone_number: c.phone_number,
            reason: `Bulk opt-out via sesi ${sessionId}`,
            source: 'session_optout',
            created_by_user_id: req.auth?.userId || null,
          });
        }
      }
    }
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: `contacts.${action}`,
      target: sessionId,
      detail: `Terapkan ke ${result.affectedCount} kontak`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contacts_bulk', action, count: Number(result.affectedCount || 0) },
      { scope: 'session', sessionId }
    );
    if (action === 'opt_out' && db.getGatewaySetting('global_optout_enabled', 'false') === 'true') {
      RealtimeBus.emitRealtime('contacts:changed', { kind: 'global_blocklist', action: 'blocked', count: Number(result.affectedCount || 0) }, { scope: 'master' });
    }
    return res.json({ success: true, data: result });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getContactProfile(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const peer = String(req.query?.peer || '').trim();
    if (!peer) {
      return res.status(400).json({ success: false, error: 'Parameter peer wajib diisi' });
    }
    const profile = await SessionManager.getContactProfileInfo(sessionId, peer);
    return res.json({ success: true, data: profile });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function blockOrUnblockContact(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const peer = String(req.body?.peer || '').trim();
    if (!peer) {
      return res.status(400).json({ success: false, error: 'peer wajib diisi' });
    }
    const block =
      req.body?.block !== undefined ? db.parseStrictBoolean(req.body.block, true) === true : true;
    const addToGlobal = db.parseStrictBoolean(req.body?.addToGlobalBlocklist, false) === true;

    let waResult = { peer, blocked: block, waSynced: false };
    try {
      const r = await SessionManager.blockOrUnblockContact(sessionId, peer, block);
      waResult = { ...r, waSynced: true };
    } catch (waErr) {
      if (!addToGlobal) {
        return res.status(409).json({ success: false, error: sanitizeClientErrorMessage(waErr) });
      }
    }

    if (addToGlobal) {
      if (block) {
        db.addGlobalBlocklist({
          phone_number: peer,
          reason: `Diblokir dari Inbox sesi ${sessionId}`,
          source: 'inbox_block',
          created_by_user_id: req.auth?.userId || null,
        });
      } else {
        db.removeGlobalBlocklist(peer);
      }
    }

    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: block ? 'contact.wa_block' : 'contact.wa_unblock',
      target: sessionId,
      detail: `${peer} (global=${addToGlobal})`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'optout', action: block ? 'blocked' : 'unblocked', count: 1 },
      { scope: 'session', sessionId }
    );
    if (addToGlobal) {
      RealtimeBus.emitRealtime(
        'contacts:changed',
        { kind: 'global_blocklist', action: block ? 'blocked' : 'unblocked', count: 1 },
        { scope: 'master' }
      );
    }
    return res.json({
      success: true,
      data: { ...waResult, isGloballyBlocked: db.isGlobalBlocklisted(peer) },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function getDuplicateContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const groups = db.findDuplicateContacts(sessionId);
    return res.json({ success: true, data: groups });
  } catch (err) {
    return sendServerError(res, err);
  }
}

async function mergeDuplicateContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;
    const primaryId = Number(req.body?.primaryId);
    const duplicateIds = Array.isArray(req.body?.duplicateIds) ? req.body.duplicateIds : [];
    if (!Number.isInteger(primaryId) || primaryId <= 0 || duplicateIds.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'primaryId dan minimal 1 duplicateIds wajib diisi',
      });
    }
    const result = db.mergeContacts(sessionId, { primaryId, duplicateIds });
    db.createAuditLog({
      actor: req.auth.actor || 'system',
      action: 'contacts.merge',
      target: sessionId,
      detail: `Primary #${primaryId} menggabungkan ${result.mergedCount} duplikat`,
      ip_address: req.ip || null,
    });
    RealtimeBus.emitRealtime(
      'contacts:changed',
      { session_id: sessionId, kind: 'contact', action: 'merged', contactId: primaryId, count: Number(result.mergedCount || 0) },
      { scope: 'session', sessionId }
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
}

async function listBlockedContacts(req, res) {
  try {
    const { sessionId } = req.params;
    if (!requireSessionOr404(sessionId, res)) return undefined;

    const optOutRows =
      typeof db.listOptedOutSessionContacts === 'function'
        ? db.listOptedOutSessionContacts(sessionId)
        : [];
    const waResult =
      typeof SessionManager.getWaBlockedContactsSafe === 'function'
        ? await SessionManager.getWaBlockedContactsSafe(sessionId)
        : {
            contacts: await SessionManager.getWaBlockedContacts(sessionId),
            waConnected: true,
            waSynced: true,
            driverType: 'wwebjs',
            warning: null,
          };

    const mergedMap = new Map();
    const addEntry = (rawKey, patch) => {
      const norm = normalizePhoneDigits(rawKey) || String(rawKey || '').trim();
      if (!norm) return;
      const prev = mergedMap.get(norm);
      if (!prev) {
        mergedMap.set(norm, {
          id: patch.id || norm,
          contact_id: Number(patch.contact_id || 0),
          number: norm,
          phone_number: norm,
          name: patch.name || '',
          source: patch.source || 'opt_out',
          notes: patch.notes || null,
          is_opted_out: Boolean(patch.is_opted_out),
          wa_blocked: Boolean(patch.wa_blocked),
        });
        return;
      }
      prev.contact_id = prev.contact_id || Number(patch.contact_id || 0);
      prev.name = prev.name || patch.name || '';
      prev.notes = prev.notes || patch.notes || null;
      prev.is_opted_out = prev.is_opted_out || Boolean(patch.is_opted_out);
      prev.wa_blocked = prev.wa_blocked || Boolean(patch.wa_blocked);
      if (patch.wa_blocked && patch.id) prev.id = patch.id;
      if (prev.is_opted_out && prev.wa_blocked) prev.source = 'opt_out_and_wa';
      else if (prev.wa_blocked) prev.source = 'whatsapp_block';
      else prev.source = 'opt_out';
    };

    for (const row of optOutRows) {
      addEntry(row.phone_number, {
        id: row.id,
        contact_id: Number(row.id || 0),
        name: row.name || '',
        notes: row.notes || null,
        source: 'opt_out',
        is_opted_out: true,
        wa_blocked: false,
      });
    }

    for (const waItem of Array.isArray(waResult.contacts) ? waResult.contacts : []) {
      const rawPhone = waItem.phone_number || waItem.number || String(waItem.id || '').split('@')[0];
      addEntry(rawPhone, {
        id: waItem.id || rawPhone,
        contact_id: 0,
        name: waItem.name || '',
        source: 'whatsapp_block',
        is_opted_out: false,
        wa_blocked: true,
      });
    }

    return res.json({
      success: true,
      data: Array.from(mergedMap.values()),
      meta: {
        waConnected: Boolean(waResult.waConnected),
        waSynced: Boolean(waResult.waSynced),
        driverType: waResult.driverType || 'wwebjs',
        optOutCount: optOutRows.length,
        waBlockedCount: Array.isArray(waResult.contacts) ? waResult.contacts.length : 0,
        warning: waResult.warning || null,
      },
    });
  } catch (err) {
    return sendServerError(res, err);
  }
}

module.exports = {
  detectCsvDelimiter,
  parseFlexibleCsvText,
  listContacts,
  createOrUpdateContact,
  updateContact,
  deleteContact,
  bulkDeleteContacts,
  bulkActionContacts,
  exportContactsCsv,
  dryRunImportContacts,
  importContacts,
  syncContactsFromWhatsApp,
  listTags,
  createTag,
  updateTag,
  deleteTag,
  getContactProfile,
  listBlockedContacts,
  blockOrUnblockContact,
  getDuplicateContacts,
  mergeDuplicateContacts,
};
