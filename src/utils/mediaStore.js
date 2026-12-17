const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/amr': '.amr',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/webm': '.webm',
  'video/mp4': '.mp4',
  'video/3gpp': '.3gp',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/csv': '.csv',
  'application/zip': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/octet-stream': '.bin',
};

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.amr': 'audio/amr',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.3gp': 'video/3gpp',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const BLOCKED_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/javascript',
  'text/javascript',
  'application/x-javascript',
  'application/x-msdownload',
  'application/x-executable',
  'application/x-sh',
  'application/x-csh',
  'application/x-bat',
  'text/x-php',
  'application/x-httpd-php',
]);

const ALLOWED_EXACT_MIMES = new Set([
  ...Object.keys(MIME_TO_EXT),
  'text/tab-separated-values',
  'application/vnd.ms-powerpoint',
]);

function sanitizeMimeType(rawMime, fallback = 'application/octet-stream') {
  const clean = String(rawMime || '')
    .replace(/[\r\n\0]/g, '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(clean) && clean.length <= 120) {
    return clean;
  }
  return fallback;
}

function isAllowedMediaMime(rawMime) {
  const mime = sanitizeMimeType(rawMime, '');
  if (!mime || BLOCKED_MIME_TYPES.has(mime)) return false;
  if (ALLOWED_EXACT_MIMES.has(mime)) return true;
  if (mime.startsWith('audio/') || mime.startsWith('video/')) return true;
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return true;
  return false;
}

function resolveStrictMagicEnabled(strictOverride = null) {
  if (strictOverride !== null && strictOverride !== undefined) {
    return Boolean(strictOverride);
  }
  const rawEnv = String(process.env.STRICT_MEDIA_MAGIC || '').trim().toLowerCase();
  if (rawEnv === 'true') return true;
  if (rawEnv === 'false') return false;
  try {
    const core = require('../db/core');
    if (core && typeof core.isDbOpen === 'function' && core.isDbOpen()) {
      return core.getGatewaySetting('strict_media_magic', 'false') === 'true';
    }
  } catch {
    // Ignore during standalone utility unit usage
  }
  return process.env.NODE_ENV === 'production';
}

function verifyMagicBytes(buf, mime, strictOverride = null) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  // Always reject executable binaries (Windows PE, ELF, Mach-O) masquerading under any allowed MIME.
  if (
    (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) ||
    (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) ||
    (buf.length >= 4 &&
      ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
        (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe)))
  ) {
    return false;
  }
  // Always reject HTML/SVG/Script active payloads disguised as image/PDF/document MIME types.
  if (mime.startsWith('image/') || mime === 'application/pdf' || mime.includes('officedocument')) {
    const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
    if (
      head.startsWith('<!doctype html') ||
      head.startsWith('<html') ||
      head.startsWith('<script') ||
      head.startsWith('<svg')
    ) {
      return false;
    }
  }
  if (!resolveStrictMagicEnabled(strictOverride)) {
    return true;
  }
  if (mime === 'image/png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/gif') {
    return buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'GIF8';
  }
  if (mime === 'image/webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'application/pdf') {
    return buf.subarray(0, 32).toString('latin1').includes('%PDF-');
  }
  if (
    mime === 'application/zip' ||
    mime.startsWith('application/vnd.openxmlformats-officedocument.')
  ) {
    return buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
  }
  return true;
}

function sanitizeFilename(rawName, fallback = 'attachment') {
  const normalized = String(rawName || '')
    .replace(/[\r\n\0]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/["'<>|:*?]/g, '_')
    .trim();
  const base = path.basename(normalized).replace(/^\.+/, '').trim();
  let safe = base;
  if (base.length > 140) {
    const ext = path.extname(base).slice(0, 12);
    const stem = base.slice(0, Math.max(1, 140 - ext.length));
    safe = `${stem}${ext}`;
  }
  return safe || fallback;
}

const KNOWN_MEDIA_EXTENSIONS = new Set([
  ...Object.keys(EXT_TO_MIME),
  '.opus',
  '.tsv',
  '.ppt',
  '.rar',
  '.7z',
  '.odt',
  '.ods',
  '.odp',
  '.rtf',
  '.vcf',
  '.ics',
  '.heic',
  '.avif',
  '.bmp',
  '.tif',
  '.tiff',
]);

function extractFilenameFromUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.startsWith('local://')) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    let pathname = parsed.pathname || '';
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // Keep raw pathname when percent-encoding is malformed
    }
    const seg = path.posix.basename(pathname.replace(/\\/g, '/')).trim();
    if (!seg || seg === '.' || seg === '..') return '';
    const ext = path.extname(seg).toLowerCase();
    if (!ext || !KNOWN_MEDIA_EXTENSIONS.has(ext)) return '';
    const stem = seg.slice(0, seg.length - ext.length).trim();
    if (!stem) return '';
    const clean = sanitizeFilename(seg, '');
    if (!clean || clean === 'attachment') return '';
    return clean;
  } catch {
    return '';
  }
}

