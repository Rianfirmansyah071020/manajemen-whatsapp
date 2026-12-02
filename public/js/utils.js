(() => {
  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function parseIsoOrSqliteUtc(isoOrSqliteDate) {
    if (!isoOrSqliteDate) return null;
    if (isoOrSqliteDate instanceof Date) {
      return Number.isNaN(isoOrSqliteDate.getTime()) ? null : isoOrSqliteDate;
    }
    const str = String(isoOrSqliteDate).trim();
    if (!str) return null;
    const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(str);
    const normalized = str.includes('T')
      ? hasExplicitTz
        ? str
        : `${str}Z`
      : `${str.replace(' ', 'T')}${hasExplicitTz ? '' : 'Z'}`;
    const dt = new Date(normalized);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  function formatTime(isoOrSqliteDate) {
    if (!isoOrSqliteDate) return 'Belum aktif';
    const dt = parseIsoOrSqliteUtc(isoOrSqliteDate);
    if (!dt) return String(isoOrSqliteDate);
    return dt.toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function formatWibDatetimeLocal(isoOrSqliteDate) {
    const dt = parseIsoOrSqliteUtc(isoOrSqliteDate);
    if (!dt) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(dt);
    const map = {};
    parts.forEach((p) => {
      if (p.type !== 'literal') map[p.type] = p.value;
    });
    return `${map.year}-${map.month}-${map.day}T${map.hour}:${map.minute}`;
  }

  function formatStatusLabel(rawStatus) {
    const key = String(rawStatus || '').toLowerCase();
    const labels = {
      queued: 'Antre',
      processing: 'Diproses',
      sent: 'Terkirim',
      delivered: 'Tersampaikan',
      read: 'Dibaca',
      played: 'Diputar',
      failed: 'Gagal',
      received: 'Masuk',
      pending: 'Terjadwal',
      running: 'Berjalan',
      dispatched: 'Dikirim ke Antrean',
      partial: 'Sebagian',
      completed: 'Selesai',
      paused: 'Dijeda',
      cancelled: 'Dibatalkan',
    };
    return labels[key] || rawStatus || '-';
  }

  function formatUptime(totalSeconds) {
    const secs = Number(totalSeconds) || 0;
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) return `${h}j ${m}m`;
    if (m > 0) return `${m}m ${s}d`;
    return `${s} dtk`;
  }

  function debounce(fn, waitMs = 200) {
    let timer = null;
    const wrapped = (...args) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        fn(...args);
      }, waitMs);
    };
    wrapped.cancel = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    return wrapped;
  }

  function canonicalPeerKeyClient(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    if (str.endsWith('@g.us')) return str;
    let digits = str.split('@')[0].replace(/\D/g, '');
    if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
    else if (digits.startsWith('8')) digits = `62${digits}`;
    return digits || str;
  }

  function detectCsvDelimiterClient(line) {
    const semicolons = (String(line || '').match(/;/g) || []).length;
    const commas = (String(line || '').match(/,/g) || []).length;
    return semicolons > commas ? ';' : ',';
  }

  function parseCsvRowLine(line, delimiter = ',') {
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

  function splitCsvRecordsClient(rawText) {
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

  function parseFlexibleBulkCsv(rawText) {
    const lines = splitCsvRecordsClient(rawText);
    if (lines.length === 0) return { rows: [], detectedVars: [] };

    const delimiter = detectCsvDelimiterClient(lines[0]);
    const firstCols = parseCsvRowLine(lines[0], delimiter).map((h) => h.toLowerCase().trim());
    const looksLikeHeader = firstCols.some((h) =>
      ['nomor', 'phone', 'phone_number', 'to', 'no_hp', 'hp', 'wa', 'nama', 'name'].includes(h)
    );
    const headers = looksLikeHeader ? firstCols : ['nomor', 'nama', 'keterangan'];
    const startIdx = looksLikeHeader ? 1 : 0;

    const phoneHeaders = new Set(['nomor', 'phone', 'phone_number', 'to', 'no_hp', 'hp', 'wa', 'telepon']);
    const rows = [];
    for (let i = startIdx; i < lines.length; i += 1) {
      const cols = parseCsvRowLine(lines[i], delimiter);
      const obj = { to: '', nama: '', keterangan: '', variables: {} };
      headers.forEach((rawKey, idx) => {
        const key = String(rawKey || `kolom_${idx + 1}`).trim().toLowerCase();
        const val = String(cols[idx] ?? '').trim();
        if (!val) return;
        obj.variables[key] = val;
        if (!obj.to && phoneHeaders.has(key)) obj.to = val;
        if (!obj.nama && (key === 'nama' || key === 'name')) obj.nama = val;
        if (!obj.keterangan && (key === 'keterangan' || key === 'notes')) obj.keterangan = val;
      });
      if (!obj.to && cols[0]) obj.to = String(cols[0]).trim();
      if (obj.to && obj.to.length >= 6) {
        rows.push(obj);
      }
    }
    const detectedVars = headers.filter((h) => !phoneHeaders.has(h));
    const dataRowTotal = Math.max(0, lines.length - startIdx);
    return { rows, detectedVars, skippedCount: Math.max(0, dataRowTotal - rows.length) };
  }

  function getGreetingClientToken() {
    const hr = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Jakarta',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date())
    );
    if (hr >= 4 && hr <= 10) return 'pagi';
    if (hr >= 11 && hr <= 14) return 'siang';
    if (hr >= 15 && hr <= 17) return 'sore';
    return 'malam';
  }

  function renderLocalClientPreview(rawTemplate, vars = {}) {
    const map = { sapaan_waktu: getGreetingClientToken() };
    for (const [k, v] of Object.entries(vars || {})) {
      map[String(k).toLowerCase()] = String(v ?? '');
    }
    let out = String(rawTemplate || '').replace(/\{\{\s*([^}|]+?)(?:\|([^}]*))?\s*\}\}/g, (_m, k, fb) => {
      const val = map[String(k).trim().toLowerCase()];
      if (val !== undefined && String(val).trim() !== '') return String(val);
      return fb !== undefined ? String(fb).trim() : '';
    });
    const spinRe = /\{([^{}]+?\|[^{}]*?)\}/g;
    for (let i = 0; i < 6; i += 1) {
      let changed = false;
      out = out.replace(spinRe, (fullMatch, inner, offset, str) => {
        const isDouble =
          offset > 0 && str[offset - 1] === '{' && str[offset + fullMatch.length] === '}';
        if (isDouble) return fullMatch;
        changed = true;
        return inner.split('|')[0] || '';
      });
      if (!changed) break;
    }
    return out.trim();
  }

  function parseVariantsInput(rawText) {
    return String(rawText || '')
      .split(/\r?\n---\r?\n/g)
      .map((v) => v.trim())
      .filter(Boolean);
  }

  window.GwUtils = {
    escapeHtml,
    parseIsoOrSqliteUtc,
    formatTime,
    formatWibDatetimeLocal,
    formatStatusLabel,
    formatUptime,
    debounce,
    canonicalPeerKeyClient,
    detectCsvDelimiterClient,
    parseCsvRowLine,
    parseFlexibleBulkCsv,
    getGreetingClientToken,
    renderLocalClientPreview,
    parseVariantsInput,
  };
})();
