require('dotenv').config({ quiet: true });
const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const db = require('./config/db');
const {
  initRedis,
  isRedisAvailable,
  getRedisStatus,
  createBullMQConnection,
  getSharedCommandClient,
  pingRedis,
  closeRedis,
} = require('./config/redis');
const { createGzipMiddleware } = require('./middlewares/compressionMiddleware');
const { createMultipartMessageMiddleware } = require('./middlewares/multipartMessageMiddleware');
const { createApiSendLoggerMiddleware } = require('./middlewares/apiSendLoggerMiddleware');
const {
  resolveAuthFromRequest,
  isAdminOrMaster,
  hasApiScope,
  enforceSameOriginOnCookieAuth,
  createApiRateLimiter,
} = require('./middlewares/authMiddleware');
const AuthService = require('./services/AuthService');
const SessionManager = require('./services/SessionManager');
const QueueService = require('./services/QueueService');
const SchedulerService = require('./services/SchedulerService');
const WebhookService = require('./services/WebhookService');
const RealtimeBus = require('./services/RealtimeBus');
const { appendFileLog, runWithCorrelationContext } = require('./utils/logger');
const { getSafeErrorMessage } = require('./utils/errorSanitizer');
const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const sessionRoutes = require('./routes/sessionRoutes');
const messageRoutes = require('./routes/messageRoutes');
const automationRoutes = require('./routes/automationRoutes');
const systemRoutes = require('./routes/systemRoutes');
const webhookIngressRoutes = require('./routes/webhookIngressRoutes');
const { apiGeoRouter, tileGeoRouter } = require('./routes/geoRoutes');
const systemController = require('./controllers/systemController');
const { redactDriverConfig } = require('./services/drivers/WaTransportAdapter');

function resolveGatewayRole(explicitRole) {
  const raw = String(explicitRole || process.env.GATEWAY_ROLE || 'all').trim().toLowerCase();
  if (raw === 'api' || raw === 'worker' || raw === 'all') return raw;
  return 'all';
}

function createSocketAuthMiddleware() {
  return (socket, next) => {
    const resolved = resolveAuthFromRequest({
      apiKeyHeader: socket.handshake.auth?.apiKey || socket.handshake.headers['x-api-key'],
      authHeader: socket.handshake.auth?.token ? `Bearer ${socket.handshake.auth.token}` : socket.handshake.headers.authorization,
      cookieHeader: socket.handshake.headers.cookie,
      clientIp: socket.handshake.address || socket.conn?.remoteAddress || null,
    });

    if (!resolved.ok) {
      return next(new Error(`Unauthorized: ${resolved.error}`));
    }

    socket.data.auth = resolved.auth;
    return next();
  };
}

function wrapRoomScopedEmitter(io) {
  const originalEmit = io.emit.bind(io);
  return {
    originalEmit,
    scopedEmit(eventName, payload) {
      if (payload && payload.session_id && payload.session_id !== 'system') {
        io.to('master').to(`session:${payload.session_id}`).emit(eventName, payload);
        return true;
      }
      io.to('master').emit(eventName, payload);
      return true;
    },
  };
}

const REDIS_SOCKET_CHANNEL = 'wa_gw:socket_events';
const REDIS_CACHE_CHANNEL = 'wa_gw:cache_invalidate';
const REDIS_AUTH_CHANNEL = 'wa_gw:auth_events';
const REDIS_WORKER_CMD_CHANNEL = 'wa_gw:worker_cmd';

function publishRedisChannelMessage(channel, payload) {
  if (!isRedisAvailable()) return;
  const c = getSharedCommandClient();
  if (!c) return;
  try {
    c.publish(channel, JSON.stringify(payload)).catch(() => {});
  } catch {}
}

function createWorkerSocketPublisher(instanceId) {
  const dispatchPublish = (eventName, rawPayload, opts = {}) => {
    const safePayload = RealtimeBus.sanitizePayload(rawPayload);
    const targets = RealtimeBus.resolveEmitTargets(eventName, safePayload, opts);
    publishRedisChannelMessage(REDIS_SOCKET_CHANNEL, {
      originId: instanceId,
      eventName,
      payload: safePayload,
      ...(targets.rooms.length > 0 ? { rooms: targets.rooms } : {}),
      ...(targets.broadcastAll ? { broadcastAll: true } : {}),
      ...(opts.scope ? { scope: opts.scope } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.userId ? { userId: opts.userId } : {}),
    });
  };

  const collectRooms = (acc, roomArg) => {
    if (Array.isArray(roomArg)) {
      roomArg.forEach((item) => collectRooms(acc, item));
    } else if (typeof roomArg === 'string' && roomArg.trim()) {
      acc.push(roomArg.trim());
    }
  };

  return {
    emit(eventName, payload, emitOpts = {}) {
      dispatchPublish(eventName, payload, emitOpts);
    },
    to(targetRoom) {
      const rooms = [];
      collectRooms(rooms, targetRoom);
      const chain = {
        to(nextRoom) {
          collectRooms(rooms, nextRoom);
          return chain;
        },
        emit(eventName, payload) {
          dispatchPublish(eventName, payload, { rooms: Array.from(new Set(rooms)) });
        },
      };
      return chain;
    },
  };
}