function parseContentDispositionFilename(headerVal) {
  const raw = String(headerVal || '').trim();
  if (!raw) return '';
  const extMatch = raw.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|)([^;\r\n]+)/i);
  if (extMatch && extMatch[1]) {
    const token = extMatch[1].trim().replace(/^["']|["']$/g, '');
    let decoded = token;
    try {
      decoded = decodeURIComponent(token);
    } catch {
      // Keep raw token if percent-encoding is malformed
    }
    const clean = sanitizeFilename(decoded, '');
    if (clean && clean !== 'attachment') return clean;
  }
  const quotedMatch = raw.match(/filename\s*=\s*"([^"\r\n]+)"/i);
  if (quotedMatch && quotedMatch[1]) {
    const clean = sanitizeFilename(quotedMatch[1], '');
    if (clean && clean !== 'attachment') return clean;
  }
  const unquotedMatch = raw.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (unquotedMatch && unquotedMatch[1]) {
    const clean = sanitizeFilename(unquotedMatch[1].replace(/^['"]|['"]$/g, ''), '');
    if (clean && clean !== 'attachment') return clean;
  }
  return '';
}

function ensureFilenameExtension(filename, mimetype, fallbackBase = 'attachment') {
  const clean = sanitizeFilename(filename, '');
  const mimeExt = MIME_TO_EXT[sanitizeMimeType(mimetype, '')] || '';
  const validMimeExt = mimeExt && mimeExt !== '.bin' ? mimeExt : '';
  if (!clean || clean === 'attachment') {
    return `${fallbackBase}${validMimeExt || '.bin'}`;
  }
  if (!path.extname(clean) && validMimeExt) {
    return `${clean}${validMimeExt}`;
  }
  return clean;
}

function buildContentDisposition(dispositionType, filename) {
  const cleanName = sanitizeFilename(filename, 'attachment');
  const asciiFallback = cleanName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'attachment';
  const encoded = encodeURIComponent(cleanName).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function getMediaBaseDir() {
  return path.resolve(process.env.MEDIA_STORAGE_PATH || './data/media');
}

function sanitizeSubdir(subdir) {
  return subdir === 'inbound' ? 'inbound' : 'outbound';
}

function inferMimeFromFilename(filename, fallback = 'application/octet-stream') {
  const raw = String(filename || '').trim();
  if (!raw) return fallback;
  let candidate = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      candidate = new URL(raw).pathname || raw;
    } catch {
      candidate = raw.split(/[?#]/)[0];
    }
  } else {
    candidate = raw.split(/[?#]/)[0];
  }
  const ext = path.extname(candidate).trim().toLowerCase();
  return EXT_TO_MIME[ext] || fallback;
}

function inferExtension(filename, mimetype) {
  const fromName = path.extname(String(filename || '')).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10);
  if (fromName && fromName.length > 1) return fromName.toLowerCase();
  const cleanMime = String(mimetype || '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[cleanMime] || '.bin';
}

function validateBufferMediaSecurity(buf, safeMime, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { ok: false, error: 'File media lampiran kosong atau tidak valid' };
  }
  if (!isAllowedMediaMime(safeMime)) {
    return { ok: false, error: `Tipe MIME "${safeMime}" tidak diizinkan untuk keamanan` };
  }
  if (options.skipMagicCheck !== true && !verifyMagicBytes(buf, safeMime, options.strictMagic)) {
    return { ok: false, error: `Konten biner file tidak sesuai dengan tipe "${safeMime}"` };
  }
  return { ok: true, buf };
}

function decodeValidatedBase64(base64, safeMime, options = {}) {
  if (!base64 || typeof base64 !== 'string') return { ok: false, error: 'Base64 media kosong' };
  const cleanBase64 = base64.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  if (!cleanBase64 || cleanBase64.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
    return { ok: false, error: 'Format base64 lampiran tidak valid' };
  }
  const buf = Buffer.from(cleanBase64, 'base64');
  return validateBufferMediaSecurity(buf, safeMime, options);
}

async function writeMediaBufferAsync({ buf, safeMime, safeFilename, storedName, folder, sha }) {
  const targetDir = path.join(getMediaBaseDir(), folder);
  const targetPath = path.join(targetDir, storedName);
  await fs.promises.mkdir(targetDir, { recursive: true });
  let existed = true;
  try {
    await fs.promises.access(targetPath, fs.constants.F_OK);
  } catch {
    existed = false;
    await fs.promises.writeFile(targetPath, buf);
  }
  return {
    existed,
    mediaRef: `local://${folder}/${storedName}`,
    mimetype: safeMime,
    filename: safeFilename,
    sizeBytes: buf.length,
    sha256: sha,
  };
}

function storeBase64Media({ base64, mimetype = 'application/octet-stream', filename = 'attachment', subdir = 'outbound', skipMagicCheck = false } = {}) {
  const folder = sanitizeSubdir(subdir);
  const safeMime = sanitizeMimeType(mimetype);
  const decoded = decodeValidatedBase64(base64, safeMime, { skipMagicCheck });
  if (!decoded.ok) return null;

  const { buf } = decoded;
  const effectiveName = ensureFilenameExtension(filename, safeMime, 'attachment');
  const ext = inferExtension(effectiveName, safeMime);
  const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  const storedName = `${sha}${ext}`;
  const targetDir = path.join(getMediaBaseDir(), folder);
  const targetPath = path.join(targetDir, storedName);
  fs.mkdirSync(targetDir, { recursive: true });
  if (!fs.existsSync(targetPath)) {
    fs.writeFileSync(targetPath, buf);
  }

  return {
    mediaRef: `local://${folder}/${storedName}`,
    mimetype: safeMime,
    filename: effectiveName,
    sizeBytes: buf.length,
    sha256: sha,
  };
}

async function storeBase64MediaAsync({ base64, mimetype = 'application/octet-stream', filename = 'attachment', subdir = 'outbound', skipMagicCheck = false } = {}) {
  const folder = sanitizeSubdir(subdir);
  const safeMime = sanitizeMimeType(mimetype);
  const decoded = decodeValidatedBase64(base64, safeMime, { skipMagicCheck });
  if (!decoded.ok) return null;

  const { buf } = decoded;
  const effectiveName = ensureFilenameExtension(filename, safeMime, 'attachment');
  const ext = inferExtension(effectiveName, safeMime);
  const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  const storedName = `${sha}${ext}`;
  const written = await writeMediaBufferAsync({
    buf,
    safeMime,
    safeFilename: effectiveName,
    storedName,
    folder,
    sha,
  });

  return {
    mediaRef: written.mediaRef,
    mimetype: written.mimetype,
    filename: written.filename,
    sizeBytes: written.sizeBytes,
    sha256: written.sha256,
  };
}

async function storeBufferMediaAsync({
  buffer,
  mimetype = 'application/octet-stream',
  filename = 'attachment',
  subdir = 'outbound',
  skipMagicCheck = false,
  strictMagic = null,
} = {}) {
  const folder = sanitizeSubdir(subdir);
  const safeMime = sanitizeMimeType(mimetype);
  const checked = validateBufferMediaSecurity(buffer, safeMime, { skipMagicCheck, strictMagic });
  if (!checked.ok) return null;

  const effectiveName = ensureFilenameExtension(filename, safeMime, 'attachment');
  const ext = inferExtension(effectiveName, safeMime);
  const sha = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 32);
  const storedName = `${sha}${ext}`;
  const written = await writeMediaBufferAsync({
    buf: buffer,
    safeMime,
    safeFilename: effectiveName,
    storedName,
    folder,
    sha,
  });

  return {
    mediaRef: written.mediaRef,
    mimetype: written.mimetype,
    filename: written.filename,
    sizeBytes: written.sizeBytes,
    sha256: written.sha256,
  };
}

function resolveLocalMediaPath(mediaRef) {
  if (!mediaRef || typeof mediaRef !== 'string' || !mediaRef.startsWith('local://')) {
    return null;
  }
  const rel = mediaRef.slice('local://'.length).replace(/^\/+/, '');
  if (!rel || rel.includes('..')) return null;

  const baseDir = getMediaBaseDir();
  const resolved = path.resolve(baseDir, rel);
  if (!resolved.startsWith(baseDir + path.sep)) {
    return null;
  }
  try {
    if (!fs.statSync(resolved).isFile()) return null;
  } catch {
    return null;
  }
  return resolved;
}

function deleteLocalMediaFiles(itemsOrRefs = [], protectedRefs = null, options = {}) {
  const list = Array.isArray(itemsOrRefs) ? itemsOrRefs : [itemsOrRefs];
  const protectedSet = protectedRefs instanceof Set ? protectedRefs : null;
  const allowSubdirs = Array.isArray(options.allowSubdirs) ? options.allowSubdirs : ['outbound'];
  const allowedPrefixes = allowSubdirs.map((d) => `local://${sanitizeSubdir(d)}/`);
  let removed = 0;
  for (const entry of list) {
    const ref = typeof entry === 'string' ? entry : entry?.url || entry?.mediaRef;
    const strRef = ref ? String(ref) : '';
    if (!strRef || !allowedPrefixes.some((prefix) => strRef.startsWith(prefix))) continue;
    if (protectedSet && protectedSet.has(strRef)) continue;
    const resolved = resolveLocalMediaPath(strRef);
    if (resolved) {
      try {
        fs.unlinkSync(resolved);
        removed += 1;
      } catch {
        // Ignore transient unlink errors.
      }
    }
  }
  return removed;
}

function pruneOldMediaFiles(days = 90, protectedRefs = new Set(), options = {}) {
  const baseDir = getMediaBaseDir();
  if (!fs.existsSync(baseDir)) return 0;
  const safeDays = Math.max(1, Math.floor(Number(days) || 90));
  const cutoffMs = Date.now() - safeDays * 86400 * 1000;
  const orphanGraceMs = Number.isFinite(Number(options.orphanGraceMs))
    ? Math.max(60 * 1000, Number(options.orphanGraceMs))
    : 60 * 60 * 1000;
  const protectedSet = protectedRefs instanceof Set ? protectedRefs : new Set(protectedRefs || []);
  let removed = 0;

  for (const sub of ['outbound', 'inbound']) {
    const dir = path.join(baseDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const mediaRef = `local://${sub}/${name}`;
      if (protectedSet.has(mediaRef)) continue;
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        // Orphaned outbound files (no DB row referencing them) can be reclaimed after grace window;
        // inbound files follow retention age unless unreferenced after expiry.
        const threshold = sub === 'outbound' && protectedRefs instanceof Set ? Date.now() - orphanGraceMs : cutoffMs;
        if (stat.mtimeMs < threshold) {
          fs.unlinkSync(fullPath);
          removed += 1;
        }
      } catch {
        // Ignore transient unlink errors
      }
    }
  }
  return removed;
}

async function resolveOutboundMediaItems(body = {}, options = {}) {
  const maxItems = Math.min(20, Math.max(1, Number(options.maxItems || process.env.MAX_MEDIA_ITEMS || 10) || 10));
  const maxFileBytes = Math.max(
    256 * 1024,
    Number(options.maxFileBytes || process.env.MAX_MEDIA_FILE_MB || 12) * 1024 * 1024
  );
  const maxTotalBytes = Math.max(
    maxFileBytes,
    Number(options.maxTotalBytes || process.env.MAX_MEDIA_TOTAL_MB || 30) * 1024 * 1024
  );
  const validateUrlFn = options.validateUrlFn;
  const checkExistingRefFn = options.checkExistingRefFn || options.onCheckExistingRef;

  let rawList = null;
  if (Array.isArray(body?.mediaItems) && body.mediaItems.length > 0) {
    rawList = body.mediaItems;
  } else if (Array.isArray(body?.media_items) && body.media_items.length > 0) {
    rawList = body.media_items;
  } else if (Array.isArray(body?.attachments) && body.attachments.length > 0) {
    rawList = body.attachments;
  } else {
    const legacyUrl = body?.mediaUrl ?? body?.media_url;
    const legacyBase64 = body?.mediaBase64 ?? body?.media_base64;
    const legacyRef = body?.mediaRef;
    const legacyMime = body?.mimetype;
    const legacyFilename = body?.filename;
    if (legacyUrl || legacyRef || legacyBase64) {
      rawList = [
        {
          mediaUrl: legacyUrl || undefined,
          mediaRef: legacyRef || undefined,
          mediaBase64: legacyBase64 || undefined,
          mimetype: legacyMime || undefined,
          filename: legacyFilename || undefined,
        },
      ];
    }
  }

  if (!rawList || rawList.length === 0) {
    return { ok: true, items: [], newlyCreatedRefs: [], primary: null };
  }
  if (rawList.length > maxItems) {
    return {
      ok: false,
      code: 400,
      error: `Maksimal ${maxItems} file media per pesan (diterima ${rawList.length})`,
    };
  }

  // Validate every item before writing any base64 buffer to disk to avoid orphan files on errors.
  const prepared = [];
  let totalBytes = 0;

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') {
      return { ok: false, code: 400, error: 'Format item media tidak valid' };
    }
    const itemCaption =
      raw.caption !== undefined && raw.caption !== null ? String(raw.caption) : undefined;
    const rawUrl = raw.mediaUrl ?? raw.media_url ?? raw.url;
    const rawRef =
      raw.mediaRef ?? (typeof rawUrl === 'string' && rawUrl.startsWith('local://') ? rawUrl : null);
    const rawBase64 = raw.mediaBase64 ?? raw.media_base64 ?? raw.base64;
    const rawFilename =
      raw.filename ??
      raw.fileName ??
      raw.file_name ??
      raw.mediaFilename ??
      raw.media_filename ??
      (rawList.length === 1
        ? body?.filename ?? body?.fileName ?? body?.file_name ?? body?.mediaFilename ?? body?.media_filename
        : undefined);
    const mime = raw.mimetype ? sanitizeMimeType(raw.mimetype, '') : '';
    const fname = rawFilename ? sanitizeFilename(rawFilename, '') : null;

    if (rawRef) {
      const cleanRef = String(rawRef).trim();
      const resolved = resolveLocalMediaPath(cleanRef);
      if (!resolved) {
        return { ok: false, code: 400, error: 'File media lokal tidak ditemukan atau sudah kedaluwarsa' };
      }
      if (typeof checkExistingRefFn === 'function') {
        const refVerdict = checkExistingRefFn(cleanRef);
        if (refVerdict === false) {
          return {
            ok: false,
            code: 403,
            error: 'Akses ke file media lokal dari sesi lain ditolak',
          };
        }
        if (refVerdict && refVerdict.ok === false) {
          return {
            ok: false,
            code: refVerdict.code || 403,
            error: refVerdict.error || 'Akses ke file media lokal ditolak',
          };
        }
      }
      const effectiveName = fname || path.basename(resolved);
      const effectiveMime = mime || inferMimeFromFilename(effectiveName);
      if (!isAllowedMediaMime(effectiveMime)) {
        return { ok: false, code: 400, error: `Tipe media "${effectiveMime}" tidak diizinkan` };
      }
      prepared.push({
        kind: 'ref',
        url: cleanRef,
        mimetype: effectiveMime,
        filename: effectiveName,
        ...(itemCaption !== undefined ? { caption: itemCaption } : {}),
      });
      continue;
    }

    if (rawUrl) {
      const cleanUrl = String(rawUrl).trim();
      if (typeof validateUrlFn === 'function') {
        const check = await validateUrlFn(cleanUrl);
        if (!check.ok) {
          return { ok: false, code: 400, error: `URL media tidak valid atau ditolak: ${check.reason}` };
        }
      }
      const urlFilename = extractFilenameFromUrl(cleanUrl);
      const effectiveName = fname
        ? ensureFilenameExtension(fname, mime || inferMimeFromFilename(urlFilename || cleanUrl, ''))
        : urlFilename || null;
      const effectiveMime =
        (mime && mime !== 'application/octet-stream' ? mime : '') ||
        inferMimeFromFilename(effectiveName || cleanUrl, '') ||
        mime ||
        null;
      if (effectiveMime && !isAllowedMediaMime(effectiveMime)) {
        return { ok: false, code: 400, error: `Tipe media "${effectiveMime}" tidak diizinkan` };
      }
      prepared.push({
        kind: 'url',
        url: cleanUrl,
        mimetype: effectiveMime,
        filename: effectiveName,
        ...(itemCaption !== undefined ? { caption: itemCaption } : {}),
      });
      continue;
    }

    const rawBuffer = Buffer.isBuffer(raw.mediaBuffer) ? raw.mediaBuffer : null;
    if (rawBuffer) {
      const effectiveBufMime =
        mime || (fname ? inferMimeFromFilename(fname, 'application/octet-stream') : 'application/octet-stream');
      const checked = validateBufferMediaSecurity(rawBuffer, effectiveBufMime);
      if (!checked.ok) {
        return { ok: false, code: 400, error: checked.error || 'File media lampiran tidak valid' };
      }
      if (rawBuffer.length > maxFileBytes) {
        return {
          ok: false,
          code: 413,
          error: `Ukuran satu lampiran melebihi batas (${Math.round(maxFileBytes / (1024 * 1024))} MB per file)`,
        };
      }
      totalBytes += rawBuffer.length;
      if (totalBytes > maxTotalBytes) {
        return {
          ok: false,
          code: 413,
          error: `Total ukuran seluruh lampiran melebihi batas (${Math.round(maxTotalBytes / (1024 * 1024))} MB)`,
        };
      }
      const safeName = ensureFilenameExtension(fname, effectiveBufMime, 'attachment');
      const ext = inferExtension(safeName, effectiveBufMime);
      const sha = crypto.createHash('sha256').update(rawBuffer).digest('hex').slice(0, 32);
      prepared.push({
        kind: 'base64',
        buf: rawBuffer,
        sha,
        storedName: `${sha}${ext}`,
        mimetype: sanitizeMimeType(effectiveBufMime),
        filename: safeName,
        ...(itemCaption !== undefined ? { caption: itemCaption } : {}),
      });
      continue;
    }

    if (rawBase64) {
      let effectiveBase64Mime = mime;
      if (!effectiveBase64Mime) {
        const dataUriMatch = String(rawBase64).trim().match(/^data:([^;,]+);base64,/i);
        if (dataUriMatch?.[1]) {
          effectiveBase64Mime = sanitizeMimeType(dataUriMatch[1], '');
        }
      }
      if (!effectiveBase64Mime && fname) {
        effectiveBase64Mime = inferMimeFromFilename(fname, '');
      }
      if (!effectiveBase64Mime) {
        return {
          ok: false,
          code: 400,
          error: 'Tipe MIME (mimetype) wajib diisi untuk lampiran base64 (atau sertakan data URI / filename)',
        };
      }
      const decoded = decodeValidatedBase64(String(rawBase64), effectiveBase64Mime);
      if (!decoded.ok) {
        return { ok: false, code: 400, error: decoded.error || 'File media lampiran tidak valid' };
      }
      const buf = decoded.buf;
      if (buf.length > maxFileBytes) {
        return {
          ok: false,
          code: 413,
          error: `Ukuran satu lampiran melebihi batas (${Math.round(maxFileBytes / (1024 * 1024))} MB per file)`,
        };
      }
      totalBytes += buf.length;
      if (totalBytes > maxTotalBytes) {
        return {
          ok: false,
          code: 413,
          error: `Total ukuran seluruh lampiran melebihi batas (${Math.round(maxTotalBytes / (1024 * 1024))} MB)`,
        };
      }
      const safeName = ensureFilenameExtension(fname, effectiveBase64Mime, 'attachment');
      const ext = inferExtension(safeName, effectiveBase64Mime);
      const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
      prepared.push({
        kind: 'base64',
        buf,
        sha,
        storedName: `${sha}${ext}`,
        mimetype: sanitizeMimeType(effectiveBase64Mime),
        filename: safeName,
        ...(itemCaption !== undefined ? { caption: itemCaption } : {}),
      });
      continue;
    }

    return {
      ok: false,
      code: 400,
      error: 'Setiap item media wajib menyertakan URL atau file base64 + mimetype',
    };
  }

  const normalized = [];
  const newlyCreatedRefs = [];
  const rollbackCreated = () => {
    if (newlyCreatedRefs.length === 0) return;
    const protectedRefs =
      typeof options.getProtectedRefsFn === 'function' ? options.getProtectedRefsFn() : null;
    deleteLocalMediaFiles(newlyCreatedRefs, protectedRefs);
  };
  try {
    for (const item of prepared) {
      if (item.kind === 'base64') {
        const stored = await writeMediaBufferAsync({
          buf: item.buf,
          safeMime: item.mimetype,
          safeFilename: item.filename,
          storedName: item.storedName,
          folder: 'outbound',
          sha: item.sha,
        });
        if (!stored.existed) {
          newlyCreatedRefs.push(stored.mediaRef);
        }
        normalized.push({
          url: stored.mediaRef,
          mimetype: stored.mimetype,
          filename: stored.filename,
          ...(item.caption !== undefined ? { caption: item.caption } : {}),
        });
      } else {
        normalized.push({
          url: item.url,
          mimetype: item.mimetype,
          filename: item.filename,
          ...(item.caption !== undefined ? { caption: item.caption } : {}),
        });
      }
    }
  } catch (err) {
    rollbackCreated();
    throw err;
  }

  return {
    ok: true,
    items: normalized,
    newlyCreatedRefs,
    primary: normalized[0] || null,
  };
}

let cachedDiskMetricsSnapshot = null;

function invalidateDiskMetricsCache() {
  cachedDiskMetricsSnapshot = null;
}

function getAuthStorageDir() {
  return process.env.WA_AUTH_PATH || process.env.WWEBJS_AUTH_PATH || path.join(process.cwd(), '.wwebjs_auth');
}

function getWwebjsCacheDir() {
  return process.env.WWEBJS_CACHE_PATH || path.join(process.cwd(), '.wwebjs_cache');
}

function getLogStorageDir() {
  return process.env.LOG_DIR || process.env.FILE_LOG_DIR || path.join(process.cwd(), 'logs');
}

function getGeoCacheStorageDir() {
  return process.env.GEO_CACHE_DIR || path.join(process.cwd(), 'data', 'geo_cache');
}

function getBackupStorageDir() {
  return process.env.AUTO_BACKUP_DIR || process.env.BACKUP_DIR || path.join(process.cwd(), 'data', 'backups');
}

function getDirectoryDiskUsage(dirPath) {
  const result = { totalBytes: 0, fileCount: 0 };
  if (!dirPath) return result;
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) return result;
  const stack = [resolved];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          result.totalBytes += stat.size || 0;
          result.fileCount += 1;
        } catch {
          // Ignore deleted/inaccessible file
        }
      }
    }
  }
  return result;
}

