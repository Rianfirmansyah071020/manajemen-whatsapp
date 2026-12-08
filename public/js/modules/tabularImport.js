import { byId, closeModal, openModal, showToast } from './ui.js';

function readUint16LE(view, offset) {
  return view.getUint16(offset, true);
}

function readUint32LE(view, offset) {
  return view.getUint32(offset, true);
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

function colLettersToIndex(letters) {
  let idx = 0;
  const upper = String(letters || '').toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

async function inflateRawBytes(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser ini belum mendukung DecompressionStream untuk membaca .xlsx secara lokal.');
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function readBrowserZipEntries(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (readUint32LE(view, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('File bukan arsip XLSX / ZIP yang valid');
  }

  const totalEntries = readUint16LE(view, eocdOffset + 10);
  const cdOffset = readUint32LE(view, eocdOffset + 16);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();
  let ptr = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (ptr + 46 > bytes.length || readUint32LE(view, ptr) !== 0x02014b50) {
      throw new Error('Struktur ZIP XLSX tidak valid');
    }
    const compressionMethod = readUint16LE(view, ptr + 10);
    const compressedSize = readUint32LE(view, ptr + 20);
    const nameLen = readUint16LE(view, ptr + 28);
    const extraLen = readUint16LE(view, ptr + 30);
    const commentLen = readUint16LE(view, ptr + 32);
    const localHeaderOffset = readUint32LE(view, ptr + 42);
    const entryName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith('/')) continue;
    const localNameLen = readUint16LE(view, localHeaderOffset + 26);
    const localExtraLen = readUint16LE(view, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compressedSize);

    let uncompressed;
    if (compressionMethod === 0) {
      uncompressed = rawSlice;
    } else if (compressionMethod === 8) {
      uncompressed = await inflateRawBytes(rawSlice);
    } else {
      continue;
    }
    entries.set(entryName, decoder.decode(uncompressed));
  }
  return entries;
}

function parseSharedStringsXml(xmlText) {
  if (!xmlText) return [];
  const out = [];
  const siMatches = xmlText.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
  for (const si of siMatches) {
    const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
    const text = tMatches
      .map((part) => decodeXmlEntities(part.replace(/^<t\b[^>]*>/, '').replace(/<\/t>$/, '')))
      .join('');
    out.push(text);
  }
  return out;
}

function resolveFirstWorksheetXml(entries) {
  const workbookXml = entries.get('xl/workbook.xml') || '';
  const relsXml = entries.get('xl/_rels/workbook.xml.rels') || '';
  const firstSheet = workbookXml.match(/<sheet\b([^>]*)/);
  let sheetName = 'Sheet1';
  if (firstSheet) {
    const attrs = firstSheet[1];
    const nameMatch = attrs.match(/\bname="([^"]+)"/);
    const ridMatch = attrs.match(/\br:id="([^"]+)"/);
    if (nameMatch) sheetName = decodeXmlEntities(nameMatch[1]);
    if (ridMatch && relsXml) {
      const relMatches = relsXml.match(/<Relationship\b[^>]*>/g) || [];
      for (const rel of relMatches) {
        const idM = rel.match(/\bId="([^"]+)"/);
        const targetM = rel.match(/\bTarget="([^"]+)"/);
        if (idM && targetM && idM[1] === ridMatch[1]) {
          const cleanTarget = targetM[1].replace(/^\/+/, '');
          const fullPath = cleanTarget.startsWith('xl/') ? cleanTarget : `xl/${cleanTarget}`;
          if (entries.has(fullPath)) {
            return { sheetName, sheetXml: entries.get(fullPath) };
          }
        }
      }
    }
  }
  const fallbackKey = Array.from(entries.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort()[0];
  return { sheetName, sheetXml: fallbackKey ? entries.get(fallbackKey) : '' };
}

