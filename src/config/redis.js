const Redis = require('ioredis');

let redisAvailable = false;
let redisStatusReason = 'not initialized';
let probeClient = null;
let sharedCommandClient = null;
const trackedConnections = new Set();

function getRedisOptions() {
  return {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    password: process.env.REDIS_PASSWORD || undefined,
    db: Number(process.env.REDIS_DB || 0),
    connectTimeout: Number(process.env.REDIS_CONNECT_TIMEOUT_MS || 2500),
  };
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
  const conn = Array.from(trackedConnections).find((c) => c && c.status === 'ready');
  if (conn && typeof conn.ping === 'function') {
    try {
      await Promise.race([
        conn.ping(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('ping timeout')), 1500)),
      ]);
      return true;
    } catch {
      redisAvailable = false;
      redisStatusReason = 'ping failed';
      return false;
    }
  }
  return redisAvailable;
}

function getSharedCommandClient() {
  if (!redisAvailable) return null;
  if (sharedCommandClient && ['ready', 'connecting', 'connect'].includes(sharedCommandClient.status)) {
    return sharedCommandClient;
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