async function getDirectoryDiskUsageAsync(dirPath) {
  const result = { totalBytes: 0, fileCount: 0 };
  if (!dirPath) return result;
  const resolved = path.resolve(dirPath);
  try {
    const rootStat = await fs.promises.lstat(resolved);
    if (!rootStat.isDirectory()) return result;
  } catch {
    return result;
  }

  const queue = [resolved];
  const statConcurrency = 12;
  while (queue.length > 0) {
    const cur = queue.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    const files = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        queue.push(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
    for (let i = 0; i < files.length; i += statConcurrency) {
      const slice = files.slice(i, i + statConcurrency);
      await Promise.all(
        slice.map(async (fp) => {
          try {
            const st = await fs.promises.stat(fp);
            result.totalBytes += st.size || 0;
            result.fileCount += 1;
          } catch {
            // Ignore deleted/inaccessible file
          }
        })
      );
    }
  }
  return result;
}

function buildDiskMetricsPayload(mediaStat, authStat, cacheStat, logStat, backupStat, geoStat) {
  return {
    mediaBytes: mediaStat.totalBytes,
    mediaFileCount: mediaStat.fileCount,
    authBytes: authStat.totalBytes,
    cacheBytes: cacheStat.totalBytes,
    logBytes: logStat.totalBytes,
    backupBytes: backupStat.totalBytes,
    geoCacheBytes: geoStat.totalBytes,
    totalNonDbBytes:
      mediaStat.totalBytes +
      authStat.totalBytes +
      cacheStat.totalBytes +
      logStat.totalBytes +
      backupStat.totalBytes +
      geoStat.totalBytes,
  };
}

function getGatewayDiskMetrics() {
  const mediaStat = getDirectoryDiskUsage(getMediaBaseDir());
  const authStat = getDirectoryDiskUsage(getAuthStorageDir());
  const cacheStat = getDirectoryDiskUsage(getWwebjsCacheDir());
  const logStat = getDirectoryDiskUsage(getLogStorageDir());
  const backupStat = getDirectoryDiskUsage(getBackupStorageDir());
  const geoStat = getDirectoryDiskUsage(getGeoCacheStorageDir());
  const payload = buildDiskMetricsPayload(mediaStat, authStat, cacheStat, logStat, backupStat, geoStat);
  cachedDiskMetricsSnapshot = { ts: Date.now(), data: payload };
  return payload;
}

async function getGatewayDiskMetricsAsync({ force = false, maxAgeMs = 60_000 } = {}) {
  if (
    !force &&
    cachedDiskMetricsSnapshot &&
    Date.now() - cachedDiskMetricsSnapshot.ts <= Math.max(1000, Number(maxAgeMs) || 60_000)
  ) {
    return cachedDiskMetricsSnapshot.data;
  }
  const [mediaStat, authStat, cacheStat, logStat, backupStat, geoStat] = await Promise.all([
    getDirectoryDiskUsageAsync(getMediaBaseDir()),
    getDirectoryDiskUsageAsync(getAuthStorageDir()),
    getDirectoryDiskUsageAsync(getWwebjsCacheDir()),
    getDirectoryDiskUsageAsync(getLogStorageDir()),
    getDirectoryDiskUsageAsync(getBackupStorageDir()),
    getDirectoryDiskUsageAsync(getGeoCacheStorageDir()),
  ]);
  const payload = buildDiskMetricsPayload(mediaStat, authStat, cacheStat, logStat, backupStat, geoStat);
  cachedDiskMetricsSnapshot = { ts: Date.now(), data: payload };
  return payload;
}

const CHROMIUM_DISPOSABLE_CACHE_SUBDIRS = [
  ['Default', 'Cache'],
  ['Default', 'Code Cache'],
  ['Default', 'GPUCache'],
  ['Default', 'DawnCache'],
  ['Default', 'DawnGraphiteCache'],
  ['Default', 'DawnWebGPUCache'],
  ['Default', 'Service Worker', 'CacheStorage'],
  ['Default', 'Service Worker', 'ScriptCache'],
  ['ShaderCache'],
  ['GrShaderCache'],
  ['GraphiteDawnCache'],
  ['Crashpad', 'reports'],
];

async function clearDirectoryContentsAsync(targetDir, { maxAgeMs = 0 } = {}) {
  let removedFiles = 0;
  let freedBytes = 0;
  let entries;
  try {
    entries = await fs.promises.readdir(targetDir, { withFileTypes: true });
  } catch {
    return { removedFiles, freedBytes };
  }
  const now = Date.now();
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      const sub = await clearDirectoryContentsAsync(fullPath, { maxAgeMs });
      removedFiles += sub.removedFiles;
      freedBytes += sub.freedBytes;
      if (maxAgeMs === 0) {
        await fs.promises.rmdir(fullPath).catch(() => {});
      }
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const st = await fs.promises.stat(fullPath);
      if (maxAgeMs > 0 && now - st.mtimeMs < maxAgeMs) continue;
      await fs.promises.unlink(fullPath);
      removedFiles += 1;
      freedBytes += st.size || 0;
    } catch {
      // Ignore active file lock on Windows Chromium cache files
    }
  }
  return { removedFiles, freedBytes };
}