function parseWorksheetMatrix(sheetXml, sharedStrings) {
  if (!sheetXml) return [];
  const rows = [];
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
  let maxCols = 0;

  for (const rowXml of rowMatches) {
    const rowValues = [];
    const cellMatches = rowXml.match(/<c\b[^>]*(?:\/>|>[\s\S]*?<\/c>)/g) || [];
    let fallbackCol = 0;
    for (const cellXml of cellMatches) {
      const openTag = (cellXml.match(/^<c\b([^>]*)/) || [])[1] || '';
      const refMatch = openTag.match(/\br="([A-Za-z]+)\d+"/);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1]) : fallbackCol;
      fallbackCol = colIdx + 1;
      const cellType = (openTag.match(/\bt="([^"]+)"/) || [])[1] || '';
      let val = '';

      if (cellType === 'inlineStr') {
        const parts = cellXml.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
        val = parts
          .map((p) => decodeXmlEntities(p.replace(/^<t\b[^>]*>/, '').replace(/<\/t>$/, '')))
          .join('');
      } else {
        const vMatch = cellXml.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const sIdx = Number(rawV);
          val = Number.isInteger(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
        } else if (cellType === 'b') {
          val = rawV === '1' ? 'true' : 'false';
        } else {
          val = rawV;
        }
      }
      rowValues[colIdx] = String(val ?? '').trim();
      if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
    }
    if (rowValues.some((v) => v !== undefined && v !== '')) {
      rows.push(rowValues);
    }
  }

  return rows.map((r) => {
    const padded = new Array(maxCols).fill('');
    for (let i = 0; i < r.length; i += 1) padded[i] = r[i] ?? '';
    return padded;
  });
}

function splitCsvLine(line, delimiter) {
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

function parseCsvTextToTable(rawText) {
  const clean = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = clean
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [], records: [] };

  const headerLine = lines[0];
  const commaCount = (headerLine.match(/,/g) || []).length;
  const semiCount = (headerLine.match(/;/g) || []).length;
  const tabCount = (headerLine.match(/\t/g) || []).length;
  const delimiter = tabCount >= commaCount && tabCount >= semiCount && tabCount > 0 ? '\t' : semiCount > commaCount ? ';' : ',';

  const firstCols = splitCsvLine(headerLine, delimiter);
  const looksLikeHeader = firstCols.some((c) => /[a-zA-Z_]/.test(c));
  const headers = looksLikeHeader
    ? firstCols.map((h, i) => String(h || `kolom_${i + 1}`).trim())
    : firstCols.map((_, i) => (i === 0 ? 'nomor' : i === 1 ? 'nama' : i === 2 ? 'keterangan' : `kolom_${i + 1}`));
  const startIdx = looksLikeHeader ? 1 : 0;

  const dataRows = lines.slice(startIdx).map((line) => splitCsvLine(line, delimiter));
  const records = dataRows.map((cols) => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = cols[idx] ?? '';
    });
    return obj;
  });
  return { headers, rows: dataRows, records };
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function parseTabularFile(file) {
  if (!file) throw new Error('File tidak dipilih');
  const fileName = String(file.name || '').trim();
  const isXlsx = /\.xlsx$/i.test(fileName) || file.type === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  if (!isXlsx) {
    const rawText = await file.text();
    const parsed = parseCsvTextToTable(rawText);
    return {
      kind: 'csv',
      fileName,
      sheetName: null,
      headers: parsed.headers,
      rows: parsed.rows,
      records: parsed.records,
      rawText,
      xlsxBase64: null,
    };
  }

  const ab = await file.arrayBuffer();
  const entries = await readBrowserZipEntries(ab);
  const { sheetName, sheetXml } = resolveFirstWorksheetXml(entries);
  if (!sheetXml) {
    throw new Error('Worksheet pertama pada file .xlsx tidak ditemukan atau kosong');
  }
  const sharedStrings = parseSharedStringsXml(entries.get('xl/sharedStrings.xml') || '');
  const matrix = parseWorksheetMatrix(sheetXml, sharedStrings);
  if (matrix.length === 0) {
    return {
      kind: 'xlsx',
      fileName,
      sheetName,
      headers: [],
      rows: [],
      records: [],
      rawText: '',
      xlsxBase64: uint8ToBase64(new Uint8Array(ab)),
    };
  }

  const firstRow = matrix[0];
  const looksLikeHeader = firstRow.some((c) => /[a-zA-Z_]/.test(String(c || '')) && !/^\+?\d+$/.test(String(c || '').trim()));
  const headers = looksLikeHeader
    ? firstRow.map((h, i) => String(h || `kolom_${i + 1}`).trim())
    : firstRow.map((_, i) => (i === 0 ? 'nomor' : i === 1 ? 'nama' : i === 2 ? 'keterangan' : `kolom_${i + 1}`));
  const dataRows = looksLikeHeader ? matrix.slice(1) : matrix;
  const records = dataRows.map((cols) => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = cols[idx] ?? '';
    });
    return obj;
  });

  return {
    kind: 'xlsx',
    fileName,
    sheetName,
    headers,
    rows: dataRows,
    records,
    rawText: null,
    xlsxBase64: uint8ToBase64(new Uint8Array(ab)),
  };
}

