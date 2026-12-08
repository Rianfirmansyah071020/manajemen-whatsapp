'use strict';

const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const ensuredDirs = new Set();
const correlationStore = new AsyncLocalStorage();
let writeChain = Promise.resolve();
let pendingLogQueue = [];
let flushScheduled = false;

function resolveLoggerDir() {
  return path.resolve(process.env.LOG_DIR || process.env.FILE_LOG_DIR || './logs');
}

function runWithCorrelationContext(context = {}, fn) {
  const parent = correlationStore.getStore() || {};
  return correlationStore.run({ ...parent, ...context }, fn);
}

function getCorrelationContext() {
  return correlationStore.getStore() || null;
}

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

function formatLogLine(level, message, extra, ctx) {
  const format = String(process.env.LOG_FORMAT || 'text').trim().toLowerCase();
  const timestamp = new Date().toISOString();
  const upperLevel = String(level || 'INFO').toUpperCase();
  const correlationId = ctx?.correlationId || null;

  if (format === 'json') {
    const entry = {
      timestamp,
      level: upperLevel,
      ...(correlationId ? { correlationId } : {}),
      ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
      ...(ctx?.method ? { method: ctx.method, path: ctx.path } : {}),
      message: String(message || ''),
      ...(extra ? { extra } : {}),
    };
    return `${JSON.stringify(entry)}\n`;
  }

  const cidPrefix = correlationId ? ` [req:${correlationId}]` : '';
  return `[${timestamp}] [${upperLevel}]${cidPrefix} ${message}${extra ? ` ${extra}` : ''}\n`;
}

async function drainPendingLogQueueAsync() {
  flushScheduled = false;
  if (pendingLogQueue.length === 0) return;
  const batch = pendingLogQueue;
  pendingLogQueue = [];
  try {
    const logDir = resolveLoggerDir();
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

    const chunk = batch.map((it) => formatLogLine(it.level, it.message, it.extra, it.ctx)).join('');
    if (chunk) {
      await fs.promises.appendFile(targetPath, chunk);
    }
  } catch {
    // Never throw from file logging path.
  }
}

function appendFileLog(level, message, extra = '') {
  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_FILE_LOG !== 'true') {
    return;
  }
  const ctx = getCorrelationContext();
  pendingLogQueue.push({ level, message, extra, ctx });
  if (!flushScheduled) {
    flushScheduled = true;
    writeChain = writeChain
      .then(() => Promise.resolve().then(() => drainPendingLogQueueAsync()))
      .catch(() => {});
  }
}

async function flushFileLogs() {
  if (pendingLogQueue.length > 0 && !flushScheduled) {
    flushScheduled = true;
    writeChain = writeChain.then(() => drainPendingLogQueueAsync()).catch(() => {});
  }
  await writeChain;
}

function pruneOldLogFiles(days = 90) {
  const logDir = resolveLoggerDir();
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
  resolveLoggerDir,
  appendFileLog,
  flushFileLogs,
  getLogFilePath,
  pruneOldLogFiles,
  runWithCorrelationContext,
  getCorrelationContext,
};
