'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');
const db = require('../config/db');
const { MIGRATIONS, getLatestMigrationVersion } = require('../db/migrator');
const cryptoStore = require('../utils/cryptoStore');
const { appendFileLog } = require('../utils/logger');
const { sanitizeFilename } = require('../utils/mediaStore');

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const WABK_MAGIC = Buffer.from('WABK1', 'utf8');

const VALID_BACKUP_FORMATS = new Set(['db', 'db.gz', 'db.gz.enc']);

const REQUIRED_TABLE_COLUMNS = {
  users: ['id', 'username', 'password_hash', 'role'],
  sessions: ['session_id', 'account_name', 'api_key', 'status'],
  session_contacts: ['id', 'session_id', 'phone_number'],
  message_logs: ['id', 'session_id', 'target_number', 'status'],
  message_templates: ['id', 'title', 'body'],
  gateway_settings: ['key', 'value'],
};

const COMPARISON_TABLES = [
  { table: 'users', label: 'Pengguna' },
  { table: 'sessions', label: 'Akun / Sesi WA' },
  { table: 'session_contacts', label: 'Kontak' },
  { table: 'message_logs', label: 'Riwayat Pesan' },
  { table: 'message_templates', label: 'Template Pesan' },
  { table: 'auto_replies', label: 'Aturan Auto-Reply' },
  { table: 'scheduled_campaigns', label: 'Campaign Terjadwal' },
  { table: 'api_keys', label: 'API Keys' },
  { table: 'audit_logs', label: 'Log Audit' },
];

let cachedAppVersion = null;
function resolveAppVersion() {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const pkg = require('../../package.json');
    cachedAppVersion = String(pkg?.version || '1.0.0');
  } catch {
    cachedAppVersion = '1.0.0';
  }
  return cachedAppVersion;
}

function formatStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

function createHttpError(statusCode, message, extras = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (extras && typeof extras === 'object') {
    Object.assign(err, extras);
  }
  return err;
}

function safeTimingEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function buildActorOwnerKey(auth = {}) {
  if (auth && auth.userId !== undefined && auth.userId !== null && String(auth.userId).trim() !== '') {
    return `user:${auth.userId}`;
  }
  if (auth && auth.apiKeyId) {
    return `apikey:${auth.apiKeyId}`;
  }
  if (auth && auth.type === 'apikey') {
    return `apikey:${auth.role || 'key'}:${auth.actor || 'master'}`;
  }
  return `actor:${auth?.actor || 'admin'}`;
}

function isGzipMagic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function isSqliteMagic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= SQLITE_MAGIC.length && buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
}

function isWabkMagic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= WABK_MAGIC.length && buf.subarray(0, WABK_MAGIC.length).equals(WABK_MAGIC);
}

function parseMigrationVersionNum(ver) {
  const str = String(ver || '').trim();
  if (!/^\d+$/.test(str)) return NaN;
  return Number.parseInt(str, 10);
}

class BackupService {
  constructor() {
    this.lastAutoBackupAttemptAt = 0;
    this.restoringPromise = null;
    this.prepareSessions = new Map();
    this._postSwapHook = null;
  }

  resolveBackupDir() {
    const configured = String(process.env.AUTO_BACKUP_DIR || '').trim();
    if (configured) {
      return path.resolve(configured);
    }
    const dbMeta = typeof db.getDbStatsMeta === 'function' ? db.getDbStatsMeta() : { path: '' };
    if (dbMeta?.path && dbMeta.path !== ':memory:') {
      return path.join(path.dirname(path.resolve(dbMeta.path)), 'backups');
    }
    return path.resolve('./data/backups');
  }

  resolveStagingRootDir() {
    const backupDir = this.resolveBackupDir();
    return this._ensureSafeChildPath(backupDir, path.join(backupDir, '.staging'));
  }

  resolveMaxImportBytes() {
    const parsed = Number(process.env.MAX_BACKUP_IMPORT_BYTES);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return 256 * 1024 * 1024;
  }

  resolveMaxUncompressedBytes() {
    const parsed = Number(process.env.MAX_UNCOMPRESSED_BACKUP_BYTES);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return 512 * 1024 * 1024;
  }

  resolvePrepareTtlMs(overrideTtlMs = null) {
    if (Number.isFinite(Number(overrideTtlMs)) && Number(overrideTtlMs) >= 100) {
      return Number(overrideTtlMs);
    }
    const envVal = Number(process.env.BACKUP_IMPORT_PREPARE_TTL_MS);
    if (Number.isFinite(envVal) && envVal >= 100) {
      return Math.min(envVal, 30 * 60 * 1000);
    }
    return 10 * 60 * 1000;
  }

  normalizeBackupFormat({ format = null, encrypt = null } = {}) {
    if (format !== null && format !== undefined && String(format).trim() !== '') {
      const normalized = String(format).trim().toLowerCase().replace(/^\./, '');
      if (!VALID_BACKUP_FORMATS.has(normalized)) {
        throw createHttpError(400, 'Format backup tidak valid. Pilih db, db.gz, atau db.gz.enc.');
      }
      return normalized;
    }
    const shouldEncrypt =
      encrypt !== null && encrypt !== undefined
        ? Boolean(encrypt)
        : db.getGatewaySetting('auto_backup_encrypt', 'false') === 'true';
    return shouldEncrypt ? 'db.gz.enc' : 'db.gz';
  }