export function autoSuggestColumnMapping(headers = []) {
  const lowerHeaders = headers.map((h) => ({ raw: h, norm: String(h || '').trim().toLowerCase() }));
  const findFirst = (patterns) => {
    for (const pat of patterns) {
      const hit = lowerHeaders.find((item) => pat.test(item.norm));
      if (hit) return hit.raw;
    }
    return '';
  };

  const phoneCol =
    findFirst([
      /^(nomor|phone|phone_number|no_hp|no_wa|whatsapp|hp|wa|to|target)$/,
      /(nomor|phone|whatsapp|no_hp|telp|telepon|mobile|kontak)/,
    ]) || headers[0] || '';
  const nameCol = findFirst([/^(nama|name|full_name|pasien|pelanggan|customer)$/, /(nama|name|pasien|client)/]);
  const notesCol = findFirst([/^(keterangan|notes|note|catatan|info|poli|unit)$/, /(keterangan|note|catatan|poli|bagian)/]);
  const msgCol = findFirst([/^(pesan|message|msg|teks|text|body)$/, /(pesan|message|isi)/]);

  return {
    phoneCol,
    nameCol: nameCol !== phoneCol ? nameCol : '',
    notesCol: notesCol !== phoneCol && notesCol !== nameCol ? notesCol : '',
    msgCol: msgCol !== phoneCol ? msgCol : '',
  };
}

export function applyColumnMappingToRecords(records = [], mapping = {}) {
  const phoneCol = String(mapping.phoneCol || '').trim();
  const nameCol = String(mapping.nameCol || '').trim();
  const notesCol = String(mapping.notesCol || '').trim();
  const msgCol = String(mapping.msgCol || '').trim();

  return (records || []).map((rec) => {
    const row = rec && typeof rec === 'object' ? rec : {};
    const phone = phoneCol ? String(row[phoneCol] ?? '').trim() : '';
    const name = nameCol ? String(row[nameCol] ?? '').trim() : '';
    const notes = notesCol ? String(row[notesCol] ?? '').trim() : '';
    const message = msgCol ? String(row[msgCol] ?? '').trim() : '';
    const customFields = {};
    for (const [k, v] of Object.entries(row)) {
      if ([phoneCol, nameCol, notesCol, msgCol].includes(k)) continue;
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        customFields[k.toLowerCase()] = String(v).trim();
      }
    }
    return {
      to: phone,
      phone_number: phone,
      nama: name,
      name,
      keterangan: notes,
      notes,
      ...(message ? { message } : {}),
      custom_fields: customFields,
      variables: {
        nama: name,
        nomor: phone,
        keterangan: notes,
        ...customFields,
      },
    };
  });
}

