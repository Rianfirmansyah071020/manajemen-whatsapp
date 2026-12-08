'use strict';

const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('File XLSX/ZIP tidak valid atau rusak');
  }

  let eocdOffset = -1;
  const searchFloor = Math.max(0, buffer.length - 65558);
  for (let i = buffer.length - 22; i >= searchFloor; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Header ZIP End-of-Central-Directory tidak ditemukan pada file XLSX');
  }

  const cdCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const files = new Map();
  let ptr = cdOffset;

  for (let i = 0; i < cdCount && ptr + 46 <= buffer.length; i += 1) {
    if (buffer.readUInt32LE(ptr) !== CD_SIG) break;
    const compressionMethod = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const uncompressedSize = buffer.readUInt32LE(ptr + 24);
    const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const fileName = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (fileName.endsWith('/') || localHeaderOffset + 30 > buffer.length) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES || compressedSize > MAX_ZIP_ENTRY_BYTES) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== LFH_SIG) continue;
    const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = Math.min(buffer.length, dataStart + compressedSize);
    const rawSlice = buffer.subarray(dataStart, dataEnd);

    if (compressionMethod === 0) {
      files.set(fileName, rawSlice);
    } else if (compressionMethod === 8) {
      try {
        files.set(fileName, zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES }));
      } catch {
        // Skip unreadable/corrupt compressed entries
      }
    }
  }

  return files;
}

function colLettersToIndex(colLetters = 'A') {
  let idx = 0;
  const upper = String(colLetters || 'A').toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    }
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(xmlText = '') {
  const strings = [];
  if (!xmlText) return strings;
  const siMatches = xmlText.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
  for (const si of siMatches) {
    const tParts = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
    const combined = tParts
      .map((part) => decodeXmlEntities(part.replace(/^<t\b[^>]*>/, '').replace(/<\/t>$/, '')))
      .join('');
    strings.push(combined);
  }
  return strings;
}

function resolveFirstWorksheetPath(files) {
  const workbookXml = files.get('xl/workbook.xml')?.toString('utf8') || '';
  const relsXml = files.get('xl/_rels/workbook.xml.rels')?.toString('utf8') || '';

  const firstSheetAttrs = (workbookXml.match(/<sheet\b([^>]*)>/i) || [])[1] || '';
  const extractedName = (firstSheetAttrs.match(/\bname="([^"]*)"/i) || [])[1] || '';
  const extractedRid = (firstSheetAttrs.match(/\br:id="([^"]*)"/i) || [])[1] || '';
  const sheetMatch = firstSheetAttrs && extractedRid ? [firstSheetAttrs, extractedName, extractedRid] : null;
  const sheetName = sheetMatch ? decodeXmlEntities(sheetMatch[1]) : 'Sheet1';
  const relId = sheetMatch?.[2] || '';

  if (relId && relsXml) {
    const escapedRelId = relId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const relTagMatch = relsXml.match(new RegExp(`<Relationship\\b[^>]*\\bId="${escapedRelId}"[^>]*>`, 'i'));
    const relMatch = relTagMatch ? relTagMatch[0].match(/\bTarget="([^"]+)"/i) : null;
    if (relMatch?.[1]) {
      const target = relMatch[1].replace(/^\/+/, '');
      const fullPath = target.startsWith('xl/') ? target : `xl/${target}`;
      if (files.has(fullPath)) return { sheetName, sheetPath: fullPath };
    }
  }

  for (const key of files.keys()) {
    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(key)) {
      return { sheetName, sheetPath: key };
    }
  }
  return { sheetName, sheetPath: null };
}

function parseWorksheetRows(sheetXml = '', sharedStrings = []) {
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

      const typeMatch = openTag.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';

      if (cellType === 'inlineStr') {
        const inlineParts = cellXml.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
        val = inlineParts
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
    for (let i = 0; i < r.length; i += 1) {
      padded[i] = r[i] ?? '';
    }
    return padded;
  });
}

function parseXlsxBuffer(buffer) {
  const files = readZipEntries(buffer);
  const { sheetName, sheetPath } = resolveFirstWorksheetPath(files);
  if (!sheetPath || !files.has(sheetPath)) {
    throw new Error('Worksheet tidak ditemukan dalam file XLSX');
  }
  const sharedStringsXml = files.get('xl/sharedStrings.xml')?.toString('utf8') || '';
  const sharedStrings = parseSharedStrings(sharedStringsXml);
  const sheetXml = files.get(sheetPath).toString('utf8');
  const matrix = parseWorksheetRows(sheetXml, sharedStrings);
  if (matrix.length === 0) {
    return { sheetName, headers: [], rows: [], records: [] };
  }

  const firstRow = matrix[0] || [];
  const looksLikeHeader = firstRow.some((h) => /[a-zA-Z_]/.test(String(h || '')));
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

  return { sheetName, headers, rows: dataRows, records };
}

module.exports = {
  parseXlsxBuffer,
};
