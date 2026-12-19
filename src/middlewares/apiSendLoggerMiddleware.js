'use strict';

const db = require('../config/db');
const AuthService = require('../services/AuthService');
const RealtimeBus = require('../services/RealtimeBus');
const { hmacSha256Hex } = require('../utils/cryptoStore');
const { normalizeClientIp } = require('./authMiddleware');

const TRACKED_ENDPOINTS = new Map([
  ['/api/messages/send', 'send'],
  ['/api/messages/send-bulk', 'send-bulk'],
  ['/api/messages/forward', 'forward'],
  ['/api/messages/edit', 'edit'],
  ['/api/messages/revoke', 'revoke'],
  ['/api/messages/react', 'react'],
]);

function normalizeTrackedPath(req) {
  const rawUrl = String(req.originalUrl || req.url || '').split('?')[0];
  return rawUrl.replace(/\/+$/, '') || '/';
}

function extractBodySafely(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  return {};
}

function extractRawBearerToken(req) {
  const authHeader = String(req.get('Authorization') || '');
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

function resolveKeyTelemetry(req, rawApiKeyHeader, rawBearerToken) {
  const auth = req.auth || null;
  if (auth?.type === 'apikey') {
    return {
      shouldLog: true,
      keyType: auth.keyType || (auth.role === 'master' ? 'master_key' : auth.apiKeyId ? 'scoped_key' : 'session_key'),
      apiKeyId: auth.apiKeyId || null,
      apiKeyName: auth.apiKeyName || null,
      keyPrefix: auth.keyPrefix || (rawApiKeyHeader ? AuthService.maskApiKey(rawApiKeyHeader) : null),
      keyFingerprint:
        auth.keyFingerprint ||
        (rawApiKeyHeader ? String(hmacSha256Hex(rawApiKeyHeader) || '').slice(0, 16) || null : null),
      authChannel: auth.authChannel || (rawApiKeyHeader ? 'x_api_key' : rawBearerToken ? 'bearer' : 'apikey_cookie'),
      actor: auth.actor || null,
    };
  }

  if (auth?.type === 'user' && rawBearerToken && !rawApiKeyHeader) {
    return {
      shouldLog: true,
      keyType: 'bearer_jwt',
      apiKeyId: null,
      apiKeyName: auth.apiKeyName || (auth.username ? `JWT (${auth.username})` : 'Bearer JWT'),
      keyPrefix: 'bearer_jwt',
      keyFingerprint: null,
      authChannel: 'bearer',
      actor: auth.actor || null,
    };
  }

  // Regular cookie-authenticated web dashboard user requests do not belong in API send logs.
  if (auth?.type === 'user') {
    return { shouldLog: false };
  }

  // Request rejected before req.auth was populated (401/403/413/429).
  const unverifiedKey = rawApiKeyHeader || (rawBearerToken && rawBearerToken.split('.').length !== 3 ? rawBearerToken : '');
  if (unverifiedKey) {
    return {
      shouldLog: true,
      keyType: 'invalid_key',
      apiKeyId: null,
      apiKeyName: null,
      keyPrefix: AuthService.maskApiKey(unverifiedKey),
      keyFingerprint: String(hmacSha256Hex(unverifiedKey) || '').slice(0, 16) || null,
      authChannel: rawApiKeyHeader ? 'x_api_key' : 'bearer',
      actor: null,
    };
  }

  if (rawBearerToken) {
    return {
      shouldLog: true,
      keyType: 'bearer_jwt',
      apiKeyId: null,
      apiKeyName: 'Invalid Bearer Token',
      keyPrefix: 'bearer_jwt',
      keyFingerprint: null,
      authChannel: 'bearer',
      actor: null,
    };
  }

  return {
    shouldLog: true,
    keyType: 'none',
    apiKeyId: null,
    apiKeyName: null,
    keyPrefix: null,
    keyFingerprint: null,
    authChannel: 'none',
    actor: null,
  };
}

function inferMessageTypeAndPreview(endpointKind, bodyObj, meta = {}) {
  if (meta.message_type) {
    return {
      messageType: meta.message_type,
      contentPreview: meta.content_preview ?? null,
    };
  }
  const msgText = String(bodyObj.message ?? bodyObj.text ?? bodyObj.caption ?? bodyObj.content ?? '').trim();
  if (endpointKind === 'send-bulk') {
    return {
      messageType: 'bulk',
      contentPreview: msgText || null,
    };
  }
  if (endpointKind !== 'send') {
    const detail = msgText || String(bodyObj.emoji ?? bodyObj.reaction ?? bodyObj.waMessageId ?? '').trim();
    return {
      messageType: endpointKind,
      contentPreview: detail || null,
    };
  }
  const inferredType = bodyObj.location
    ? 'location'
    : bodyObj.poll
      ? 'poll'
      : bodyObj.contact
        ? 'vcard'
        : bodyObj.event
          ? 'event'
          : bodyObj.template
            ? 'template'
            : bodyObj.interactive
              ? 'interactive'
              : bodyObj.mediaUrl || bodyObj.mediaBase64 || bodyObj.mediaItems
                ? 'media'
                : 'text';
  return {
    messageType: inferredType,
    contentPreview: msgText || null,
  };
}

function resolveOutcomeStatus(httpStatus, responseBody, meta = {}) {
  if (meta.outcome) return meta.outcome;
  if (httpStatus >= 500) return 'error';
  if (httpStatus >= 400) return 'rejected';
  if (responseBody && responseBody.deduplicated === true) return 'deduplicated';
  return 'accepted';
}

/**
 * Captures REST API message dispatch & mutation attempts (including early 4xx/429 rejections)
 * into api_send_logs without ever storing plaintext secret keys.
 */
function createApiSendLoggerMiddleware({ getEmitFn = null } = {}) {
  return (req, res, next) => {
    if (String(req.method || '').toUpperCase() !== 'POST') {
      return next();
    }
    const cleanPath = normalizeTrackedPath(req);
    const endpointKind = TRACKED_ENDPOINTS.get(cleanPath);
    if (!endpointKind) {
      return next();
    }

    const startedNs = process.hrtime.bigint();
    const rawApiKeyHeader = String(req.get('X-API-Key') || '').trim();
    const rawBearerToken = extractRawBearerToken(req);

    let capturedBody = null;
    const origJson = res.json.bind(res);
    res.json = (body) => {
      capturedBody = body && typeof body === 'object' ? body : null;
      return origJson(body);
    };

    res.once('finish', () => {
      try {
        if (typeof db.isDbOpen === 'function' && !db.isDbOpen()) return;
        const keyMeta = resolveKeyTelemetry(req, rawApiKeyHeader, rawBearerToken);
        if (!keyMeta.shouldLog) return;

        const bodyObj = extractBodySafely(req);
        const meta = res.locals?.apiSendMeta && typeof res.locals.apiSendMeta === 'object'
          ? res.locals.apiSendMeta
          : {};
        const respData = capturedBody?.data && typeof capturedBody.data === 'object' ? capturedBody.data : {};
        const httpStatus = Number(res.statusCode || 500);
        const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startedNs) / 1e6));

        const requestedSid =
          (typeof bodyObj.session_id === 'string' && bodyObj.session_id.trim()) ||
          (typeof req.query?.session_id === 'string' && req.query.session_id.trim()) ||
          null;
        const resolvedSessionId =
          meta.session_id ||
          respData.session_id ||
          req.auth?.sessionId ||
          requestedSid ||
          null;

        const targetNumber =
          meta.target_number ||
          respData.to ||
          (typeof bodyObj.to === 'string' && bodyObj.to.trim()) ||
          (typeof bodyObj.target_number === 'string' && bodyObj.target_number.trim()) ||
          null;

        let recipientCount = Number(meta.recipient_count || 0);
        if (!recipientCount) {
          if (Number.isFinite(Number(respData.queuedCount))) {
            recipientCount = Number(respData.queuedCount);
          } else if (Array.isArray(bodyObj.recipients)) {
            recipientCount = bodyObj.recipients.length;
          } else if (targetNumber) {
            recipientCount = 1;
          }
        }

        const { messageType, contentPreview } = inferMessageTypeAndPreview(endpointKind, bodyObj, meta);
        const outcome = resolveOutcomeStatus(httpStatus, capturedBody, meta);
        const errorMessage =
          meta.error_message ||
          (httpStatus >= 400 ? (capturedBody?.error ? String(capturedBody.error) : `HTTP ${httpStatus}`) : null);

        const logIdsFromResp = Array.isArray(respData.jobs)
          ? respData.jobs.map((j) => Number(j?.logId)).filter((n) => Number.isInteger(n) && n > 0)
          : [];
        const logIds = Array.isArray(meta.log_ids) && meta.log_ids.length > 0 ? meta.log_ids : logIdsFromResp;
        const logId = meta.log_id || respData.logId || logIds[0] || null;
        const jobId = meta.job_id || respData.jobId || null;

        const created = db.createApiSendLog({
          request_id: req.correlationId || req.get('X-Request-Id') || null,
          endpoint: `${req.method} ${cleanPath}`,
          method: req.method,
          session_id: resolvedSessionId,
          key_type: keyMeta.keyType,
          api_key_id: keyMeta.apiKeyId,
          api_key_name: keyMeta.apiKeyName,
          key_prefix: keyMeta.keyPrefix,
          key_fingerprint: keyMeta.keyFingerprint,
          auth_channel: keyMeta.authChannel,
          actor: keyMeta.actor,
          ip_address: normalizeClientIp(req.ip || req.socket?.remoteAddress || ''),
          user_agent: req.get('User-Agent') || null,
          target_number: targetNumber,
          recipient_count: recipientCount,
          message_type: messageType,
          content_preview: contentPreview,
          http_status: httpStatus,
          outcome,
          error_message: errorMessage,
          log_id: logId,
          job_id: jobId,
          log_ids: logIds,
          duration_ms: durationMs,
        });

        if (created) {
          const emitFn = typeof getEmitFn === 'function' ? getEmitFn() : null;
          if (typeof emitFn === 'function') {
            emitFn(
              'api:send_logged',
              created,
              created.session_id ? { scope: 'session', sessionId: created.session_id } : { scope: 'master' }
            );
          } else {
            RealtimeBus.emitRealtime(
              'api:send_logged',
              created,
              created.session_id ? { scope: 'session', sessionId: created.session_id } : { scope: 'master' }
            );
          }
        }
      } catch {
        // Non-fatal: request telemetry must never interrupt HTTP completion.
      }
    });

    return next();
  };
}

module.exports = {
  createApiSendLoggerMiddleware,
};
