'use strict';

const express = require('express');
const db = require('../config/db');
const mediaStore = require('../utils/mediaStore');

const JSON_OBJECT_OR_ARRAY_FIELDS = new Set([
  'location',
  'poll',
  'contact',
  'event',
  'template',
  'interactive',
  'session_pool',
  'recipients',
  'mediaItems',
  'media_items',
  'attachments',
  'mentions',
  'groupMentions',
  'variables',
  'contact_ids',
  'variants',
]);

const BOOLEAN_FIELDS = new Set([
  'sendMediaAsDocument',
  'sendMediaAsHd',
  'sendAudioAsVoice',
  'sendMediaAsSticker',
  'sendVideoAsGif',
  'isViewOnce',
  'forceQueue',
  'simulateTyping',
  'compose',
  'ignoreOptOut',
  'respectQuietHours',
  'bypassQuietHours',
  'sendSeen',
  'human_handoff',
  'pause_bot',
]);

const REPEATED_ARRAY_FIELDS = new Set(['recipients', 'mentions', 'groupMentions', 'contact_ids', 'variants']);

const rawMultipartParser = express.raw({
  type: 'multipart/form-data',
  limit: process.env.MEDIA_BODY_LIMIT || '45mb',
});

async function parseMultipartBody(req, res, next) {
  const contentType = String(req.headers['content-type'] || '');
  if (!/^multipart\/form-data\b/i.test(contentType)) {
    return next();
  }

  if (!Buffer.isBuffer(req.body)) {
    return res.status(400).json({
      success: false,
      error: 'Payload multipart/form-data kosong atau tidak valid',
    });
  }

  let formData;
  try {
    formData = await new Response(req.body, {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return res.status(400).json({
      success: false,
      error: 'Format multipart/form-data tidak dapat diuraikan',
    });
  }

  const maxItems = Math.min(20, Math.max(1, Number(process.env.MAX_MEDIA_ITEMS || 10) || 10));
  const parsedBody = {};
  const uploadedFiles = [];

  for (const [key, value] of formData.entries()) {
    if (value && typeof value === 'object' && typeof value.arrayBuffer === 'function') {
      if (uploadedFiles.length >= maxItems) {
        return res.status(400).json({
          success: false,
          error: `Maksimal ${maxItems} file media per pesan`,
        });
      }
      const buf = Buffer.from(await value.arrayBuffer());
      if (buf.length === 0) {
        return res.status(400).json({
          success: false,
          error: `File "${mediaStore.sanitizeFilename(value.name || key)}" kosong`,
        });
      }
      const safeName = mediaStore.sanitizeFilename(value.name || `${key}.bin`, 'attachment.bin');
      const rawType = mediaStore.sanitizeMimeType(value.type, '');
      const inferredFromExt = mediaStore.inferMimeFromFilename(safeName, '');
      const mimetype =
        rawType && rawType !== 'application/octet-stream'
          ? rawType
          : inferredFromExt || rawType || 'application/octet-stream';

      uploadedFiles.push({
        mediaBuffer: buf,
        mimetype,
        filename: safeName,
      });
      continue;
    }

    const strVal = String(value ?? '');
    if (JSON_OBJECT_OR_ARRAY_FIELDS.has(key)) {
      const trimmed = strVal.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsedJson = JSON.parse(trimmed);
          parsedBody[key] = parsedJson;
          continue;
        } catch {
          return res.status(400).json({
            success: false,
            error: `Format JSON pada field "${key}" tidak valid`,
          });
        }
      }
      if (REPEATED_ARRAY_FIELDS.has(key)) {
        const list = Array.isArray(parsedBody[key]) ? parsedBody[key] : [];
        if (key === 'contact_ids') {
          trimmed
            .split(',')
            .map((v) => Number(v.trim()))
            .filter((n) => Number.isInteger(n) && n > 0)
            .forEach((n) => list.push(n));
        } else {
          list.push(trimmed);
        }
        parsedBody[key] = list;
        continue;
      }
    }

    if (BOOLEAN_FIELDS.has(key)) {
      if (strVal.trim() === '') continue;
      parsedBody[key] = db.parseStrictBoolean(strVal, false);
      continue;
    }

    parsedBody[key] = strVal;
  }

  if (uploadedFiles.length > 0) {
    if (uploadedFiles.length === 1) {
      const explicitFieldName = String(
        parsedBody.filename ??
          parsedBody.fileName ??
          parsedBody.file_name ??
          parsedBody.mediaFilename ??
          parsedBody.media_filename ??
          ''
      ).trim();
      if (explicitFieldName) {
        uploadedFiles[0].filename = mediaStore.ensureFilenameExtension(
          explicitFieldName,
          uploadedFiles[0].mimetype,
          'attachment'
        );
        const inferredFromExplicit = mediaStore.inferMimeFromFilename(uploadedFiles[0].filename, '');
        if (
          inferredFromExplicit &&
          (!uploadedFiles[0].mimetype || uploadedFiles[0].mimetype === 'application/octet-stream')
        ) {
          uploadedFiles[0].mimetype = inferredFromExplicit;
        }
      }
    }
    const existingItems = Array.isArray(parsedBody.mediaItems) ? parsedBody.mediaItems : [];
    parsedBody.mediaItems = [...existingItems, ...uploadedFiles];
  }

  req.body = parsedBody;
  return next();
}

function createMultipartMessageMiddleware() {
  return [
    (req, res, next) => {
      const contentType = String(req.headers['content-type'] || '');
      if (!/^multipart\/form-data\b/i.test(contentType)) {
        return next();
      }
      return rawMultipartParser(req, res, (err) => {
        if (err) return next(err);
        return parseMultipartBody(req, res, next);
      });
    },
  ];
}

module.exports = {
  createMultipartMessageMiddleware,
};