async function pruneChromiumAndGeoCachesAsync({
  activeSessionIds = null,
  pruneChromiumCaches = true,
  wwebjsCacheMaxAgeMs = 14 * 24 * 60 * 60 * 1000,
  geoTileMaxAgeMs = 30 * 24 * 60 * 60 * 1000,
  wwebjsMaxAgeDays = undefined,
  geoMaxAgeDays = undefined,
} = {}) {
  let removedFiles = 0;
  let freedBytes = 0;
  const activeSet = activeSessionIds instanceof Set ? activeSessionIds : null;
  const resolvedWwebjsMaxAgeMs =
    wwebjsMaxAgeDays !== undefined && wwebjsMaxAgeDays !== null && Number.isFinite(Number(wwebjsMaxAgeDays))
      ? Math.max(0, Number(wwebjsMaxAgeDays)) * 24 * 60 * 60 * 1000
      : wwebjsCacheMaxAgeMs;
  const resolvedGeoMaxAgeMs =
    geoMaxAgeDays !== undefined && geoMaxAgeDays !== null && Number.isFinite(Number(geoMaxAgeDays))
      ? Math.max(0, Number(geoMaxAgeDays)) * 24 * 60 * 60 * 1000
      : geoTileMaxAgeMs;

  if (pruneChromiumCaches) {
    const authRoot = path.resolve(getAuthStorageDir());
    try {
      const profileEntries = await fs.promises.readdir(authRoot, { withFileTypes: true });
      for (const entry of profileEntries) {
        if (!entry.isDirectory() || !entry.name.startsWith('session-')) continue;
        const sid = entry.name.slice('session-'.length);
        // Only prune inside non-busy sessions or disposable cache subdirectories strictly safe while idle/running.
        const skipActiveLock = activeSet && activeSet.has(sid);
        const profilePath = path.join(authRoot, entry.name);
        for (const parts of CHROMIUM_DISPOSABLE_CACHE_SUBDIRS) {
          const cacheSubDir = path.join(profilePath, ...parts);
          const subRes = await clearDirectoryContentsAsync(cacheSubDir, {
            // While Chromium is open on Windows, keep very fresh (< 2h) cache files to avoid lock noise.
            maxAgeMs: skipActiveLock ? 2 * 3600 * 1000 : 0,
          });
          removedFiles += subRes.removedFiles;
          freedBytes += subRes.freedBytes;
        }
      }
    } catch {
      // Ignore missing .wwebjs_auth
    }
  }

  const wwebjsCacheDir = path.resolve(getWwebjsCacheDir());
  try {
    const cacheRes = await clearDirectoryContentsAsync(wwebjsCacheDir, { maxAgeMs: resolvedWwebjsMaxAgeMs });
    removedFiles += cacheRes.removedFiles;
    freedBytes += cacheRes.freedBytes;
  } catch {
    // Ignore missing .wwebjs_cache
  }

  const geoDir = path.resolve(getGeoCacheStorageDir());
  try {
    const geoRes = await clearDirectoryContentsAsync(geoDir, { maxAgeMs: resolvedGeoMaxAgeMs });
    removedFiles += geoRes.removedFiles;
    freedBytes += geoRes.freedBytes;
  } catch {
    // Ignore missing geo_cache
  }

  invalidateDiskMetricsCache();
  return { removedFiles, freedBytes };
}

