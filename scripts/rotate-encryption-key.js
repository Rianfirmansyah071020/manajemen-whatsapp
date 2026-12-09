'use strict';

require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const {
  isEncryptedSecret,
  encryptSecretWithKey,
  decryptSecretWithKey,
  encryptBinaryBuffer,
  decryptBinaryBuffer,
  hmacSha256HexWithKey,
} = require('../src/utils/cryptoStore');

/**
 * Safely rotate the AES-256-GCM master encryption key for all encrypted SQLite columns
 * and encrypted WABK1 backup archives.
 * Usage:
 *   OLD_DATA_ENCRYPTION_KEY="old" NEW_DATA_ENCRYPTION_KEY="new" node scripts/rotate-encryption-key.js [--dry-run]
 */
async function rotateEncryptionKey({
  dbPath = process.env.SQLITE_DB_PATH || './data/gateway.db',
  backupsDir = process.env.AUTO_BACKUP_DIR || process.env.BACKUP_DIR || null,
  oldSecret = process.env.OLD_DATA_ENCRYPTION_KEY,
  newSecret = process.env.NEW_DATA_ENCRYPTION_KEY,
  dryRun = process.argv.includes('--dry-run'),
} = {}) {
  if (!oldSecret || !newSecret) {
    throw new Error('OLD_DATA_ENCRYPTION_KEY dan NEW_DATA_ENCRYPTION_KEY wajib diisi.');
  }
  if (oldSecret === newSecret) {
    throw new Error('OLD_DATA_ENCRYPTION_KEY dan NEW_DATA_ENCRYPTION_KEY tidak boleh sama.');
  }
  const absPath = path.resolve(dbPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File database tidak ditemukan: ${absPath}`);
  }

  const db = new Database(absPath);
  try {
    db.pragma('busy_timeout = 5000');

    const hasTable = (name) =>
      Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    const hasColumn = (table, col) =>
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((c) => c.name === col);

    const report = {
      dryRun,
      sessionsScanned: 0,
      sessionsUpdated: 0,
      usersScanned: 0,
      usersUpdated: 0,
      webhookEndpointsUpdated: 0,
      backupsScanned: 0,
      backupsUpdated: 0,
      backupPath: null,
    };

    const reencryptValue = (stored, label) => {
      if (!stored) return { changed: false, value: stored, plain: null };
      if (!isEncryptedSecret(stored)) {
        return {
          changed: true,
          value: encryptSecretWithKey(stored, newSecret),
          plain: stored,
        };
      }
      const plain = decryptSecretWithKey(stored, oldSecret);
      if (plain === null) {
        throw new Error(`Gagal mendekripsi ${label} dengan OLD_DATA_ENCRYPTION_KEY.`);
      }
      return {
        changed: true,
        value: encryptSecretWithKey(plain, newSecret),
        plain,
      };
    };

    const sessionUpdates = [];
    if (hasTable('sessions')) {
      const hasDriverConfig = hasColumn('sessions', 'driver_config_enc');
      const selectCols = [
        'session_id',
        'api_key',
        'webhook_secret',
        ...(hasDriverConfig ? ['driver_config_enc'] : []),
      ];
      const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM sessions`).all();
      report.sessionsScanned = rows.length;
      for (const row of rows) {
        const apiRes = reencryptValue(row.api_key, `sessions(${row.session_id}).api_key`);
        const whRes = reencryptValue(row.webhook_secret, `sessions(${row.session_id}).webhook_secret`);
        const drvRes = hasDriverConfig
          ? reencryptValue(row.driver_config_enc, `sessions(${row.session_id}).driver_config_enc`)
          : { changed: false, value: null };
        if (apiRes.changed || whRes.changed || drvRes.changed) {
          sessionUpdates.push({
            session_id: row.session_id,
            api_key: apiRes.value,
            api_key_hash: apiRes.plain ? hmacSha256HexWithKey(apiRes.plain, newSecret) : null,
            webhook_secret: whRes.value,
            hasDriverConfig,
            driver_config_enc: drvRes.value,
          });
        }
      }
    }

    const userUpdates = [];
    if (hasTable('users') && hasColumn('users', 'totp_secret_enc')) {
      const users = db.prepare('SELECT id, username, totp_secret_enc FROM users WHERE totp_secret_enc IS NOT NULL').all();
      report.usersScanned = users.length;
      for (const u of users) {
        const res = reencryptValue(u.totp_secret_enc, `users(${u.username}).totp_secret_enc`);
        if (res.changed) {
          userUpdates.push({ id: u.id, totp_secret_enc: res.value });
        }
      }
    }

    const endpointUpdates = [];
    if (hasTable('webhook_endpoints')) {
      const eps = db.prepare('SELECT id, session_id, secret_enc FROM webhook_endpoints WHERE secret_enc IS NOT NULL').all();
      for (const ep of eps) {
        const res = reencryptValue(ep.secret_enc, `webhook_endpoints(${ep.id}).secret_enc`);
        if (res.changed) {
          endpointUpdates.push({ id: ep.id, secret_enc: res.value });
        }
      }
    }

    const resolvedBackupDir = path.resolve(backupsDir || path.join(path.dirname(absPath), 'backups'));
    const encryptedBackupsToRotate = [];
    if (fs.existsSync(resolvedBackupDir)) {
      for (const name of fs.readdirSync(resolvedBackupDir)) {
        if (!name.endsWith('.enc')) continue;
        const fullPath = path.join(resolvedBackupDir, name);
        let st;
        try {
          st = fs.statSync(fullPath);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const rawBuf = fs.readFileSync(fullPath);
        if (rawBuf.subarray(0, 5).toString('utf8') !== 'WABK1') continue;
        report.backupsScanned += 1;
        let plainBuf;
        try {
          plainBuf = decryptBinaryBuffer(rawBuf, oldSecret);
        } catch {
          throw new Error(`Gagal mendekripsi file backup terenkripsi ${name} dengan OLD_DATA_ENCRYPTION_KEY.`);
        }
        encryptedBackupsToRotate.push({ fullPath, name, reencryptedBuf: encryptBinaryBuffer(plainBuf, newSecret) });
      }
    }

    if (dryRun) {
      report.sessionsUpdated = sessionUpdates.length;
      report.usersUpdated = userUpdates.length;
      report.webhookEndpointsUpdated = endpointUpdates.length;
      report.backupsUpdated = encryptedBackupsToRotate.length;
      return report;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${absPath}.pre-rotation-${stamp}.bak`;
    await db.backup(backupPath);
    report.backupPath = backupPath;

    const tx = db.transaction(() => {
      const hasHashCol = hasColumn('sessions', 'api_key_hash');
      for (const s of sessionUpdates) {
        if (s.hasDriverConfig && hasHashCol) {
          db.prepare(
            'UPDATE sessions SET api_key = ?, api_key_hash = ?, webhook_secret = ?, driver_config_enc = ? WHERE session_id = ?'
          ).run(s.api_key, s.api_key_hash, s.webhook_secret, s.driver_config_enc, s.session_id);
        } else if (hasHashCol) {
          db.prepare('UPDATE sessions SET api_key = ?, api_key_hash = ?, webhook_secret = ? WHERE session_id = ?').run(
            s.api_key,
            s.api_key_hash,
            s.webhook_secret,
            s.session_id
          );
        } else {
          db.prepare('UPDATE sessions SET api_key = ?, webhook_secret = ? WHERE session_id = ?').run(
            s.api_key,
            s.webhook_secret,
            s.session_id
          );
        }
      }
      for (const u of userUpdates) {
        db.prepare('UPDATE users SET totp_secret_enc = ? WHERE id = ?').run(u.totp_secret_enc, u.id);
      }
      for (const ep of endpointUpdates) {
        db.prepare('UPDATE webhook_endpoints SET secret_enc = ? WHERE id = ?').run(ep.secret_enc, ep.id);
      }
    });
    tx();

    for (const bk of encryptedBackupsToRotate) {
      const tmpOut = `${bk.fullPath}.rot-${stamp}.tmp`;
      const bakOut = `${bk.fullPath}.pre-rotation-${stamp}.bak`;
      fs.writeFileSync(tmpOut, bk.reencryptedBuf);
      fs.copyFileSync(bk.fullPath, bakOut);
      fs.renameSync(tmpOut, bk.fullPath);
    }

    report.sessionsUpdated = sessionUpdates.length;
    report.usersUpdated = userUpdates.length;
    report.webhookEndpointsUpdated = endpointUpdates.length;
    report.backupsUpdated = encryptedBackupsToRotate.length;
    return report;
  } finally {
    db.close();
  }
}

function parseCliArgs(argv = []) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--dry-run') parsed.dryRun = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg.startsWith('--db=')) parsed.dbPath = arg.slice(5);
    else if (arg === '--db' && argv[i + 1]) parsed.dbPath = argv[++i];
    else if (arg.startsWith('--backups-dir=')) parsed.backupsDir = arg.slice(14);
    else if (arg === '--backups-dir' && argv[i + 1]) parsed.backupsDir = argv[++i];
    else if (arg.startsWith('--old-key=')) parsed.oldSecret = arg.slice(10);
    else if (arg === '--old-key' && argv[i + 1]) parsed.oldSecret = argv[++i];
    else if (arg.startsWith('--new-key=')) parsed.newSecret = arg.slice(10);
    else if (arg === '--new-key' && argv[i + 1]) parsed.newSecret = argv[++i];
  }
  return parsed;
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(
      'Usage: node scripts/rotate-encryption-key.js [--db <path>] [--old-key <secret>] [--new-key <secret>] [--dry-run]'
    );
    process.exit(0);
  }
  rotateEncryptionKey(cli)
    .then((res) => {
      console.log('[KeyRotation] Selesai:', JSON.stringify(res));
    })
    .catch((err) => {
      console.error('[KeyRotation] Gagal:', err.message);
      process.exit(1);
    });
}

module.exports = { rotateEncryptionKey, parseCliArgs };
