'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');
const db = require('../config/db');
const cryptoStore = require('../utils/cryptoStore');
const { appendFileLog } = require('../utils/logger');

const REQUIRED_CORE_TABLES = ['users', 'sessions', 'gateway_settings', 'message_logs'];

function formatStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

class BackupService {
  constructor() {
    this.lastAutoBackupAttemptAt = 0;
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

  _ensureSafeChildPath(backupDir, candidatePath) {
    const root = path.resolve(backupDir);
    const resolved = path.resolve(candidatePath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error('Lokasi file backup tidak valid (traversal ditolak)');
    }
    return resolved;
  }

  async runBackup({ triggerType = 'manual', createdBy = 'system', encrypt = null } = {}) {
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      throw new Error('Database belum aktif');
    }
    const backupDir = this.resolveBackupDir();
    fs.mkdirSync(backupDir, { recursive: true });

    const shouldEncrypt =
      encrypt !== null && encrypt !== undefined
        ? Boolean(encrypt)
        : db.getGatewaySetting('auto_backup_encrypt', 'false') === 'true';

    const stamp = formatStamp();
    const rawTmpPath = path.join(backupDir, `.tmp-${stamp}-${process.pid}.db`);
    const ext = shouldEncrypt ? '.db.gz.enc' : '.db.gz';
    const filename = `wa-gateway-${triggerType}-${stamp}${ext}`;
    const destPath = this._ensureSafeChildPath(backupDir, path.join(backupDir, filename));

    try {
      await db.backupDatabase(rawTmpPath);
      const rawBuf = await fs.promises.readFile(rawTmpPath);
      const gzBuf = zlib.gzipSync(rawBuf, { level: zlib.constants.Z_BEST_SPEED });
      const finalBuf = shouldEncrypt ? cryptoStore.encryptBinaryBuffer(gzBuf) : gzBuf;
      await fs.promises.writeFile(destPath, finalBuf);
      const stat = await fs.promises.stat(destPath);

      const record = db.createBackupHistory({
        filename,
        file_path: destPath,
        size_bytes: stat.size,
        encrypted: shouldEncrypt,
        trigger_type: triggerType,
        status: 'completed',
        created_by: createdBy || 'system',
      });

      const keepCount = Math.max(1, Number(db.getGatewaySetting('auto_backup_keep_count', '14')) || 14);
      const pruned = db.pruneBackupHistoryRecords(keepCount);
      for (const old of pruned) {
        try {
          if (old.file_path && old.file_path.startsWith(path.resolve(backupDir))) {
            fs.rmSync(old.file_path, { force: true });
          }
        } catch {
          // Ignore already deleted old file.
        }
      }

      return record;
    } catch (err) {
      try {
        fs.rmSync(destPath, { force: true });
      } catch {}
      db.createBackupHistory({
        filename,
        file_path: destPath,
        size_bytes: 0,
        encrypted: shouldEncrypt,
        trigger_type: triggerType,
        status: 'failed',
        error_message: err.message,
        created_by: createdBy || 'system',
      });
      throw err;
    } finally {
      try {
        fs.rmSync(rawTmpPath, { force: true });
      } catch {}
    }
  }

  _materializePlainSqlite(srcPath, tempSqlitePath) {
    let buf = fs.readFileSync(srcPath);
    if (buf.subarray(0, 5).toString('utf8') === 'WABK1') {
      buf = cryptoStore.decryptBinaryBuffer(buf);
    }
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      buf = zlib.gunzipSync(buf);
    }
    fs.writeFileSync(tempSqlitePath, buf);
  }

  _verifySqliteIntegrity(sqliteFilePath) {
    const checkDb = new Database(sqliteFilePath, { readonly: true, fileMustExist: true });
    try {
      const integrityRows = checkDb.pragma('integrity_check');
      const status = integrityRows?.[0]?.integrity_check;
      if (status !== 'ok') {
        throw new Error(`PRAGMA integrity_check gagal: ${status || 'unknown'}`);
      }
      const existingTables = new Set(
        checkDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => String(r.name))
      );
      for (const tbl of REQUIRED_CORE_TABLES) {
        if (!existingTables.has(tbl)) {
          throw new Error(`Backup tidak valid: tabel inti "${tbl}" tidak ditemukan`);
        }
      }
    } finally {
      checkDb.close();
    }
  }

  async restoreFromBackup({ backupId = null, filename = null, actor = 'system' } = {}) {
    const backupDir = this.resolveBackupDir();
    let targetPath = '';

    if (backupId !== null && backupId !== undefined) {
      const row = db.getBackupHistoryById(backupId);
      if (!row) {
        const err = new Error('Riwayat backup tidak ditemukan');
        err.statusCode = 404;
        throw err;
      }
      targetPath = row.file_path;
    } else if (filename) {
      const cleanName = path.basename(String(filename).trim());
      targetPath = path.join(backupDir, cleanName);
    } else {
      const err = new Error('backup_id atau filename wajib diisi');
      err.statusCode = 400;
      throw err;
    }

    const safeTargetPath = this._ensureSafeChildPath(backupDir, targetPath);
    if (!fs.existsSync(safeTargetPath)) {
      const err = new Error('File backup tidak ditemukan di penyimpanan');
      err.statusCode = 404;
      throw err;
    }

    const dbMeta = db.getDbStatsMeta();
    const activeDbPath = dbMeta?.path;
    if (!activeDbPath || activeDbPath === ':memory:') {
      const err = new Error('Restore tidak didukung pada mode database :memory:');
      err.statusCode = 400;
      throw err;
    }

    const candidateTmp = path.join(backupDir, `.restore-candidate-${Date.now()}-${process.pid}.db`);
    try {
      this._materializePlainSqlite(safeTargetPath, candidateTmp);
      this._verifySqliteIntegrity(candidateTmp);

      const preRestore = await this.runBackup({
        triggerType: 'pre_restore',
        createdBy: actor || 'system',
        encrypt: false,
      });

      db.closeDb();
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.rmSync(`${activeDbPath}${suffix}`, { force: true });
        } catch {}
      }
      fs.copyFileSync(candidateTmp, activeDbPath);
      db.initDb(activeDbPath);

      return {
        restoredFrom: path.basename(safeTargetPath),
        preRestoreFilename: preRestore?.filename || null,
      };
    } finally {
      try {
        fs.rmSync(candidateTmp, { force: true });
      } catch {}
    }
  }

  async maybeRunAutoBackup() {
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return null;
    if (db.getGatewaySetting('auto_backup_enabled', 'false') !== 'true') return null;

    const intervalHours = Math.max(1, Number(db.getGatewaySetting('auto_backup_interval_hours', '24')) || 24);
    const intervalMs = intervalHours * 3600_000;
    const now = Date.now();
    if (this.lastAutoBackupAttemptAt && now - this.lastAutoBackupAttemptAt < Math.min(intervalMs, 300_000)) {
      return null;
    }
    this.lastAutoBackupAttemptAt = now;

    const latest = db
      .listBackupHistory(20)
      .find((b) => b.status === 'completed' && b.trigger_type === 'auto');
    if (latest?.created_at) {
      const lastMs = Date.parse(`${String(latest.created_at).replace(' ', 'T')}Z`);
      if (Number.isFinite(lastMs) && now - lastMs < intervalMs) {
        return null;
      }
    }

    const res = await this.runBackup({ triggerType: 'auto', createdBy: 'scheduler' });
    appendFileLog('info', `[AutoBackup] Backup otomatis selesai: ${res.filename} (${res.size_bytes} bytes)`);
    return res;
  }
}

module.exports = new BackupService();
module.exports.BackupService = BackupService;