function enforceMediaDiskLimit(maxMb = 0, protectedRefs = new Set(), options = {}) {
  const safeMaxMb = Number(maxMb) || 0;
  const baseDir = getMediaBaseDir();
  if (safeMaxMb <= 0 || !fs.existsSync(baseDir)) {
    return { removed: 0, freedBytes: 0, remainingBytes: 0 };
  }
  const limitBytes = Math.floor(safeMaxMb * 1024 * 1024);
  const protectedSet = protectedRefs instanceof Set ? protectedRefs : new Set(protectedRefs || []);
  const orphanGraceMs = Number.isFinite(Number(options.orphanGraceMs))
    ? Math.max(1000, Number(options.orphanGraceMs))
    : 5 * 60 * 1000;
  const now = Date.now();
  const candidates = [];
  let totalBytes = 0;

  for (const sub of ['outbound', 'inbound']) {
    const dir = path.join(baseDir, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        totalBytes += stat.size;
        candidates.push({
          fullPath,
          mediaRef: `local://${sub}/${name}`,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          isProtected: protectedSet.has(`local://${sub}/${name}`),
        });
      } catch {
        // Ignore race condition
      }
    }
  }

  if (totalBytes <= limitBytes) {
    return { removed: 0, freedBytes: 0, remainingBytes: totalBytes };
  }

  // Delete unreferenced oldest files first, never delete DB-referenced files unless allowDeleteProtected is true.
  candidates.sort((a, b) => {
    if (a.isProtected !== b.isProtected) return a.isProtected ? 1 : -1;
    return a.mtimeMs - b.mtimeMs;
  });

  let removed = 0;
  let freedBytes = 0;
  for (const item of candidates) {
    if (totalBytes <= limitBytes) break;
    if (item.isProtected && !options.allowDeleteProtected) {
      continue;
    }
    if (!item.isProtected && now - item.mtimeMs < orphanGraceMs && !options.ignoreGrace) {
      continue;
    }
    try {
      fs.unlinkSync(item.fullPath);
      totalBytes = Math.max(0, totalBytes - item.size);
      removed += 1;
      freedBytes += item.size;
    } catch {
      // Ignore unlink race
    }
  }

  return { removed, freedBytes, remainingBytes: totalBytes };
}