  _ensureSafeChildPath(backupDir, candidatePath) {
    const root = path.resolve(backupDir);
    const resolved = path.resolve(candidatePath);
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    const norm = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
    if (norm(resolved) !== norm(root) && !norm(resolved).startsWith(norm(prefix))) {
      throw new Error('Lokasi file backup tidak valid (traversal ditolak)');
    }
    return resolved;
  }

  async _computeFileSha256(filePath) {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    for await (const chunk of stream) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  }

  _readTableCounts(sqliteDb) {
    const existing = new Set(
      sqliteDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name))
    );
    const counts = {};
    for (const item of COMPARISON_TABLES) {
      if (!existing.has(item.table)) {
        counts[item.table] = 0;
        continue;
      }
      const row = sqliteDb.prepare(`SELECT COUNT(*) AS cnt FROM "${item.table}"`).get();
      counts[item.table] = Number(row?.cnt || 0);
    }
    return counts;
  }

  _readLatestSchemaVersion(sqliteDb) {
    const hasMigTable = sqliteDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1")
      .get();
    if (!hasMigTable) return '000';
    const rows = sqliteDb.prepare('SELECT version FROM schema_migrations ORDER BY version ASC').all();
    if (!rows.length) return '000';
    return String(rows[rows.length - 1].version || '000');
  }

  async _writeArchiveFromSqlite(rawTmpPath, destPath, targetFormat) {
    if (targetFormat === 'db') {
      await fs.promises.copyFile(rawTmpPath, destPath);
      return;
    }
    if (targetFormat === 'db.gz') {
      await pipeline(
        fs.createReadStream(rawTmpPath),
        zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED }),
        fs.createWriteStream(destPath)
      );
      return;
    }
    const rawBuf = await fs.promises.readFile(rawTmpPath);
    const gzBuf = await gzipAsync(rawBuf, { level: zlib.constants.Z_BEST_SPEED });
    const finalBuf = cryptoStore.encryptBinaryBuffer(gzBuf);
    await fs.promises.writeFile(destPath, finalBuf);
  }

  async _allocateBackupFilePath(backupDir, triggerType, ext) {
    const stamp = formatStamp();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const suffix = attempt === 0 ? '' : `-${String(attempt).padStart(2, '0')}`;
      const filename = `wa-gateway-${triggerType}-${stamp}${suffix}${ext}`;
      const destPath = this._ensureSafeChildPath(backupDir, path.join(backupDir, filename));
      try {
        await fs.promises.access(destPath, fs.constants.F_OK);
      } catch {
        return { filename, destPath };
      }
    }
    const rand = crypto.randomBytes(3).toString('hex');
    const filename = `wa-gateway-${triggerType}-${stamp}-${rand}${ext}`;
    const destPath = this._ensureSafeChildPath(backupDir, path.join(backupDir, filename));
    return { filename, destPath };
  }

  async runBackup({ triggerType = 'manual', createdBy = 'system', encrypt = null, format = null } = {}) {
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      throw new Error('Database belum aktif');
    }
    const backupDir = this.resolveBackupDir();
    await fs.promises.mkdir(backupDir, { recursive: true });

    const targetFormat = this.normalizeBackupFormat({ format, encrypt });
    const shouldEncrypt = targetFormat === 'db.gz.enc';
    const ext = `.${targetFormat}`;
    const rawTmpPath = path.join(backupDir, `.tmp-${formatStamp()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}.db`);
    const { filename, destPath } = await this._allocateBackupFilePath(backupDir, triggerType, ext);

    try {
      await db.backupDatabase(rawTmpPath);
      const rawStat = await fs.promises.stat(rawTmpPath);
      const sqliteSha256 = await this._computeFileSha256(rawTmpPath);
      await this._writeArchiveFromSqlite(rawTmpPath, destPath, targetFormat);

      const stat = await fs.promises.stat(destPath);
      const archiveSha256 = await this._computeFileSha256(destPath);
      const activeDb = db.getDb();
      const schemaVersion = this._readLatestSchemaVersion(activeDb);
      const appVersion = resolveAppVersion();
      const createdAtUtc = new Date().toISOString();
      const rowCounts = this._readTableCounts(activeDb);

      const manifest = {
        appVersion,
        schemaVersion,
        createdAtUtc,
        createdBy: createdBy || 'system',
        triggerType,
        format: targetFormat,
        compressed: targetFormat !== 'db',
        encrypted: shouldEncrypt,
        sizeBytes: stat.size,
        sqliteSizeBytes: rawStat.size,
        sqliteSha256,
        archiveSha256,
        rowCounts,
      };

      const record = db.createBackupHistory({
        filename,
        file_path: destPath,
        size_bytes: stat.size,
        encrypted: shouldEncrypt,
        format: targetFormat,
        sha256: archiveSha256,
        schema_version: schemaVersion,
        app_version: appVersion,
        manifest_json: manifest,
        trigger_type: triggerType,
        status: 'completed',
        created_by: createdBy || 'system',
      });

      const keepCount = Math.max(1, Number(db.getGatewaySetting('auto_backup_keep_count', '14')) || 14);
      const pruned = db.pruneBackupHistoryRecords(keepCount);
      for (const old of pruned) {
        try {
          if (old.file_path) {
            const safeOldPath = this._ensureSafeChildPath(backupDir, old.file_path);
            await fs.promises.rm(safeOldPath, { force: true });
          }
        } catch {
          // Ignore invalid or already removed old file.
        }
      }

      return record;
    } catch (err) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
      try {
        if (typeof db.isDbOpen !== 'function' || db.isDbOpen()) {
          db.createBackupHistory({
            filename,
            file_path: destPath,
            size_bytes: 0,
            encrypted: shouldEncrypt,
            format: targetFormat,
            trigger_type: triggerType,
            status: 'failed',
            error_message: err.message,
            created_by: createdBy || 'system',
          });
        }
      } catch {
        // Ignore if history logging fails on closed DB
      }
      throw err;
    } finally {
      await fs.promises.rm(rawTmpPath, { force: true }).catch(() => {});
    }
  }

  async exportSnapshotToFile({ format = 'db', destPath } = {}) {
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      throw new Error('Database belum aktif');
    }
    const targetFormat = this.normalizeBackupFormat({ format, encrypt: format === 'db.gz.enc' });
    const rawTmpPath = `${destPath}.raw.db`;
    try {
      await db.backupDatabase(rawTmpPath);
      await this._writeArchiveFromSqlite(rawTmpPath, destPath, targetFormat);
      const sha256 = await this._computeFileSha256(destPath);
      const stat = await fs.promises.stat(destPath);
      return { format: targetFormat, sizeBytes: stat.size, sha256 };
    } finally {
      await fs.promises.rm(rawTmpPath, { force: true }).catch(() => {});
    }
  }

  async _readMagicHeader(filePath, byteLength = 16) {
    const fh = await fs.promises.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(byteLength);
      const { bytesRead } = await fh.read(buf, 0, byteLength, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }

  _detectMagicFormat(headerBuf) {
    if (isWabkMagic(headerBuf)) return 'db.gz.enc';
    if (isGzipMagic(headerBuf)) return 'db.gz';
    if (isSqliteMagic(headerBuf)) return 'db';
    return null;
  }

  async _materializePlainSqlite(srcPath, tempSqlitePath, { decryptionKey = null, requireValidMagic = true } = {}) {
    const header = await this._readMagicHeader(srcPath, 16);
    const detectedFormat = this._detectMagicFormat(header);
    if (requireValidMagic && !detectedFormat) {
      throw createHttpError(
        400,
        'Format file backup tidak valid: magic bytes harus SQLite, GZIP (.db.gz), atau WABK1 (.db.gz.enc)'
      );
    }

    const maxOut = this.resolveMaxUncompressedBytes();

    if (detectedFormat === 'db') {
      const stat = await fs.promises.stat(srcPath);
      if (stat.size > maxOut) {
        throw createHttpError(400, 'Ukuran database melebihi batas maksimum aman');
      }
      await fs.promises.copyFile(srcPath, tempSqlitePath);
      return { detectedFormat: 'db' };
    }

    if (detectedFormat === 'db.gz') {
      try {
        await pipeline(
          fs.createReadStream(srcPath),
          zlib.createGunzip({ maxOutputLength: maxOut }),
          fs.createWriteStream(tempSqlitePath)
        );
      } catch (err) {
        await fs.promises.rm(tempSqlitePath, { force: true }).catch(() => {});
        throw createHttpError(400, 'Gagal mengekstrak arsip GZIP: file korup atau melebihi batas ukuran aman');
      }
      const outHeader = await this._readMagicHeader(tempSqlitePath, 16);
      if (!isSqliteMagic(outHeader)) {
        await fs.promises.rm(tempSqlitePath, { force: true }).catch(() => {});
        throw createHttpError(400, 'Isi arsip GZIP bukan database SQLite yang valid');
      }
      return { detectedFormat: 'db.gz' };
    }

    if (detectedFormat === 'db.gz.enc') {
      const encryptedBuf = await fs.promises.readFile(srcPath);
      let decryptedBuf;
      try {
        const keyOverride = decryptionKey && String(decryptionKey).trim() ? String(decryptionKey).trim() : null;
        decryptedBuf = cryptoStore.decryptBinaryBuffer(encryptedBuf, keyOverride);
      } catch {
        throw createHttpError(
          400,
          'Gagal mendekripsi file backup terenkripsi: kunci dekripsi tidak cocok atau arsip rusak'
        );
      }

      if (isGzipMagic(decryptedBuf)) {
        try {
          const sqliteBuf = await gunzipAsync(decryptedBuf, { maxOutputLength: maxOut });
          if (!isSqliteMagic(sqliteBuf)) {
            throw createHttpError(400, 'Hasil dekripsi tidak berisi database SQLite yang valid');
          }
          await fs.promises.writeFile(tempSqlitePath, sqliteBuf);
        } catch (err) {
          if (err?.statusCode) throw err;
          throw createHttpError(400, 'Gagal mendekompresi isi arsip terenkripsi (korup atau terlalu besar)');
        }
      } else if (isSqliteMagic(decryptedBuf)) {
        await fs.promises.writeFile(tempSqlitePath, decryptedBuf);
      } else {
        throw createHttpError(400, 'Header isi arsip terenkripsi tidak valid (bukan SQLite atau GZIP)');
      }
      return { detectedFormat: 'db.gz.enc' };
    }

    // Legacy fallback if caller explicitly disables magic rejection
    let buf = await fs.promises.readFile(srcPath);
    if (isWabkMagic(buf)) {
      buf = cryptoStore.decryptBinaryBuffer(buf, decryptionKey || null);
    }
    if (isGzipMagic(buf)) {
      buf = await gunzipAsync(buf, { maxOutputLength: maxOut });
    }
    await fs.promises.writeFile(tempSqlitePath, buf);
    return { detectedFormat: detectedFormat || 'unknown' };
  }

  _verifySqliteIntegrity(sqliteFilePath, { requireMigrations = false } = {}) {
    let checkDb;
    try {
      checkDb = new Database(sqliteFilePath, { readonly: true, fileMustExist: true });
    } catch (err) {
      throw createHttpError(400, `File bukan database SQLite yang dapat dibuka: ${err.message}`);
    }

    try {
      let integrityRows;
      try {
        integrityRows = checkDb.pragma('integrity_check');
      } catch (err) {
        throw createHttpError(400, `File database korup atau tidak valid (${err.message})`);
      }
      const status = integrityRows?.[0]?.integrity_check;
      if (status !== 'ok') {
        throw createHttpError(400, `PRAGMA integrity_check gagal: ${status || 'unknown'}`);
      }

      const existingTables = new Set(
        checkDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => String(r.name))
      );

      for (const [tbl, requiredCols] of Object.entries(REQUIRED_TABLE_COLUMNS)) {
        if (!existingTables.has(tbl)) {
          throw createHttpError(400, `Backup tidak valid: tabel inti "${tbl}" tidak ditemukan`);
        }
        const cols = new Set(
          checkDb
            .prepare(`PRAGMA table_info("${tbl}")`)
            .all()
            .map((c) => String(c.name))
        );
        for (const col of requiredCols) {
          if (!cols.has(col)) {
            throw createHttpError(400, `Struktur tabel "${tbl}" rusak: kolom kritis "${col}" hilang`);
          }
        }
      }

      const appLatestVersion = getLatestMigrationVersion();
      const appLatestNum = parseMigrationVersionNum(appLatestVersion);
      let candidateLatestVersion = '000';
      let appliedMigrations = [];

      if (existingTables.has('schema_migrations')) {
        const migCols = new Set(
          checkDb
            .prepare('PRAGMA table_info("schema_migrations")')
            .all()
            .map((c) => String(c.name))
        );
        if (!migCols.has('version') || !migCols.has('name')) {
          throw createHttpError(400, 'Struktur tabel schema_migrations pada backup rusak');
        }
        appliedMigrations = checkDb
          .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
          .all();
        if (requireMigrations && appliedMigrations.length === 0) {
          throw createHttpError(400, 'Backup tidak memiliki riwayat schema_migrations yang valid');
        }
        for (const m of appliedMigrations) {
          const verNum = parseMigrationVersionNum(m.version);
          if (!Number.isFinite(verNum)) {
            throw createHttpError(400, `Versi migrasi tidak dikenali di backup: ${m.version}`);
          }
          if (Number.isFinite(appLatestNum) && verNum > appLatestNum) {
            throw createHttpError(
              400,
              `Versi skema backup (${m.version}) lebih baru dari versi aplikasi (${appLatestVersion}); perbarui aplikasi terlebih dahulu`
            );
          }
          candidateLatestVersion = String(m.version);
        }
      } else if (requireMigrations) {
        throw createHttpError(400, 'Backup tidak valid: tabel riwayat migrasi schema_migrations tidak ditemukan');
      }

      const appliedSet = new Set(appliedMigrations.map((m) => String(m.version)));
      const pendingMigrations = MIGRATIONS.filter((m) => !appliedSet.has(String(m.version))).map((m) => ({
        version: String(m.version),
        name: m.name,
      }));
      const importCounts = this._readTableCounts(checkDb);

      return {
        integrity: 'ok',
        appLatestVersion,
        candidateLatestVersion,
        appliedCount: appliedMigrations.length,
        pendingMigrations,
        importCounts,
      };
    } finally {
      checkDb.close();
    }
  }

  async cleanupExpiredPrepareSessions() {
    const now = Date.now();
    for (const [token, session] of this.prepareSessions.entries()) {
      if (now >= session.expiresAt) {
        this.prepareSessions.delete(token);
        await fs.promises.rm(session.stagedDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    // Best-effort sweep of orphaned staging subdirectories on disk older than 30 minutes
    try {
      const stagingRoot = this.resolveStagingRootDir();
      const entries = await fs.promises.readdir(stagingRoot, { withFileTypes: true }).catch(() => []);
      const activeDirs = new Set(Array.from(this.prepareSessions.values()).map((s) => path.resolve(s.stagedDir)));
      const orphanCutoffMs = now - 30 * 60 * 1000;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullDir = this._ensureSafeChildPath(stagingRoot, path.join(stagingRoot, entry.name));
        if (activeDirs.has(path.resolve(fullDir))) continue;
        try {
          const st = await fs.promises.stat(fullDir);
          if (st.mtimeMs < orphanCutoffMs) {
            await fs.promises.rm(fullDir, { recursive: true, force: true });
          }
        } catch {
          // Ignore disappeared directory
        }
      }
    } catch {
      // Ignore staging sweep issues
    }
  }

  async prepareImport({
    stagedDir,
    uploadedFilePath,
    originalFilename = 'backup.db',
    uploadSha256 = null,
    uploadSizeBytes = 0,
    decryptionKey = null,
    auth = {},
    ttlMs = null,
  } = {}) {
    await this.cleanupExpiredPrepareSessions();

    if (!stagedDir || !uploadedFilePath) {
      throw createHttpError(400, 'File staging import tidak ditemukan');
    }

    const stagingRoot = this.resolveStagingRootDir();
    const safeStagedDir = this._ensureSafeChildPath(stagingRoot, stagedDir);
    const safeUploadPath = this._ensureSafeChildPath(safeStagedDir, uploadedFilePath);
    const candidatePath = this._ensureSafeChildPath(safeStagedDir, path.join(safeStagedDir, 'candidate.db'));

    try {
      const { detectedFormat } = await this._materializePlainSqlite(safeUploadPath, candidatePath, {
        decryptionKey,
        requireValidMagic: true,
      });

      const validation = this._verifySqliteIntegrity(candidatePath, { requireMigrations: true });
      const candidateStat = await fs.promises.stat(candidatePath);
      const candidateSha256 = await this._computeFileSha256(candidatePath);
      const archiveSha256 = uploadSha256 || (await this._computeFileSha256(safeUploadPath));
      const archiveSizeBytes = Number(uploadSizeBytes || 0) || (await fs.promises.stat(safeUploadPath)).size;

      // Remove original compressed/encrypted upload file to keep staging footprint minimal
      if (path.resolve(safeUploadPath) !== path.resolve(candidatePath)) {
        await fs.promises.rm(safeUploadPath, { force: true }).catch(() => {});
      }

      const currentCounts = typeof db.isDbOpen === 'function' && !db.isDbOpen() ? {} : this._readTableCounts(db.getDb());
      const comparison = COMPARISON_TABLES.map(({ table, label }) => {
        const currentCount = Number(currentCounts[table] || 0);
        const importCount = Number(validation.importCounts[table] || 0);
        return {
          table,
          label,
          currentCount,
          importCount,
          delta: importCount - currentCount,
        };
      });

      const effectiveTtlMs = this.resolvePrepareTtlMs(ttlMs);
      const now = Date.now();
      const prepareToken = crypto.randomBytes(24).toString('hex');
      const ownerKey = buildActorOwnerKey(auth);
      const cleanOriginalName = sanitizeFilename(originalFilename || `backup.${detectedFormat}`, 'backup.db');

      const session = {
        prepareToken,
        ownerKey,
        userId: auth?.userId ?? null,
        actor: auth?.actor || 'admin',
        stagedDir: safeStagedDir,
        candidatePath,
        originalFilename: cleanOriginalName,
        detectedFormat,
        archiveSha256,
        candidateSha256,
        archiveSizeBytes,
        candidateSizeBytes: candidateStat.size,
        schema: {
          appVersion: validation.appLatestVersion,
          candidateVersion: validation.candidateLatestVersion,
          compatible: true,
          pendingMigrations: validation.pendingMigrations,
        },
        comparison,
        createdAt: now,
        expiresAt: now + effectiveTtlMs,
      };
      this.prepareSessions.set(prepareToken, session);

      return {
        prepareToken,
        originalFilename: cleanOriginalName,
        detectedFormat,
        integrity: validation.integrity,
        archiveSha256,
        candidateSha256,
        archiveSizeBytes,
        candidateSizeBytes: candidateStat.size,
        schema: session.schema,
        comparison,
        confirmKeyword: 'IMPORT',
        expiresAt: new Date(session.expiresAt).toISOString(),
        expiresInSeconds: Math.max(1, Math.round(effectiveTtlMs / 1000)),
      };
    } catch (err) {
      await fs.promises.rm(safeStagedDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async cancelPreparedImport(prepareToken, auth = {}) {
    const cleanToken = String(prepareToken || '').trim();
    const session = this.prepareSessions.get(cleanToken);
    if (!session) {
      throw createHttpError(404, 'Sesi staging import tidak ditemukan atau sudah berakhir');
    }
    const requesterOwner = buildActorOwnerKey(auth);
    if (!safeTimingEqual(session.ownerKey, requesterOwner)) {
      throw createHttpError(403, 'Token staging import hanya dapat dibatalkan oleh admin yang membuatnya');
    }
    this.prepareSessions.delete(cleanToken);
    await fs.promises.rm(session.stagedDir, { recursive: true, force: true }).catch(() => {});
    return { cancelled: true, prepareToken: cleanToken };
  }

  async _freezeRuntimeWriters() {
    const SchedulerService = require('./SchedulerService');
    const QueueService = require('./QueueService');
    const wasSchedulerRunning = Boolean(SchedulerService?.timer);
    const pausedMemorySessions = [];
    const pausedBullSessions = [];

    if (typeof SchedulerService?.stopAndDrain === 'function') {
      await SchedulerService.stopAndDrain(4000).catch(() => {});
    }

    if (QueueService?.memoryQueues instanceof Map) {
      for (const [sid, mq] of QueueService.memoryQueues.entries()) {
        if (mq && !mq.paused) {
          mq.paused = true;
          pausedMemorySessions.push(sid);
        }
        if (mq?.activeJob && !mq.activeJob.sendingStarted && mq.sleepController) {
          mq.sleepController.cancel();
        }
      }
    }

    if (QueueService?.bullQueues instanceof Map && typeof QueueService?.getMode === 'function' && QueueService.getMode() === 'bullmq') {
      for (const [sid, queue] of QueueService.bullQueues.entries()) {
        if (queue && !QueueService.bullPaused?.has(sid)) {
          await queue.pause().catch(() => {});
          QueueService.bullPaused?.add(sid);
          pausedBullSessions.push(sid);
        }
      }
      if (QueueService.activeBullControllers instanceof Map) {
        for (const ctrl of QueueService.activeBullControllers.values()) {
          if (ctrl && !ctrl.sendingStarted) {
            ctrl.pauseRequested = true;
            ctrl.sleepController?.cancel?.();
          }
        }
      }
    }

    return {
      wasSchedulerRunning,
      pausedMemorySessions,
      pausedBullSessions,
    };
  }

  async _resumeRuntimeWriters(freezeState = {}) {
    const SchedulerService = require('./SchedulerService');
    const QueueService = require('./QueueService');

    if (QueueService?.memoryQueues instanceof Map) {
      for (const sid of freezeState.pausedMemorySessions || []) {
        const mq = QueueService.memoryQueues.get(sid);
        if (mq) mq.paused = false;
      }
    }

    if (QueueService?.bullQueues instanceof Map) {
      for (const sid of freezeState.pausedBullSessions || []) {
        if (QueueService.manualPaused?.has(sid)) continue;
        const queue = QueueService.bullQueues.get(sid);
        if (queue) {
          await queue.resume().catch(() => {});
          QueueService.bullPaused?.delete(sid);
        }
      }
    }

    if (
      freezeState.wasSchedulerRunning &&
      typeof SchedulerService?.start === 'function' &&
      (typeof db.isDbOpen !== 'function' || db.isDbOpen())
    ) {
      SchedulerService.start(15000);
    }
  }

  async _performAtomicSwapWithRollback({ candidatePath, activeDbPath, safetyBackup, actor = 'admin', triggerReason = 'import' }) {
    const freezeState = await this._freezeRuntimeWriters();
    let rollbackPerformed = false;

    try {
      db.closeDb();
      for (const suffix of ['', '-wal', '-shm']) {
        await fs.promises.rm(`${activeDbPath}${suffix}`, { force: true }).catch(() => {});
      }
      await fs.promises.copyFile(candidatePath, activeDbPath);

      try {
        db.initDb(activeDbPath);
        if (typeof this._postSwapHook === 'function') {
          await this._postSwapHook(activeDbPath);
        }
        const integrityRows = db.getDb().pragma('integrity_check');
        if (integrityRows?.[0]?.integrity_check !== 'ok') {
          throw new Error('Verifikasi integritas database pasca-impor gagal');
        }
        if (typeof db.invalidateRuntimeCaches === 'function') {
          db.invalidateRuntimeCaches('all');
        }
      } catch (swapErr) {
        if (safetyBackup?.file_path) {
          try {
            try {
              db.closeDb();
            } catch {
              // Ignore close errors after failed init
            }
            for (const suffix of ['', '-wal', '-shm']) {
              await fs.promises.rm(`${activeDbPath}${suffix}`, { force: true }).catch(() => {});
            }
            await this._materializePlainSqlite(safetyBackup.file_path, activeDbPath, { requireValidMagic: false });
            db.initDb(activeDbPath);
            if (typeof db.invalidateRuntimeCaches === 'function') {
              db.invalidateRuntimeCaches('all');
            }
            rollbackPerformed = true;
          } catch (rbErr) {
            throw createHttpError(
              500,
              `Gagal mengaktifkan database baru (${swapErr.message}) dan rollback otomatis juga gagal (${rbErr.message})`,
              { rollbackPerformed: false, safetyBackupFilename: safetyBackup?.filename || null }
            );
          }
        }
        throw createHttpError(
          400,
          rollbackPerformed
            ? `Impor gagal saat aktivasi/migrasi DB (${swapErr.message}). Database otomatis di-rollback ke kondisi aman (${safetyBackup?.filename}).`
            : `Impor gagal saat aktivasi/migrasi DB: ${swapErr.message}`,
          { rollbackPerformed, safetyBackupFilename: safetyBackup?.filename || null }
        );
      }

      // Ensure the auto safety snapshot record is visible inside the newly restored DB history as well
      if (safetyBackup?.filename && triggerReason === 'import') {
        try {
          const existingSame = db
            .listBackupHistory(50)
            .find((b) => b.filename === safetyBackup.filename && b.trigger_type === 'pre_import');
          if (!existingSame && fs.existsSync(safetyBackup.file_path)) {
            db.createBackupHistory({
              filename: safetyBackup.filename,
              file_path: safetyBackup.file_path,
              size_bytes: safetyBackup.size_bytes,
              encrypted: safetyBackup.encrypted,
              format: safetyBackup.format,
              sha256: safetyBackup.sha256,
              schema_version: safetyBackup.schema_version,
              app_version: safetyBackup.app_version,
              manifest_json: safetyBackup.manifest || null,
              trigger_type: 'pre_import',
              status: 'completed',
              created_by: actor || 'admin',
            });
          }
        } catch {
          // Non-fatal if recording safety snapshot inside restored DB fails
        }
      }
    } finally {
      await this._resumeRuntimeWriters(freezeState);
    }
  }

  async commitPreparedImport({
    prepareToken = '',
    confirmText = '',
    confirmFilename = '',
    actor = 'admin',
    auth = {},
  } = {}) {
    if (this.restoringPromise) {
      throw createHttpError(409, 'Proses import atau restore backup lain sedang berlangsung. Tunggu hingga selesai.');
    }

    const cleanToken = String(prepareToken || '').trim();
    if (!cleanToken) {
      throw createHttpError(400, 'prepare_token wajib diisi');
    }

    const session = this.prepareSessions.get(cleanToken);
    if (!session) {
      throw createHttpError(404, 'Sesi staging import tidak ditemukan atau sudah berakhir');
    }

    if (Date.now() > session.expiresAt) {
      this.prepareSessions.delete(cleanToken);
      await fs.promises.rm(session.stagedDir, { recursive: true, force: true }).catch(() => {});
      throw createHttpError(410, 'Token staging import sudah kedaluwarsa. Silakan ulangi tahap Prepare.');
    }

    const requesterOwner = buildActorOwnerKey(auth);
    if (!safeTimingEqual(session.ownerKey, requesterOwner)) {
      throw createHttpError(403, 'Token staging import hanya dapat dieksekusi oleh admin yang membuatnya');
    }

    if (String(confirmText || '').trim().toUpperCase() !== 'IMPORT') {
      throw createHttpError(400, 'Konfirmasi eksplisit tidak valid. Ketik IMPORT untuk melanjutkan commit.');
    }

    if (confirmFilename && String(confirmFilename).trim() !== session.originalFilename) {
      throw createHttpError(400, 'Nama file konfirmasi tidak cocok dengan berkas pada tahap Prepare.');
    }

    const dbMeta = db.getDbStatsMeta();
    const activeDbPath = dbMeta?.path;
    if (!activeDbPath || activeDbPath === ':memory:') {
      throw createHttpError(400, 'Import database tidak didukung pada mode database :memory:');
    }

    const run = this._executeCommitPreparedImport({ session, cleanToken, activeDbPath, actor });
    this.restoringPromise = run;
    try {
      return await run;
    } finally {
      if (this.restoringPromise === run) {
        this.restoringPromise = null;
      }
    }
  }

  async _executeCommitPreparedImport({ session, cleanToken, activeDbPath, actor }) {
    try {
      try {
        await fs.promises.access(session.candidatePath, fs.constants.R_OK);
      } catch {
        throw createHttpError(410, 'File staging kandidat sudah hilang dari disk. Ulangi tahap Prepare.');
      }

      const currentCandidateHash = await this._computeFileSha256(session.candidatePath);
      if (!safeTimingEqual(currentCandidateHash, session.candidateSha256)) {
        throw createHttpError(400, 'Integritas file staging berubah sejak tahap Prepare (SHA-256 tidak cocok).');
      }

      const safetyBackup = await this.runBackup({
        triggerType: 'pre_import',
        createdBy: actor || 'admin',
        format: 'db.gz',
      });

      await this._performAtomicSwapWithRollback({
        candidatePath: session.candidatePath,
        activeDbPath,
        safetyBackup,
        actor,
        triggerReason: 'import',
      });

      const activeDb = db.getDb();
      const postSchemaVersion = this._readLatestSchemaVersion(activeDb);
      const safetyRowInNewDb = db
        .listBackupHistory(30)
        .find((b) => b.filename === safetyBackup.filename);

      return {
        importedFrom: session.originalFilename,
        detectedFormat: session.detectedFormat,
        archiveSha256: session.archiveSha256,
        candidateSha256: session.candidateSha256,
        schemaVersionAfter: postSchemaVersion,
        pendingMigrationsApplied: session.schema?.pendingMigrations || [],
        comparison: session.comparison,
        safetyBackup: {
          id: safetyRowInNewDb?.id || safetyBackup.id || null,
          filename: safetyBackup.filename,
          sha256: safetyBackup.sha256,
          size_bytes: safetyBackup.size_bytes,
          format: safetyBackup.format,
        },
      };
    } finally {
      this.prepareSessions.delete(cleanToken);
      await fs.promises.rm(session.stagedDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async restoreFromBackup({ backupId = null, filename = null, actor = 'system' } = {}) {
    if (this.restoringPromise) {
      throw createHttpError(409, 'Proses restore backup lain sedang berlangsung. Tunggu hingga selesai.');
    }
    const run = this._executeRestoreFromBackup({ backupId, filename, actor });
    this.restoringPromise = run;
    try {
      return await run;
    } finally {
      if (this.restoringPromise === run) {
        this.restoringPromise = null;
      }
    }
  }

  async _executeRestoreFromBackup({ backupId = null, filename = null, actor = 'system' } = {}) {
    const backupDir = this.resolveBackupDir();
    let targetPath = '';

    if (backupId !== null && backupId !== undefined) {
      const row = db.getBackupHistoryById(backupId);
      if (!row) {
        throw createHttpError(404, 'Riwayat backup tidak ditemukan');
      }
      targetPath = row.file_path;
    } else if (filename) {
      const cleanName = path.basename(String(filename).trim());
      targetPath = path.join(backupDir, cleanName);
    } else {
      throw createHttpError(400, 'backup_id atau filename wajib diisi');
    }

    const safeTargetPath = this._ensureSafeChildPath(backupDir, targetPath);
    try {
      await fs.promises.access(safeTargetPath, fs.constants.F_OK);
    } catch {
      throw createHttpError(404, 'File backup tidak ditemukan di penyimpanan');
    }

    const dbMeta = db.getDbStatsMeta();
    const activeDbPath = dbMeta?.path;
    if (!activeDbPath || activeDbPath === ':memory:') {
      throw createHttpError(400, 'Restore tidak didukung pada mode database :memory:');
    }

    const candidateTmp = path.join(backupDir, `.restore-candidate-${Date.now()}-${process.pid}.db`);
    try {
      await this._materializePlainSqlite(safeTargetPath, candidateTmp, { requireValidMagic: true });
      this._verifySqliteIntegrity(candidateTmp, { requireMigrations: false });

      const preRestore = await this.runBackup({
        triggerType: 'pre_restore',
        createdBy: actor || 'system',
        format: 'db.gz',
      });

      await this._performAtomicSwapWithRollback({
        candidatePath: candidateTmp,
        activeDbPath,
        safetyBackup: preRestore,
        actor,
        triggerReason: 'restore',
      });

      return {
        restoredFrom: path.basename(safeTargetPath),
        preRestoreFilename: preRestore?.filename || null,
      };
    } finally {
      await fs.promises.rm(candidateTmp, { force: true }).catch(() => {});
    }
  }

  async getBackupDownloadInfo(backupId) {
    const row = db.getBackupHistoryById(backupId);
    if (!row) {
      throw createHttpError(404, 'Riwayat backup tidak ditemukan');
    }
    const backupDir = this.resolveBackupDir();
    const safePath = this._ensureSafeChildPath(backupDir, row.file_path);
    try {
      await fs.promises.access(safePath, fs.constants.R_OK);
    } catch {
      throw createHttpError(404, 'File backup tidak ditemukan di penyimpanan');
    }
    return { row, filePath: safePath };
  }

  isBackupFileAvailable(row) {
    if (!row || row.status !== 'completed' || !row.file_path) return false;
    try {
      const backupDir = this.resolveBackupDir();
      const safePath = this._ensureSafeChildPath(backupDir, row.file_path);
      return fs.existsSync(safePath);
    } catch {
      return false;
    }
  }

  async deleteBackupRecordAndFile(backupId) {
    const row = db.getBackupHistoryById(backupId);
    if (!row) return false;
    const backupDir = this.resolveBackupDir();
    try {
      if (row.file_path) {
        const safePath = this._ensureSafeChildPath(backupDir, row.file_path);
        await fs.promises.rm(safePath, { force: true });
      }
    } catch {
      // Ignore already missing or invalid path
    }
    return db.deleteBackupHistoryById(row.id);
  }

  async maybeRunAutoBackup() {
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return null;
    if (db.getGatewaySetting('auto_backup_enabled', 'false') !== 'true') return null;

    const intervalHours = Math.max(1, Number(db.getGatewaySetting('auto_backup_interval_hours', '24')) || 24);
    const intervalMs = intervalHours * 3600_000;
    const cronExpr = String(db.getGatewaySetting('auto_backup_cron', '') || '').trim();
    const now = Date.now();
    if (this.lastAutoBackupAttemptAt && now - this.lastAutoBackupAttemptAt < Math.min(intervalMs, 300_000)) {
      return null;
    }
    this.lastAutoBackupAttemptAt = now;

    const latest = db
      .listBackupHistory(200)
      .find((b) => b.status === 'completed' && b.trigger_type === 'auto');
    const lastMs = latest?.created_at
      ? Date.parse(`${String(latest.created_at).replace(' ', 'T')}Z`)
      : NaN;

    if (cronExpr) {
      try {
        const MessageComposer = require('./MessageComposerService');
        const cronCheck = MessageComposer.validateCronExpression(cronExpr);
        if (cronCheck.ok) {
          const baseDate = Number.isFinite(lastMs) ? new Date(lastMs + 60_000) : new Date(now - 24 * 3600_000);
          const nextDueSql = MessageComposer.computeNextCronRun(cronExpr, { fromDate: baseDate });
          const nextDueMs = nextDueSql ? Date.parse(`${String(nextDueSql).replace(' ', 'T')}Z`) : Infinity;
          if (!Number.isFinite(nextDueMs) || now < nextDueMs) {
            return null;
          }
        } else if (Number.isFinite(lastMs) && now - lastMs < intervalMs) {
          return null;
        }
      } catch {
        if (Number.isFinite(lastMs) && now - lastMs < intervalMs) return null;
      }
    } else if (Number.isFinite(lastMs) && now - lastMs < intervalMs) {
      return null;
    }

    try {
      const res = await this.runBackup({ triggerType: 'auto', createdBy: 'scheduler' });
      appendFileLog('info', `[AutoBackup] Backup otomatis selesai: ${res.filename} (${res.size_bytes} bytes)`);
      return res;
    } catch (err) {
      appendFileLog('error', `[AutoBackup] Backup otomatis gagal: ${err.message}`);
      try {
        const WebhookService = require('./WebhookService');
        WebhookService.dispatchAdminAlert('admin.auto_backup_failed', {
          severity: 'error',
          session_id: 'system',
          error: err.message,
        }).catch(() => {});
      } catch {
        // Ignore alert error during shutdown/test
      }
      throw err;
    }
  }
}

module.exports = new BackupService();
module.exports.BackupService = BackupService;
