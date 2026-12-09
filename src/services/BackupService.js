'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');
const db = require('../config/db');
const cryptoStore = require('../utils/cryptoStore');
const { appendFileLog } = require('../utils/logger');

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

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
    this.restoringPromise = null;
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
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    const norm = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
    if (norm(resolved) !== norm(root) && !norm(resolved).startsWith(norm(prefix))) {
      throw new Error('Lokasi file backup tidak valid (traversal ditolak)');
    }
    return resolved;
  }

  async runBackup({ triggerType = 'manual', createdBy = 'system', encrypt = null } = {}) {
    if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) {
      throw new Error('Database belum aktif');
    }
    const backupDir = this.resolveBackupDir();
    await fs.promises.mkdir(backupDir, { recursive: true });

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
      if (shouldEncrypt) {
        const rawBuf = await fs.promises.readFile(rawTmpPath);
        const gzBuf = await gzipAsync(rawBuf, { level: zlib.constants.Z_BEST_SPEED });
        const finalBuf = cryptoStore.encryptBinaryBuffer(gzBuf);
        await fs.promises.writeFile(destPath, finalBuf);
      } else {
        await pipeline(
          fs.createReadStream(rawTmpPath),
          zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED }),
          fs.createWriteStream(destPath)
        );
      }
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
          if (old.file_path && path.resolve(old.file_path).startsWith(path.resolve(backupDir))) {
            await fs.promises.rm(old.file_path, { force: true });
          }
        } catch {
          // Ignore already deleted old file.
        }
      }

      return record;
    } catch (err) {
      await fs.promises.rm(destPath, { force: true }).catch(() => {});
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
      await fs.promises.rm(rawTmpPath, { force: true }).catch(() => {});
    }
  }

  async _materializePlainSqlite(srcPath, tempSqlitePath) {
    let buf = await fs.promises.readFile(srcPath);
    if (buf.subarray(0, 5).toString('utf8') === 'WABK1') {
      buf = cryptoStore.decryptBinaryBuffer(buf);
    }
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      buf = await gunzipAsync(buf);
    }
    await fs.promises.writeFile(tempSqlitePath, buf);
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
    if (this.restoringPromise) {
      const busyErr = new Error('Proses restore backup lain sedang berlangsung. Tunggu hingga selesai.');
      busyErr.statusCode = 409;
      throw busyErr;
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
    try {
      await fs.promises.access(safeTargetPath, fs.constants.F_OK);
    } catch {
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
    const SchedulerService = require('./SchedulerService');
    const QueueService = require('./QueueService');
    const wasSchedulerRunning = Boolean(SchedulerService?.timer);
    const pausedMemorySessions = [];
    try {
      await this._materializePlainSqlite(safeTargetPath, candidateTmp);
      this._verifySqliteIntegrity(candidateTmp);

      const preRestore = await this.runBackup({
        triggerType: 'pre_restore',
        createdBy: actor || 'system',
        encrypt: false,
      });

      if (typeof SchedulerService?.stopAndDrain === 'function') {
        await SchedulerService.stopAndDrain(4000).catch(() => {});
      }
      if (QueueService?.memoryQueues instanceof Map) {
        for (const [sid, mq] of QueueService.memoryQueues.entries()) {
          if (mq && !mq.paused) {
            mq.paused = true;
            pausedMemorySessions.push(sid);
          }
        }
      }

      db.closeDb();
      for (const suffix of ['', '-wal', '-shm']) {
        await fs.promises.rm(`${activeDbPath}${suffix}`, { force: true }).catch(() => {});
      }
      await fs.promises.copyFile(candidateTmp, activeDbPath);
      db.initDb(activeDbPath);
      if (typeof db.invalidateRuntimeCaches === 'function') {
        db.invalidateRuntimeCaches('all');
      }

      return {
        restoredFrom: path.basename(safeTargetPath),
        preRestoreFilename: preRestore?.filename || null,
      };
    } finally {
      if (QueueService?.memoryQueues instanceof Map) {
        for (const sid of pausedMemorySessions) {
          const mq = QueueService.memoryQueues.get(sid);
          if (mq) mq.paused = false;
        }
      }
      if (wasSchedulerRunning && typeof SchedulerService?.start === 'function' && (typeof db.isDbOpen !== 'function' || db.isDbOpen())) {
        SchedulerService.start(15000);
      }
      await fs.promises.rm(candidateTmp, { force: true }).catch(() => {});
    }
  }

  async getBackupDownloadInfo(backupId) {
    const row = db.getBackupHistoryById(backupId);
    if (!row) {
      const err = new Error('Riwayat backup tidak ditemukan');
      err.statusCode = 404;
      throw err;
    }
    const backupDir = this.resolveBackupDir();
    const safePath = this._ensureSafeChildPath(backupDir, row.file_path);
    try {
      await fs.promises.access(safePath, fs.constants.R_OK);
    } catch {
      const err = new Error('File backup tidak ditemukan di penyimpanan');
      err.statusCode = 404;
      throw err;
    }
    return { row, filePath: safePath };
  }

  /**
   * Synchronously checks whether a recorded backup archive still exists on disk.
   */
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
      if (row.file_path && path.resolve(row.file_path).startsWith(path.resolve(backupDir))) {
        await fs.promises.rm(row.file_path, { force: true });
      }
    } catch {
      // Ignore already missing file on disk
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