function attachRedisPubSubBridge({ ioBridge = null, role = 'all' } = {}) {
  if (!isRedisAvailable()) return null;
  const instanceId = crypto.randomUUID();
  const cmdClient = getSharedCommandClient();

  if (typeof db.setCacheInvalidationPublisher === 'function' && cmdClient) {
    db.setCacheInvalidationPublisher((scope = 'all') => {
      publishRedisChannelMessage(REDIS_CACHE_CHANNEL, { originId: instanceId, scope });
    });
  }

  const sub = createBullMQConnection(() => {}, { commandClient: false });
  const channels =
    role === 'worker'
      ? [REDIS_CACHE_CHANNEL, REDIS_WORKER_CMD_CHANNEL]
      : [REDIS_SOCKET_CHANNEL, REDIS_CACHE_CHANNEL, REDIS_AUTH_CHANNEL];
  sub.subscribe(...channels).catch((err) => {
    appendFileLog('warn', `[RedisPubSub] Gagal subscribe channel: ${err?.message || err}`);
  });
  sub.on('message', (channel, rawMsg) => {
    try {
      const msg = JSON.parse(rawMsg || '{}');
      if (!msg || msg.originId === instanceId) return;
      if (channel === REDIS_CACHE_CHANNEL && typeof db.invalidateRuntimeCaches === 'function') {
        db.invalidateRuntimeCaches(msg.scope || 'all');
      } else if (channel === REDIS_SOCKET_CHANNEL && msg.eventName) {
        if (role === 'api' && typeof SessionManager.syncExternalRuntimeEvent === 'function') {
          SessionManager.syncExternalRuntimeEvent(msg.eventName, msg.payload);
        }
        if (role === 'api' && RealtimeBus.shouldTriggerMetricsForEvent(msg.eventName)) {
          db.invalidateGatewaySummaryStatsCache?.();
        }
        if (ioBridge) {
          ioBridge.emit(msg.eventName, msg.payload, {
            fromPubSub: true,
            ...(Array.isArray(msg.rooms) ? { rooms: msg.rooms } : {}),
            ...(msg.broadcastAll ? { broadcastAll: true } : {}),
            ...(msg.scope ? { scope: msg.scope } : {}),
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            ...(msg.userId ? { userId: msg.userId } : {}),
          });
        }
      } else if (channel === REDIS_AUTH_CHANNEL && ioBridge && msg.action) {
        if (msg.action === 'disconnectUserSockets') ioBridge.disconnectUserSockets(msg.userId, { localOnly: true });
        else if (msg.action === 'disconnectUserSocketsByJti') ioBridge.disconnectUserSocketsByJti(msg.userId, msg.jti, { localOnly: true });
        else if (msg.action === 'disconnectOtherUserSockets') ioBridge.disconnectOtherUserSockets(msg.userId, msg.exceptJti, { localOnly: true });
        else if (msg.action === 'disconnectSessionKeySockets') ioBridge.disconnectSessionKeySockets(msg.sessionId, { localOnly: true });
        else if (msg.action === 'disconnectApiKeySockets') ioBridge.disconnectApiKeySockets(msg.apiKeyId, { localOnly: true });
        else if (msg.action === 'syncUserRooms') ioBridge.syncUserRooms(msg.userId, msg.allowedSessionIds, { localOnly: true });
      } else if (channel === REDIS_WORKER_CMD_CHANNEL && role === 'worker' && msg.command) {
        if (msg.command === 'session:start_request' && msg.sessionId) {
          SessionManager.startSession(msg.sessionId).catch(() => {});
        } else if (msg.command === 'session:stop_request' && msg.sessionId) {
          SessionManager.stopSession(msg.sessionId).catch(() => {});
        } else if (msg.command === 'session:logout_request' && msg.sessionId) {
          SessionManager.logoutSession(msg.sessionId).catch(() => {});
        } else if (msg.command === 'session:delete_request' && msg.sessionId) {
          SessionManager.deleteSession(msg.sessionId).catch(() => {});
        }
      }
    } catch {}
  });

  if (role === 'worker') {
    const workerPublisher = createWorkerSocketPublisher(instanceId);
    SessionManager.setSocketIO(workerPublisher);
    RealtimeBus.setPublisher(
      (eventName, payload, opts = {}) => workerPublisher.emit(eventName, payload, opts),
      { roleFn: () => resolveGatewayRole(role) }
    );
  }

  return {
    instanceId,
    publishSocketEvent(eventName, payload, extra = {}) {
      publishRedisChannelMessage(REDIS_SOCKET_CHANNEL, {
        originId: instanceId,
        eventName,
        payload,
        ...(Array.isArray(extra.rooms) && extra.rooms.length > 0 ? { rooms: extra.rooms } : {}),
        ...(extra.broadcastAll ? { broadcastAll: true } : {}),
        ...(extra.scope ? { scope: extra.scope } : {}),
        ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
        ...(extra.userId ? { userId: extra.userId } : {}),
      });
    },
    publishAuthEvent(action, data = {}) {
      publishRedisChannelMessage(REDIS_AUTH_CHANNEL, { originId: instanceId, action, ...data });
    },
    publishWorkerCommand(command, data = {}) {
      publishRedisChannelMessage(REDIS_WORKER_CMD_CHANNEL, { originId: instanceId, command, ...data });
    },
    async close() {
      try {
        await sub.unsubscribe().catch(() => {});
        await sub.quit().catch(() => sub.disconnect());
      } catch {}
    },
  };
}