export function openColumnMapperModal(parsedTable, { mode = 'contacts' } = {}) {
  if (!parsedTable || !Array.isArray(parsedTable.headers) || parsedTable.headers.length === 0) {
    showToast('File tidak memiliki baris atau kolom yang dapat dibaca', 'warn');
    return Promise.resolve(null);
  }
  const { escapeHtml } = window.GwUtils || { escapeHtml: (s) => String(s ?? '') };
  const headers = parsedTable.headers;
  const suggested = autoSuggestColumnMapping(headers);
  const sampleRows = (parsedTable.records || []).slice(0, 4);

  const buildSelectOpts = (selectedVal, allowEmpty = true, emptyLabel = '-- Abaikan --') => {
    const opts = allowEmpty ? [`<option value="">${escapeHtml(emptyLabel)}</option>`] : [];
    for (const h of headers) {
      opts.push(`<option value="${escapeHtml(h)}" ${selectedVal === h ? 'selected' : ''}>${escapeHtml(h)}</option>`);
    }
    return opts.join('');
  };

  const previewHeaderHtml = headers
    .slice(0, 6)
    .map((h) => `<th class="px-2 py-1 text-left font-semibold">${escapeHtml(h)}</th>`)
    .join('');
  const previewBodyHtml = sampleRows
    .map(
      (r) =>
        `<tr class="border-t border-[var(--border-subtle)]">${headers
          .slice(0, 6)
          .map((h) => `<td class="px-2 py-1 truncate max-w-[120px]">${escapeHtml(r[h] ?? '')}</td>`)
          .join('')}</tr>`
    )
    .join('');

  return new Promise((resolve) => {
    const modal = byId('columnMapperModal');
    if (!modal) return resolve(null);
    modal.innerHTML = `
      <div class="app-modal-panel app-surface-elevated rounded-[20px] max-w-2xl w-full p-5 space-y-4 my-auto text-xs">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h3 id="colMapperHeading" class="text-base font-bold app-text-primary">Petakan Kolom File (${escapeHtml(parsedTable.fileName || 'Spreadsheet')})</h3>
            <p class="text-xs app-text-muted">${parsedTable.sheetName ? `Sheet: ${escapeHtml(parsedTable.sheetName)} | ` : ''}${Number(parsedTable.records?.length || 0)} baris data terdeteksi.</p>
          </div>
          <button type="button" data-map-cancel="1" aria-label="Tutup pemetaan kolom" class="app-btn app-btn-ghost p-2">Tutup</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label for="colMapPhone" class="app-label">Kolom Nomor WhatsApp (Wajib)</label>
            <select id="colMapPhone" class="app-input text-xs">${buildSelectOpts(suggested.phoneCol, false)}</select>
          </div>
          <div>
            <label for="colMapName" class="app-label">Kolom Nama Kontak {nama}</label>
            <select id="colMapName" class="app-input text-xs">${buildSelectOpts(suggested.nameCol)}</select>
          </div>
          <div>
            <label for="colMapNotes" class="app-label">Kolom Keterangan / Catatan {keterangan}</label>
            <select id="colMapNotes" class="app-input text-xs">${buildSelectOpts(suggested.notesCol)}</select>
          </div>
          ${
            mode === 'broadcast'
              ? `<div>
                  <label for="colMapMsg" class="app-label">Kolom Pesan Kustom (Opsional)</label>
                  <select id="colMapMsg" class="app-input text-xs">${buildSelectOpts(suggested.msgCol)}</select>
                </div>`
              : '<div class="flex items-end"><p class="text-[11px] app-text-muted">Kolom lainnya otomatis disimpan ke atribut custom_fields kontak.</p></div>'
          }
        </div>
        <div class="app-subcard p-2.5 overflow-x-auto">
          <p class="font-semibold app-text-secondary mb-1.5">Pratinjau 4 Baris Pertama</p>
          <table class="w-full text-[11px]">
            <thead><tr class="app-text-muted">${previewHeaderHtml}</tr></thead>
            <tbody>${previewBodyHtml || '<tr><td class="py-2 app-text-muted">Tidak ada baris preview</td></tr>'}</tbody>
          </table>
        </div>
        <div class="flex justify-end gap-2 pt-2 border-t border-[var(--border-subtle)]">
          <button type="button" data-map-cancel="1" class="app-btn app-btn-sm app-btn-secondary">Batal</button>
          <button type="button" data-map-confirm="1" class="app-btn app-btn-sm app-btn-primary">Gunakan Data (${Number(parsedTable.records?.length || 0)} Baris)</button>
        </div>
      </div>
    `;

    let closed = false;
    let classObserver = null;
    const finish = (result, shouldCloseModal = true) => {
      if (closed) return;
      closed = true;
      modal.removeEventListener('click', onModalClick);
      if (classObserver) {
        classObserver.disconnect();
        classObserver = null;
      }
      if (shouldCloseModal) {
        closeModal('columnMapperModal');
      }
      resolve(result);
    };
    const onModalClick = (e) => {
      if (e.target.closest('[data-map-cancel]')) {
        finish(null);
        return;
      }
      if (e.target.closest('[data-map-confirm]')) {
        const phoneCol = modal.querySelector('#colMapPhone')?.value || '';
        if (!phoneCol) {
          showToast('Pilih kolom nomor WhatsApp terlebih dahulu', 'warn');
          return;
        }
        finish({
          phoneCol,
          nameCol: modal.querySelector('#colMapName')?.value || '',
          notesCol: modal.querySelector('#colMapNotes')?.value || '',
          msgCol: modal.querySelector('#colMapMsg')?.value || '',
        });
      }
    };
    modal.addEventListener('click', onModalClick);
    openModal('columnMapperModal');
    if (typeof MutationObserver === 'function') {
      classObserver = new MutationObserver(() => {
        if (modal.classList.contains('hidden') || modal.classList.contains('is-closing')) {
          finish(null, false);
        }
      });
      classObserver.observe(modal, { attributes: true, attributeFilter: ['class'] });
    }
    window.LiveSelect?.refresh?.();
    modal.querySelector('#colMapPhone')?.focus({ preventScroll: true });
  });
}
