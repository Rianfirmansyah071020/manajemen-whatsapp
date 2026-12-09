const Redis = require('ioredis');

let redisAvailable = false;
let redisStatusReason = 'not initialized';
let probeClient = null;
let sharedCommandClient = null;
const trackedConnections = new Set();

function getRedisOptions() {
  const baseOpts = {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    username: process.env.REDIS_USERNAME || undefined,
    password: process.env.REDIS_PASSWORD || undefined,
    db: Number(process.env.REDIS_DB || 0),
    connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS || 2500),
  };

  if (process.env.REDIS_URL && String(process.env.REDIS_URL).trim()) {
    try {
      const parsed = new URL(String(process.env.REDIS_URL).trim());
      if (parsed.hostname) baseOpts.host = parsed.hostname;
      if (parsed.port) baseOpts.port = Number(parsed.port);
      if (parsed.username) baseOpts.username = decodeURIComponent(parsed.username);
      if (parsed.password) baseOpts.password = decodeURIComponent(parsed.password);
      if (parsed.pathname && parsed.pathname.length > 1) {
        const dbNum = Number(parsed.pathname.slice(1));
        if (Number.isInteger(dbNum) && dbNum >= 0) baseOpts.db = dbNum;
      }
      if (parsed.protocol === 'rediss:') {
        baseOpts.tls = {};
      }
    } catch {
      // Fall back to explicit host/port vars if REDIS_URL cannot be parsed.
    }
  }

  if (String(process.env.REDIS_TLS || '').toLowerCase() === 'true') {
    baseOpts.tls = baseOpts.tls || {};
  }
  return baseOpts;
}

async function initRedis() {
  if (String(process.env.REDIS_ENABLED || 'true').toLowerCase() === 'false') {
    redisAvailable = false;
    redisStatusReason = 'disabled by REDIS_ENABLED=false';
    return { available: false, reason: redisStatusReason };
  }

  const opts = getRedisOptions();
  probeClient = new Redis({
    ...opts,
    lazyConnect: true,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });

  // Prevent unhandled error crashes during connection probe when Redis is stopped.
  probeClient.on('error', () => {});

  try {
    await Promise.race([
      (async () => {
        await probeClient.connect();
        await probeClient.ping();
      })(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Redis connection timeout')), opts.connectTimeout);
      }),
    ]);

    redisAvailable = true;
    redisStatusReason = `connected at ${opts.host}:${opts.port}`;
    await probeClient.quit().catch(() => probeClient.disconnect());
    probeClient = null;
    return { available: true, reason: redisStatusReason };
  } catch (err) {
    redisAvailable = false;
    redisStatusReason = err.message || 'connection failed';
    if (probeClient) {
      probeClient.disconnect();
      probeClient = null;
    }
    return { available: false, reason: redisStatusReason };
  }
}

function isRedisAvailable() {
  return redisAvailable;
}

function getRedisStatus() {
  return {
    available: redisAvailable,
    reason: redisStatusReason,
  };
}

function createBullMQConnection(onError, { commandClient = false } = {}) {
  const opts = getRedisOptions();
  // Workers require maxRetriesPerRequest: null; non-worker Queue command clients fail fast on outage.
  const conn = new Redis({
    ...opts,
    maxRetriesPerRequest: commandClient ? 1 : null,
    enableReadyCheck: false,
    enableOfflineQueue: !commandClient,
  });

  conn.on('ready', () => {
    trackedConnections.add(conn);
    redisAvailable = true;
    redisStatusReason = `connected at ${opts.host}:${opts.port}`;
  });

  conn.on('end', () => {
    trackedConnections.delete(conn);
  });

  conn.on('close', () => {
    trackedConnections.delete(conn);
    if (trackedConnections.size === 0) {
      redisAvailable = false;
      redisStatusReason = 'redis connection closed';
    }
  });

  conn.on('error', (err) => {
    if (err?.message) {
      redisStatusReason = `connection error: ${err.message}`;
    }
    if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET'].includes(err?.code)) {
      redisAvailable = false;
    }
    if (typeof onError === 'function') {
      onError(err);
    }
  });

  trackedConnections.add(conn);
  return conn;
}

async function pingRedis() {
  if (!redisAvailable) return false;
  let conn = Array.from(trackedConnections).find((c) => c && c.status === 'ready');
  if (!conn) {
    conn = getSharedCommandClient();
  }
  if (!conn || typeof conn.ping !== 'function') {
    return false;
  }
  let timer = null;
  try {
    await Promise.race([
      conn.ping(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('ping timeout')), 1500);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    return true;
  } catch {
    redisAvailable = false;
    redisStatusReason = 'ping failed';
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getSharedCommandClient() {
  if (!redisAvailable) return null;
  if (sharedCommandClient && ['ready', 'connecting', 'connect'].includes(sharedCommandClient.status)) {
    return sharedCommandClient;
  }
  if (sharedCommandClient) {
    try {
      trackedConnections.delete(sharedCommandClient);
      sharedCommandClient.disconnect();
    } catch {
      // Ignore stale disconnect errors
    }
    sharedCommandClient = null;
  }
  sharedCommandClient = createBullMQConnection(() => {}, { commandClient: true });
  return sharedCommandClient;
}

async function closeRedis() {
  if (probeClient) {
    probeClient.disconnect();
    probeClient = null;
  }
  if (sharedCommandClient) {
    trackedConnections.add(sharedCommandClient);
    sharedCommandClient = null;
  }
  const closings = Array.from(trackedConnections).map(async (conn) => {
    try {
      await conn.quit();
    } catch {
      conn.disconnect();
    }
  });
  await Promise.all(closings);
  trackedConnections.clear();
  redisAvailable = false;
}

module.exports = {
  initRedis,
  isRedisAvailable,
  getRedisStatus,
  createBullMQConnection,
  getSharedCommandClient,
  pingRedis,
  closeRedis,
};