function createApp(options = {}) {
  db.initDb(options.dbPath);
  AuthService.ensureInitialAdmin();

  const app = express();
  app.disable('x-powered-by');
  const server = http.createServer(app);
  const rawTrustProxy = String(process.env.TRUST_PROXY ?? 'loopback').trim();
  if (rawTrustProxy) {
    if (rawTrustProxy === 'true') app.set('trust proxy', true);
    else if (rawTrustProxy === 'false') app.set('trust proxy', false);
    else if (/^\d+$/.test(rawTrustProxy)) app.set('trust proxy', Number(rawTrustProxy));
    else app.set('trust proxy', rawTrustProxy);
  }

  const rawCors = String(process.env.CORS_ORIGIN || '').trim();
  const corsOptions = !rawCors
    ? { origin: false, credentials: false }
    : rawCors === '*'
      ? { origin: '*', credentials: false }
      : {
          origin: rawCors
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean),
          credentials: true,
        };

  app.use((req, res, next) => {
    const incomingId = req.get('X-Request-Id');
    const reqId =
      incomingId && /^[a-zA-Z0-9_-]{4,64}$/.test(incomingId.trim())
        ? incomingId.trim()
        : require('crypto').randomUUID();
    req.correlationId = reqId;
    res.setHeader('X-Request-Id', reqId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(self)');
    if (req.secure || process.env.COOKIE_SECURE === 'true') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'"
    );
    return runWithCorrelationContext({ correlationId: reqId, method: req.method, path: req.originalUrl || req.url }, next);
  });
  app.use(cors(corsOptions));
  app.use(createGzipMiddleware({ thresholdBytes: 1024 }));

  app.use(
    '/api/webhooks',
    express.json({
      limit: process.env.JSON_BODY_LIMIT || '2mb',
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
    webhookIngressRoutes
  );

  const largeJsonParser = express.json({ limit: process.env.MEDIA_BODY_LIMIT || '45mb' });
  const defaultJsonParser = express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' });
  app.use('/api/messages', createApiSendLoggerMiddleware({ getEmitFn: () => app.get('emitSocketEvent') }));
  app.use(['/api/messages/send', '/api/messages/send-bulk'], createMultipartMessageMiddleware());
  app.use(
    [
      '/api/messages/send',
      '/api/messages/send-bulk',
      '/api/sessions/:sessionId/contacts/import',
      '/api/sessions/:sessionId/contacts/import-dry-run',
      '/api/sessions/:sessionId/status',
      '/api/sessions/:sessionId/wa-profile',
      '/api/sessions/:sessionId/groups/:groupId',
      '/api/auto-replies',
      '/api/auto-replies/:id',
      '/api/schedules',
      '/api/schedules/:id',
      '/api/campaigns',
      '/api/campaigns/:id',
    ],
    largeJsonParser
  );
  app.use(defaultJsonParser);
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  app.use('/api', enforceSameOriginOnCookieAuth);
  const globalApiLimiter = createApiRateLimiter({
    scope: 'global-api',
    maxRequests: Number(process.env.GLOBAL_API_RATE_LIMIT_MAX || 600),
  });
  app.use('/api', (req, res, next) => {
    if (
      req.path === '/health' ||
      req.path === '/livez' ||
      req.path === '/readyz' ||
      req.path.startsWith('/webhooks')
    ) {
      return next();
    }
    return globalApiLimiter(req, res, next);
  });

  const io = new Server(server, {
    cors: corsOptions,
  });

  io.use(createSocketAuthMiddleware());
  io.on('connection', (socket) => {
    const auth = socket.data.auth;
    socket.data.jti = auth?.jti || null;
    socket.data.apiKeyId = auth?.apiKeyId || null;
    if (auth?.userId) {
      socket.join(`user:${auth.userId}`);
    }
    const canJoinMasterRoom =
      (auth?.type === 'user' && isAdminOrMaster(auth)) ||
      auth?.role === 'master' ||
      (isAdminOrMaster(auth) &&
        (hasApiScope(auth, '*') || hasApiScope(auth, 'sessions:read') || hasApiScope(auth, 'messages:read')));

    if (canJoinMasterRoom) {
      socket.join('master');
    } else if (auth?.sessionId) {
      socket.join(`session:${auth.sessionId}`);
    } else if (auth?.userId) {
      for (const sid of db.getUserSessionIds(auth.userId)) {
        socket.join(`session:${sid}`);
      }
    }

    socket.emit('gateway:hello', {
      type: auth?.type || 'guest',
      role: auth?.role || 'guest',
      username: auth?.username || null,
      fullName: auth?.fullName || null,
      canCreateSessions: isAdminOrMaster(auth) ? true : Boolean(auth?.canCreateSessions),
      maxSessions: isAdminOrMaster(auth) ? 0 : Number(auth?.maxSessions || 0),
      sessionId: auth?.sessionId || null,
      queueMode: QueueService.getMode(),
      timestamp: new Date().toISOString(),
    });

    const canAccessSocketSession = (sid) => {
      if (!sid) return false;
      if (canJoinMasterRoom) return true;
      if (auth?.sessionId) return String(auth.sessionId) === String(sid);
      if (auth?.userId) return Boolean(db.getUserSessionPermission(auth.userId, sid));
      return false;
    };

    const emitPresenceState = (sid, peer, state, typing = false) => {
      if (!sid || !peer) return;
      const actorKey = auth?.userId ? `user:${auth.userId}` : auth?.actor || socket.id;
      io.to('master')
        .to(`session:${sid}`)
        .emit('inbox:presence', {
          session_id: String(sid),
          peer: String(peer),
          userId: auth?.userId ? Number(auth.userId) : null,
          actorKey,
          username: auth?.username || null,
          fullName: auth?.fullName || auth?.username || 'Operator',
          state,
          typing: Boolean(typing),
          ts: Date.now(),
        });
    };

    socket.on('inbox:viewing', (payload = {}) => {
      const nextSid = String(payload?.session_id || '').trim();
      const nextPeer = String(payload?.peer || '').trim();
      const active = payload?.active !== false;
      const prev = socket.data.viewingInbox;
      if (prev && (prev.session_id !== nextSid || prev.peer !== nextPeer || !active)) {
        emitPresenceState(prev.session_id, prev.peer, 'left', false);
        socket.data.viewingInbox = null;
      }
      if (active && nextSid && nextPeer && canAccessSocketSession(nextSid)) {
        socket.data.viewingInbox = { session_id: nextSid, peer: nextPeer };
        emitPresenceState(nextSid, nextPeer, 'viewing', Boolean(payload?.typing));
      }
    });

    socket.on('inbox:typing', (payload = {}) => {
      const sid = String(payload?.session_id || '').trim();
      const peer = String(payload?.peer || '').trim();
      if (!sid || !peer || !canAccessSocketSession(sid)) return;
      socket.data.viewingInbox = { session_id: sid, peer };
      emitPresenceState(sid, peer, payload?.typing ? 'typing' : 'viewing', Boolean(payload?.typing));
    });

    socket.on('disconnect', () => {
      const prev = socket.data.viewingInbox;
      if (prev) {
        emitPresenceState(prev.session_id, prev.peer, 'left', false);
        socket.data.viewingInbox = null;
      }
    });
  });

  const appRole = resolveGatewayRole(options.role);
  const sanitizeSocketPayload = (payload) => RealtimeBus.sanitizePayload(payload);

  let redisPubSubBridge = null;
  const shouldPublishSocketAcrossNodes = () =>
    Boolean(redisPubSubBridge && (appRole !== 'all' || process.env.GATEWAY_CLUSTER === 'true'));

  const collectRooms = (acc, roomArg) => {
    if (Array.isArray(roomArg)) {
      roomArg.forEach((item) => collectRooms(acc, item));
    } else if (typeof roomArg === 'string' && roomArg.trim()) {
      acc.push(roomArg.trim());
    }
  };

  // Route per-session events to master/admin operators and authorized session rooms only.
  const ioBridge = {
    emit(eventName, rawPayload, emitOpts = {}) {
      const payload = sanitizeSocketPayload(rawPayload);
      const targets = RealtimeBus.resolveEmitTargets(eventName, payload, emitOpts);
      if (!emitOpts.fromPubSub && shouldPublishSocketAcrossNodes()) {
        redisPubSubBridge.publishSocketEvent(eventName, payload, {
          rooms: targets.rooms,
          broadcastAll: targets.broadcastAll,
          scope: emitOpts.scope,
          sessionId: emitOpts.sessionId,
          userId: emitOpts.userId,
        });
      }
      if (eventName === 'queue:updated' && payload?.queues && !emitOpts.rooms?.length && !emitOpts.userId) {
        io.to('master').emit('queue:updated', payload);
        for (const [sid, qStats] of Object.entries(payload.queues)) {
          io.to(`session:${sid}`).emit('queue:updated', {
            mode: payload.mode,
            queues: { [sid]: qStats },
            totals: qStats,
          });
        }
      } else if (targets.broadcastAll) {
        io.emit(eventName, payload);
      } else if (targets.rooms.length > 0) {
        let emitter = io.to(targets.rooms[0]);
        for (let i = 1; i < targets.rooms.length; i += 1) {
          emitter = emitter.to(targets.rooms[i]);
        }
        emitter.emit(eventName, payload);
      } else {
        io.to('master').emit(eventName, payload);
      }
      if (appRole !== 'worker' && RealtimeBus.shouldTriggerMetricsForEvent(eventName)) {
        RealtimeBus.scheduleMetricsEmit();
      }
    },
    to(room) {
      const rooms = [];
      collectRooms(rooms, room);
      const chain = {
        to(nextRoom) {
          collectRooms(rooms, nextRoom);
          return chain;
        },
        emit(eventName, rawPayload) {
          return ioBridge.emit(eventName, rawPayload, { rooms: Array.from(new Set(rooms)) });
        },
      };
      return chain;
    },
    disconnectUserSockets(userId, opts = {}) {
      if (!opts.localOnly && redisPubSubBridge) {
        redisPubSubBridge.publishAuthEvent('disconnectUserSockets', { userId });
      }
      const userRoom = `user:${userId}`;
      const sockets = io.sockets.adapter.rooms.get(userRoom);
      if (!sockets) return;
      for (const socketId of Array.from(sockets)) {
        const clientSocket = io.sockets.sockets.get(socketId);
        if (clientSocket) {
          clientSocket.emit('auth:revoked', { reason: 'Sesi pengguna telah dihentikan atau dicabut' });
          clientSocket.disconnect(true);
        }
      }
    },
    disconnectUserSocketsByJti(userId, jti, opts = {}) {
      if (!opts.localOnly && redisPubSubBridge) {
        redisPubSubBridge.publishAuthEvent('disconnectUserSocketsByJti', { userId, jti });
      }
      const userRoom = `user:${userId}`;
      const sockets = io.sockets.adapter.rooms.get(userRoom);
      if (!sockets || !jti) return;
      for (const socketId of Array.from(sockets)) {
        const clientSocket = io.sockets.sockets.get(socketId);
        if (clientSocket && clientSocket.data?.jti === jti) {
          clientSocket.emit('auth:revoked', { reason: 'Sesi perangkat ini telah dicabut' });
          clientSocket.disconnect(true);
        }
      }
    },
    disconnectOtherUserSockets(userId, exceptJti, opts = {}) {
      if (!opts.localOnly && redisPubSubBridge) {
        redisPubSubBridge.publishAuthEvent('disconnectOtherUserSockets', { userId, exceptJti });
      }
      const userRoom = `user:${userId}`;
      const sockets = io.sockets.adapter.rooms.get(userRoom);
      if (!sockets) return;
      for (const socketId of Array.from(sockets)) {
        const clientSocket = io.sockets.sockets.get(socketId);
        if (clientSocket && (!exceptJti || clientSocket.data?.jti !== exceptJti)) {
          clientSocket.emit('auth:revoked', { reason: 'Konfigurasi keamanan akun berubah, silakan masuk kembali' });
          clientSocket.disconnect(true);
        }
      }
    },
    disconnectSessionKeySockets(sessionId, opts = {}) {
      if (!opts.localOnly && redisPubSubBridge) {
        redisPubSubBridge.publishAuthEvent('disconnectSessionKeySockets', { sessionId });
      }
      const room = `session:${sessionId}`;
      const sockets = io.sockets.adapter.rooms.get(room);
      if (!sockets) return;
      for (const socketId of Array.from(sockets)) {
        const clientSocket = io.sockets.sockets.get(socketId);
        if (clientSocket && clientSocket.data?.auth?.type === 'apikey' && clientSocket.data?.auth?.sessionId === sessionId) {
          clientSocket.emit('auth:revoked', { reason: 'API key sesi telah diperbarui' });
          clientSocket.disconnect(true);
        }
      }
    },
    disconnectApiKeySockets(apiKeyId, opts = {}) {
      if (!opts.localOnly && redisPubSubBridge) {
        redisPubSubBridge.publishAuthEvent('disconnectApiKeySockets', { apiKeyId });
      }
      const targetId = Number(apiKeyId);
      if (!targetId) return;
      for (const clientSocket of io.sockets.sockets.values()) {
        if (Number(clientSocket.data?.apiKeyId) === targetId) {
          clientSocket.emit('auth:revoked', { reason: 'API key telah dicabut' });
          clientSocket.disconnect(true);
        }
      }
    },
    syncUserRooms(userId, allowedSessionIds, opts = {}) {
      if (!opts.localOnly && redisPubSubBridge) {
        redisPubSubBridge.publishAuthEvent('syncUserRooms', { userId, allowedSessionIds });
      }
      const user = typeof db.isDbOpen === 'function' && db.isDbOpen() ? db.getUserById(userId) : null;
      if (!user || !user.is_active) {
        ioBridge.disconnectUserSockets(userId);
        return;
      }
      const allowedSet = new Set(allowedSessionIds);
      const userRoom = `user:${userId}`;
      const sockets = io.sockets.adapter.rooms.get(userRoom);
      if (!sockets) return;
      for (const socketId of sockets) {
        const clientSocket = io.sockets.sockets.get(socketId);
        if (!clientSocket) continue;
        for (const roomName of Array.from(clientSocket.rooms)) {
          if (roomName.startsWith('session:') && !allowedSet.has(roomName.slice(8))) {
            clientSocket.emit('session:revoked', { session_id: roomName.slice(8) });
            clientSocket.leave(roomName);
          }
        }
        for (const sid of allowedSet) {
          clientSocket.join(`session:${sid}`);
        }
      }
    },
  };

  app.set('disconnectUserSockets', (userId) => ioBridge.disconnectUserSockets(userId));
  app.set('disconnectUserSocketsByJti', (userId, jti) => ioBridge.disconnectUserSocketsByJti(userId, jti));
  app.set('disconnectOtherUserSockets', (userId, exceptJti) => ioBridge.disconnectOtherUserSockets(userId, exceptJti));
  app.set('disconnectSessionKeySockets', (sessionId) => ioBridge.disconnectSessionKeySockets(sessionId));
  app.set('disconnectApiKeySockets', (apiKeyId) => ioBridge.disconnectApiKeySockets(apiKeyId));
  const busPublisherFn = (eventName, payload, opts = {}) => ioBridge.emit(eventName, payload, opts);
  app.set('ioInstance', io);
  app.set('emitSocketEvent', (eventName, payload, opts = {}) => ioBridge.emit(eventName, payload, opts));
  app.set('emitRealtime', (eventName, payload, opts = {}) => RealtimeBus.emitRealtime(eventName, payload, opts));
  SessionManager.setSocketIO(ioBridge);
  RealtimeBus.setPublisher(busPublisherFn, { roleFn: () => appRole });
  if (typeof db.setCustomSynonymsInvalidator === 'function') {
    db.setCustomSynonymsInvalidator(require('./services/AutoReplySmartEngine').invalidateCustomSynonyms);
  }
  if (typeof db.setAuditLogObserver === 'function') {
    db.setAuditLogObserver((auditRow) => RealtimeBus.scheduleAuditEmit(auditRow));
  }
  if (typeof db.setCampaignTouchedObserver === 'function') {
    db.setCampaignTouchedObserver((campIds) => {
      for (const cid of campIds) RealtimeBus.scheduleCampaignEmit(cid);
    });
  }
  if (typeof db.setMetricsMutationObserver === 'function') {
    db.setMetricsMutationObserver(() => RealtimeBus.scheduleMetricsEmit());
  }
  redisPubSubBridge = attachRedisPubSubBridge({ ioBridge, role: appRole });
  app.set('publishWorkerCommand', (command, data) => {
    redisPubSubBridge?.publishWorkerCommand?.(command, data);
  });
  app.set('closeRedisPubSubBridge', async () => {
    RealtimeBus.clearPublisherIfMatch(busPublisherFn);
    RealtimeBus.resetTimers();
    if (typeof db.setCacheInvalidationPublisher === 'function') {
      db.setCacheInvalidationPublisher(null);
    }
    if (typeof db.setAuditLogObserver === 'function') {
      db.setAuditLogObserver(null);
    }
    if (typeof db.setCampaignTouchedObserver === 'function') {
      db.setCampaignTouchedObserver(null);
    }
    if (typeof db.setMetricsMutationObserver === 'function') {
      db.setMetricsMutationObserver(null);
    }
    if (redisPubSubBridge) {
      const b = redisPubSubBridge;
      redisPubSubBridge = null;
      await b.close().catch(() => {});
    }
  });
  server.once('close', () => {
    app.get('closeRedisPubSubBridge')?.().catch(() => {});
  });

  app.get(['/livez', '/api/livez'], (_req, res) => {
    return res.json({ status: 'alive', uptimeSeconds: Math.floor(process.uptime()) });
  });

  app.get(['/readyz', '/api/readyz'], async (_req, res) => {
    const dbReady = typeof db.pingDb === 'function' ? db.pingDb() : (typeof db.isDbOpen !== 'function' || db.isDbOpen());
    if (!dbReady) {
      return res.status(503).json({ status: 'not_ready', reason: 'database_unavailable' });
    }
    const queueMode = QueueService.getMode();
    const redisStatus = getRedisStatus();
    if (queueMode === 'bullmq') {
      const redisOk = await pingRedis().catch(() => false);
      if (!redisOk) {
        return res.status(503).json({
          status: 'not_ready',
          db: 'ok',
          queueMode,
          redis: getRedisStatus(),
          reason: 'redis_unavailable',
        });
      }
    }
    return res.json({
      status: 'ready',
      role: resolveGatewayRole(),
      db: 'ok',
      queueMode,
      redis: redisStatus,
    });
  });

  app.get('/metrics', async (req, res) => {
    const metricsPublic = String(process.env.METRICS_PUBLIC || '').toLowerCase() === 'true';
    if (!metricsPublic) {
      const resolved = resolveAuthFromRequest({
        apiKeyHeader: req.get('X-API-Key'),
        authHeader: req.get('Authorization'),
        cookieHeader: req.headers.cookie,
        clientIp: req.ip || null,
      });
      if (!resolved.ok) {
        return res.status(401).type('text/plain').send('Unauthorized');
      }
      if (!isAdminOrMaster(resolved.auth) || !hasApiScope(resolved.auth, 'admin:system')) {
        return res.status(403).type('text/plain').send('Forbidden');
      }
    }
    const mem = process.memoryUsage();
    const summary = db.getGatewaySummaryStats();
    const dbMeta = typeof db.getDbStatsMeta === 'function' ? db.getDbStatsMeta() : { sizeBytes: 0, walBytes: 0 };
    const sessionMetrics = typeof SessionManager.getMetrics === 'function' ? SessionManager.getMetrics() : { activeBrowsers: 0 };
    const webhookMetrics = typeof WebhookService.getMetrics === 'function' ? WebhookService.getMetrics() : { dispatchedTotal: 0, deliveredTotal: 0, failedTotal: 0 };
    const qStats = await QueueService.getStats().catch(() => ({
      totals: { waiting: 0, active: 0, completed: 0, failed: 0, paused: 0 },
    }));
    const lines = [
      '# HELP wa_gateway_uptime_seconds Process uptime in seconds',
      '# TYPE wa_gateway_uptime_seconds gauge',
      `wa_gateway_uptime_seconds ${Math.floor(process.uptime())}`,
      '# HELP wa_gateway_memory_rss_bytes Resident set size in bytes',
      '# TYPE wa_gateway_memory_rss_bytes gauge',
      `wa_gateway_memory_rss_bytes ${mem.rss}`,
      '# HELP wa_gateway_memory_heap_used_bytes V8 heap used in bytes',
      '# TYPE wa_gateway_memory_heap_used_bytes gauge',
      `wa_gateway_memory_heap_used_bytes ${mem.heapUsed}`,
      '# HELP wa_gateway_db_size_bytes SQLite main plus WAL size in bytes',
      '# TYPE wa_gateway_db_size_bytes gauge',
      `wa_gateway_db_size_bytes ${dbMeta.sizeBytes || 0}`,
      '# HELP wa_gateway_db_wal_bytes SQLite WAL file size in bytes',
      '# TYPE wa_gateway_db_wal_bytes gauge',
      `wa_gateway_db_wal_bytes ${dbMeta.walBytes || 0}`,
      '# HELP wa_gateway_active_browsers Active Chromium WhatsApp client instances',
      '# TYPE wa_gateway_active_browsers gauge',
      `wa_gateway_active_browsers ${sessionMetrics.activeBrowsers || 0}`,
      '# HELP wa_gateway_sessions_total Total configured WhatsApp sessions',
      '# TYPE wa_gateway_sessions_total gauge',
      `wa_gateway_sessions_total ${summary.totalSessions || 0}`,
      '# HELP wa_gateway_sessions_connected Connected WhatsApp sessions',
      '# TYPE wa_gateway_sessions_connected gauge',
      `wa_gateway_sessions_connected ${summary.connectedSessions || 0}`,
      '# HELP wa_gateway_messages_sent_total Cumulative outbound messages sent',
      '# TYPE wa_gateway_messages_sent_total counter',
      `wa_gateway_messages_sent_total ${summary.totalMessagesSent || 0}`,
      '# HELP wa_gateway_messages_failed_total Total failed message logs',
      '# TYPE wa_gateway_messages_failed_total counter',
      `wa_gateway_messages_failed_total ${summary.failedLogs || 0}`,
      '# HELP wa_gateway_messages_inbound_total Total inbound messages received',
      '# TYPE wa_gateway_messages_inbound_total counter',
      `wa_gateway_messages_inbound_total ${summary.inboundLogs || 0}`,
      '# HELP wa_gateway_queue_waiting Waiting/delayed jobs across queues',
      '# TYPE wa_gateway_queue_waiting gauge',
      `wa_gateway_queue_waiting ${qStats.totals?.waiting || 0}`,
      '# HELP wa_gateway_queue_active Active processing jobs',
      '# TYPE wa_gateway_queue_active gauge',
      `wa_gateway_queue_active ${qStats.totals?.active || 0}`,
      '# HELP wa_gateway_queue_paused Paused jobs across queues',
      '# TYPE wa_gateway_queue_paused gauge',
      `wa_gateway_queue_paused ${qStats.totals?.paused || 0}`,
      '# HELP wa_gateway_queue_failed Failed jobs across queues',
      '# TYPE wa_gateway_queue_failed gauge',
      `wa_gateway_queue_failed ${qStats.totals?.failed || 0}`,
      '# HELP wa_gateway_webhooks_dispatched_total Total webhook delivery attempts initiated',
      '# TYPE wa_gateway_webhooks_dispatched_total counter',
      `wa_gateway_webhooks_dispatched_total ${webhookMetrics.dispatchedTotal || 0}`,
      '# HELP wa_gateway_webhooks_delivered_total Total successful webhook deliveries',
      '# TYPE wa_gateway_webhooks_delivered_total counter',
      `wa_gateway_webhooks_delivered_total ${webhookMetrics.deliveredTotal || 0}`,
      '# HELP wa_gateway_webhooks_failed_total Total failed webhook dispatches',
      '# TYPE wa_gateway_webhooks_failed_total counter',
      `wa_gateway_webhooks_failed_total ${webhookMetrics.failedTotal || 0}`,
      '# HELP wa_gateway_webhooks_durable_queued_total Total webhooks persisted into durable SQLite retry queue under saturation or backoff',
      '# TYPE wa_gateway_webhooks_durable_queued_total counter',
      `wa_gateway_webhooks_durable_queued_total ${webhookMetrics.durableQueuedTotal || 0}`,
      '# HELP wa_gateway_webhooks_inflight Current in-flight webhook HTTP dispatches',
      '# TYPE wa_gateway_webhooks_inflight gauge',
      `wa_gateway_webhooks_inflight ${webhookMetrics.inFlightCount || 0}`,
      '# HELP wa_gateway_webhooks_circuit_open Number of webhook endpoints with open circuit breaker',
      '# TYPE wa_gateway_webhooks_circuit_open gauge',
      `wa_gateway_webhooks_circuit_open ${webhookMetrics.openCircuits || 0}`,
    ];
    return res.type('text/plain; version=0.0.4; charset=utf-8').send(`${lines.join('\n')}\n`);
  });

  app.get('/api/health', (req, res) => {
    const resolved = resolveAuthFromRequest({
      apiKeyHeader: req.get('X-API-Key'),
      authHeader: req.get('Authorization'),
      cookieHeader: req.headers.cookie,
      clientIp: req.ip || null,
    });
    const basePayload = {
      success: true,
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
      queueMode: QueueService.getMode(),
    };
    if (!resolved.ok || !isAdminOrMaster(resolved.auth) || !hasApiScope(resolved.auth, 'admin:system')) {
      return res.json(basePayload);
    }

    const mem = process.memoryUsage();
    const summary = db.getGatewaySummaryStats();
    const redis = getRedisStatus();
    return res.json({
      ...basePayload,
      redis,
      memoryUsageMB: {
        rss: Math.round(mem.rss / 1024 / 1024),
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
      },
      summary,
    });
  });

  app.get('/api/docs/openapi.json', systemController.getOpenApiSpec);
  app.get('/api/docs/postman.json', systemController.getPostmanCollection);

  app.use('/api/auth', authRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/sessions', sessionRoutes);
  app.use('/api/messages', messageRoutes);
  app.use('/api/geo', apiGeoRouter);
  app.use('/api/system', systemRoutes);
  app.use('/api', automationRoutes);

  app.use('/api', (req, res) => {
    res.status(404).json({ success: false, error: 'Endpoint API tidak ditemukan' });
  });

  app.use('/geo-tiles', tileGeoRouter);
  const publicDir = path.join(__dirname, '..', 'public');
  const setNoCacheStaticHeaders = (res, filePath) => {
    if (/\.(html|js|css|json)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  };
  app.use('/vendor', express.static(path.join(publicDir, 'vendor'), { maxAge: '7d' }));
  app.use(express.static(publicDir, { setHeaders: setNoCacheStaticHeaders }));

  app.get(['/', '/login', '/register', '/dashboard'], (req, res) => {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ success: false, error: 'JSON body tidak valid' });
    }
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({
        success: false,
        error: 'Ukuran payload melebihi batas maksimum server',
      });
    }
    const status = err?.status || 500;
    if (status >= 500) {
      appendFileLog('error', `[HTTP ${status}] ${req.method} ${req.originalUrl}: ${err?.message || err}`);
      if (process.env.NODE_ENV === 'production') {
        console.error('[HTTP Error]', err?.stack || err?.message || err);
      }
      return res.status(status).json({
        success: false,
        error: getSafeErrorMessage(err, 'Terjadi kesalahan internal server'),
      });
    }
    return res.status(status).json({ success: false, error: err.message || 'Internal Server Error' });
  });

  return { app, server, io, ioBridge };
}