/**
 * Annotates local:// media availability on a message or automation record
 * without mutating database storage helpers.
 */
function annotateMediaAvailability(row) {
  if (!row || typeof row !== 'object') return row;
  let hasAnyMedia = false;
  let hasMissingMedia = false;
  const next = { ...row };

  const inspectLocalRef = (rawUrl) => {
    const clean = rawUrl ? String(rawUrl).trim() : '';
    if (!clean || !clean.startsWith('local://')) return true;
    return Boolean(resolveLocalMediaPath(clean));
  };

  if (Array.isArray(row.media_items)) {
    next.media_items = row.media_items.map((item) => {
      if (!item || typeof item !== 'object') return item;
      hasAnyMedia = true;
      const itemUrl = item.url || item.mediaUrl || item.mediaRef || '';
      if (String(itemUrl).startsWith('local://')) {
        const ok = inspectLocalRef(itemUrl);
        if (!ok) hasMissingMedia = true;
        return { ...item, available: ok };
      }
      return { ...item, available: true };
    });
  }

  const primaryUrl = row.media_url || row.last_media_url || null;
  if (primaryUrl) {
    hasAnyMedia = true;
    if (!inspectLocalRef(primaryUrl)) {
      hasMissingMedia = true;
    }
  }

  next.media_available = hasAnyMedia ? !hasMissingMedia : true;
  return next;
}

/**
 * Maps annotateMediaAvailability over a list of rows safely.
 */
function annotateMediaAvailabilityList(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => annotateMediaAvailability(row));
}

module.exports = {
  getMediaBaseDir,
  sanitizeMimeType,
  sanitizeFilename,
  extractFilenameFromUrl,
  parseContentDispositionFilename,
  ensureFilenameExtension,
  buildContentDisposition,
  isAllowedMediaMime,
  inferMimeFromFilename,
  inferExtension,
  verifyMagicBytes,
  storeBase64Media,
  storeBase64MediaAsync,
  storeBufferMediaAsync,
  resolveLocalMediaPath,
  deleteLocalMediaFiles,
  pruneOldMediaFiles,
  resolveOutboundMediaItems,
  annotateMediaAvailability,
  annotateMediaAvailabilityList,
  getDirectoryDiskUsage,
  getDirectoryDiskUsageAsync,
  getGatewayDiskMetrics,
  getGatewayDiskMetricsAsync,
  invalidateDiskMetricsCache,
  pruneChromiumAndGeoCachesAsync,
  enforceMediaDiskLimit,
};
