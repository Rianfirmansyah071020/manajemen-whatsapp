const fs = require('fs');
const path = require('path');

const ensuredDirs = new Set();
let writeChain = Promise.resolve();

function getWibDateStamp(date = new Date()) {
  const shifted = new Date(date.getTime() + 7 * 3600 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function getLogFilePath(baseDir) {
  const day = getWibDateStamp();
  return path.join(baseDir, `gateway-${day}.log`);
}

async function ensureLogDirAsync(logDir) {
  if (ensuredDirs.has(logDir)) return;
  await fs.promises.mkdir(logDir, { recursive: true });
  ensuredDirs.add(logDir);
}

async function enforceRotatedFileCap(logDir, maxFiles) {
  if (!Number.isFinite(maxFiles) || maxFiles <= 0) return;
  try {
    const entries = await fs.promises.readdir(logDir);
    const rotated = entries.filter((name) => /^gateway-\d{4}-\d{2}-\d{2}-\d+\.log$/.test(name));
    if (rotated.length <= maxFiles) return;
    const stats = await Promise.all(
      rotated.map(async (name) => {
        const fullPath = path.join(logDir, name);
        try {
          const st = await fs.promises.stat(fullPath);
          return { fullPath, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
    );
    const valid = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = valid.length - maxFiles;
    for (let i = 0; i < excess; i += 1) {
      await fs.promises.unlink(valid[i].fullPath).catch(() => {});
    }
  } catch {
    // Non-fatal log rotation cleanup failure.
  }
}

async function writeLogLineAsync(level, message, extra) {
  try {
    const logDir = path.resolve(process.env.LOG_DIR || './logs');
    await ensureLogDirAsync(logDir);
    const targetPath = getLogFilePath(logDir);
    const maxBytes = Number(process.env.LOG_MAX_FILE_BYTES || 10 * 1024 * 1024);
    const maxRotated = Number(process.env.LOG_MAX_ROTATED_FILES ?? 10);

    if (Number.isFinite(maxBytes) && maxBytes > 0) {
      try {
        const st = await fs.promises.stat(targetPath);
        if (st.size >= maxBytes) {
          const rotated = targetPath.replace(/\.log$/, `-${Date.now()}.log`);
          await fs.promises.rename(targetPath, rotated);
          await enforceRotatedFileCap(logDir, maxRotated);
        }
      } catch {
        // File does not exist yet or was rotated concurrently.
      }
    }

    const line = `[${new Date().toISOString()}] [${String(level || 'INFO').toUpperCase()}] ${message}${extra ? ` ${extra}` : ''}\n`;
    await fs.promises.appendFile(targetPath, line);
  } catch {
    // Never throw from file logging path.
  }
}

function appendFileLog(level, message, extra = '') {
  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_FILE_LOG !== 'true') {
    return;
  }
  // Serialize disk writes and rotations per process to avoid stat/rename races.
  writeChain = writeChain.then(() => writeLogLineAsync(level, message, extra)).catch(() => {});
}

function flushFileLogs() {
  return writeChain;
}

function pruneOldLogFiles(days = 90) {
  const logDir = path.resolve(process.env.LOG_DIR || './logs');
  if (!fs.existsSync(logDir)) return 0;
  const safeDays = Math.max(1, Math.floor(Number(days) || 90));
  const cutoffMs = Date.now() - safeDays * 86400 * 1000;
  let removed = 0;
  for (const name of fs.readdirSync(logDir)) {
    if (!name.startsWith('gateway-') || !name.endsWith('.log')) continue;
    const fullPath = path.join(logDir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.mtimeMs < cutoffMs) {
        fs.unlinkSync(fullPath);
        removed += 1;
      }
    } catch {
      // Ignore transient unlink errors.
    }
  }
  return removed;
}

module.exports = {
  appendFileLog,
  flushFileLogs,
  getLogFilePath,
  pruneOldLogFiles,
};