const LISTEN_ERROR_MESSAGES = {
  EADDRINUSE: (port) =>
    `Port ${port} sudah digunakan oleh proses lain (EADDRINUSE). Hentikan proses yang memakai port ${port} atau ubah PORT di .env.`,
  EACCES: (port) =>
    `Akses ke port ${port} ditolak (EACCES). Gunakan port >= 1024 atau ubah PORT di .env.`,
};

function resolveListenPort(explicitPort) {
  const hasExplicit = explicitPort !== undefined && explicitPort !== null && explicitPort !== '';
  const hasEnv = process.env.PORT !== undefined && String(process.env.PORT).trim() !== '';
  const raw = hasExplicit ? explicitPort : hasEnv ? process.env.PORT : 3000;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    const err = new Error(`PORT tidak valid: "${raw}". Gunakan angka bulat 0-65535.`);
    err.code = 'ERR_INVALID_PORT';
    throw err;
  }
  return port;
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      const buildMessage = LISTEN_ERROR_MESSAGES[err?.code];
      if (buildMessage) {
        const wrapped = new Error(buildMessage(port));
        wrapped.code = err.code;
        wrapped.cause = err;
        return reject(wrapped);
      }
      return reject(err);
    };

    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      console.log(`[Server] wa-multi-gateway berjalan di http://localhost:${boundPort}`);
      resolve(boundPort);
    };

    server.once('error', onError);
    server.once('listening', onListening);
    if (host) {
      server.listen(port, host);
    } else {
      server.listen(port);
    }
  });
}

async function cleanupStartupResources() {
  RealtimeBus.resetTimers();
  SchedulerService.stop();
  await QueueService.shutdown().catch(() => {});
  await closeRedis().catch(() => {});
  db.closeDb();
}

async function restoreBackgroundWorkersAndSessions({ restoreSessions = true, startScheduler = true } = {}) {
  const redisStatus = getRedisStatus();
  if (redisStatus.available) {
    const sessionsList = db.getAllSessions();
    const autoPauseIds = sessionsList
      .filter((s) =>
        [
          'connected',
          'authenticated',
          'connecting',
          'qr_ready',
          'disconnected',
          'stopped',
          'logged_out',
          'auth_failed',
          'error',
          'hibernated',
        ].includes(s.status)
      )
      .map((s) => s.session_id);
    await QueueService.restoreKnownQueues(
      sessionsList.map((s) => s.session_id),
      { pauseAutoForIds: autoPauseIds }
    );
  } else {
    const recovered = db.reconcileStrandedMemoryQueueLogs(
      'Server restart sebelum pesan di antrean memori sempat dikirim'
    );
    if (recovered > 0) {
      console.warn(`[Queue] ${recovered} pesan antrean memori yang tertinggal saat restart ditandai gagal`);
    }
  }
  if (restoreSessions) {
    SessionManager.restoreAllSessions().catch((err) => {
      console.error('[Restore] Gagal memulihkan sesi:', err.message);
    });
  }
  if (startScheduler) {
    SchedulerService.start(15000);
  }
}

async function startWorker(options = {}) {
  db.initDb(options.dbPath);
  if (typeof db.setCustomSynonymsInvalidator === 'function') {
    const AutoReplySmartEngine = require('./services/AutoReplySmartEngine');
    db.setCustomSynonymsInvalidator(AutoReplySmartEngine.invalidateCustomSynonyms);
  }
  if (typeof db.setAuditLogObserver === 'function') {
    db.setAuditLogObserver((auditRow) => RealtimeBus.scheduleAuditEmit(auditRow));
  }
  if (typeof db.setCampaignTouchedObserver === 'function') {
    db.setCampaignTouchedObserver((campIds) => {
      for (const cid of campIds) RealtimeBus.scheduleCampaignEmit(cid);
    });
  }
  AuthService.warnMissingAuthSecrets();
  QueueService.setEnqueueOnly(false);

  const redisResult = await initRedis();
  console.log(
    `[Worker] Mode: ${redisResult.available ? 'BullMQ (Redis)' : 'In-Memory Fallback'} (${redisResult.reason})`
  );
  const workerBridge = attachRedisPubSubBridge({ ioBridge: null, role: 'worker' });

  await restoreBackgroundWorkersAndSessions({ restoreSessions: true, startScheduler: true });

  let shuttingDown = false;
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Worker Shutdown] Menerima ${signal}, menutup worker dan sesi...`);
    RealtimeBus.resetTimers();
    await SchedulerService.stopAndDrain(5000);
    await QueueService.shutdown();
    await WebhookService.drainInFlight(3000);
    await SessionManager.shutdownAll();
    if (typeof db.setCacheInvalidationPublisher === 'function') {
      db.setCacheInvalidationPublisher(null);
    }
    if (typeof db.setAuditLogObserver === 'function') {
      db.setAuditLogObserver(null);
    }
    if (typeof db.setCampaignTouchedObserver === 'function') {
      db.setCampaignTouchedObserver(null);
    }
    if (workerBridge) await workerBridge.close().catch(() => {});
    await closeRedis();
    db.closeDb();
    await require('./utils/logger').flushFileLogs().catch(() => {});
    process.exit(0);
  };

  if (options.handleSignals !== false) {
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  }

  return { role: 'worker', stop: gracefulShutdown };
}

async function startServer(options = {}) {
  const role = resolveGatewayRole(options.role);
  if (role === 'worker') {
    return startWorker(options);
  }

  const port = resolveListenPort(options.port);

  if (!process.env.MASTER_API_KEY) {
    console.warn(
      '[Auth] MASTER_API_KEY belum diatur di .env. Endpoint admin akan menolak permintaan hingga MASTER_API_KEY diisi.'
    );
  }
  AuthService.warnMissingAuthSecrets();

  if (role === 'api') {
    QueueService.setEnqueueOnly(true);
    console.log('[Role] Berjalan sebagai API-only node (GATEWAY_ROLE=api); worker & Chromium ditangani proses worker');
  } else {
    QueueService.setEnqueueOnly(false);
  }

  const redisResult = await initRedis();
  console.log(
    `[Queue] Mode: ${redisResult.available ? 'BullMQ (Redis)' : 'In-Memory Fallback'} (${redisResult.reason})`
  );

  let server;
  let app;
  try {
    ({ app, server } = createApp(options));
    await listenServer(server, port, options.host);
  } catch (err) {
    await cleanupStartupResources();
    throw err;
  }

  if (role !== 'api') {
    await restoreBackgroundWorkersAndSessions({ restoreSessions: true, startScheduler: true });
  } else if (redisResult.available) {
    const sessionsList = db.getAllSessions();
    for (const s of sessionsList) {
      QueueService.ensureSessionQueue(s.session_id);
    }
  }

  let shuttingDown = false;
  const gracefulShutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[Shutdown] Menerima ${signal}, menutup sesi dan antrean...`);

    const ioInstance = app.get('ioInstance');
    if (ioInstance && typeof ioInstance.close === 'function') {
      try {
        ioInstance.close();
      } catch {}
    }
    await Promise.race([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 3500)),
    ]);
    if (typeof server.closeAllConnections === 'function') {
      try {
        server.closeAllConnections();
      } catch {}
    }

    await SchedulerService.stopAndDrain(5000);
    await QueueService.shutdown();
    await WebhookService.drainInFlight(3000);
    await SessionManager.shutdownAll();
    await app.get('closeRedisPubSubBridge')?.().catch(() => {});
    await closeRedis();
    db.closeDb();
    await require('./utils/logger').flushFileLogs().catch(() => {});
    process.exit(0);
  };

  if (options.handleSignals !== false) {
    const onSigint = () => gracefulShutdown('SIGINT');
    const onSigterm = () => gracefulShutdown('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    server.once('close', () => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    });
  }

  server.once('close', () => {
    SchedulerService.stop();
  });

  return server;
}

if (require.main === module) {
  startServer().catch((err) => {
    const expectedCodes = new Set([
      'EADDRINUSE',
      'EACCES',
      'ERR_INVALID_PORT',
      'ERR_INSECURE_PRODUCTION_SECRET',
    ]);
    if (err && expectedCodes.has(err.code)) {
      console.error(`[Fatal] Gagal menjalankan server: ${err.message}`);
    } else {
      console.error('[Fatal] Gagal menjalankan server:', err);
    }
    process.exit(1);
  });
}

module.exports = {
  createApp,
  startServer,
  startWorker,
  resolveGatewayRole,
  wrapRoomScopedEmitter,
  createWorkerSocketPublisher,
  attachRedisPubSubBridge,
};
