'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const BackupService = require('../services/BackupService');
const { sanitizeFilename } = require('../utils/mediaStore');

const HEADER_END = Buffer.from('\r\n\r\n');
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 16 * 1024;
const MAX_FIELD_COUNT = 12;

function extractBoundary(contentType) {
  const raw = String(contentType || '');
  if (!/^multipart\/form-data\b/i.test(raw)) return '';
  const match = raw.match(/;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i);
  return match ? String(match[1] || match[2] || '').trim() : '';
}

function parsePartHeaders(headerText) {
  const lines = String(headerText || '').split(/\r\n/);
  const headers = {};
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    headers[key] = line.slice(colonIdx + 1).trim();
  }
  const disp = headers['content-disposition'] || '';
  const nameMatch = disp.match(/\bname="([^"]*)"/i);
  const fileMatch = disp.match(/\bfilename="([^"]*)"/i);
  return {
    name: nameMatch ? nameMatch[1] : '',
    filename: fileMatch ? fileMatch[1] : null,
    contentType: headers['content-type'] || '',
  };
}

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function streamBackupUpload(options = {}) {
  const preferredFieldName = String(options.fieldName || 'file');

  return async function backupMultipartMiddleware(req, res, next) {
    const boundary = extractBoundary(req.headers['content-type']);
    if (!boundary) {
      return res.status(400).json({
        success: false,
        error: 'Content-Type harus multipart/form-data dengan boundary yang valid',
      });
    }

    const maxFileBytes =
      Number(options.maxFileBytes) > 0
        ? Number(options.maxFileBytes)
        : BackupService.resolveMaxImportBytes();
    const timeoutMs =
      Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : Math.max(5000, Number(process.env.BACKUP_UPLOAD_TIMEOUT_MS || 120000) || 120000);

    let stagingRoot;
    let stagedDir;
    try {
      stagingRoot = BackupService.resolveStagingRootDir();
      const folderId = crypto.randomBytes(12).toString('hex');
      stagedDir = BackupService._ensureSafeChildPath(stagingRoot, path.join(stagingRoot, `up-${folderId}`));
      await fs.promises.mkdir(stagedDir, { recursive: true });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message || 'Gagal menyiapkan direktori staging' });
    }

    const uploadedFilePath = BackupService._ensureSafeChildPath(stagedDir, path.join(stagedDir, 'upload.part'));

    const firstDelimiter = Buffer.from(`--${boundary}`, 'latin1');
    const nextDelimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
    const holdbackLen = nextDelimiter.length - 1;

    let state = 'PREAMBLE';
    let buffer = Buffer.alloc(0);
    let currentPart = null;
    let fileHandle = null;
    let fileHash = null;
    let fileBytes = 0;
    let fileCaptured = false;
    let originalFilename = 'backup.db';
    let fieldCount = 0;
    let currentFieldChunks = [];
    let currentFieldBytes = 0;
    const fields = {};
    let timedOut = false;

    const closeFileHandleSafe = async () => {
      if (fileHandle) {
        const fh = fileHandle;
        fileHandle = null;
        await fh.close().catch(() => {});
      }
    };

    const cleanupStaging = async () => {
      await closeFileHandleSafe();
      await fs.promises.rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    };

    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(createHttpError(408, 'Unggahan backup melebihi batas waktu'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      if (typeof req.setTimeout === 'function') {
        req.setTimeout(timeoutMs);
      }

      const flushBodyBytes = async (slice) => {
        if (!slice || slice.length === 0 || !currentPart) return;
        if (currentPart.isTargetFile) {
          fileBytes += slice.length;
          if (fileBytes > maxFileBytes) {
            throw createHttpError(413, `Ukuran file melebihi batas maksimum (${Math.round(maxFileBytes / (1024 * 1024))} MB)`);
          }
          fileHash.update(slice);
          await fileHandle.write(slice);
        } else if (!currentPart.ignore) {
          currentFieldBytes += slice.length;
          if (currentFieldBytes > MAX_FIELD_BYTES) {
            throw createHttpError(400, 'Ukuran field metadata upload terlalu besar');
          }
          currentFieldChunks.push(slice);
        }
      };

      const finishCurrentPart = async () => {
        if (!currentPart) return;
        if (currentPart.isTargetFile) {
          await closeFileHandleSafe();
        } else if (!currentPart.ignore && currentPart.name) {
          fields[currentPart.name] = Buffer.concat(currentFieldChunks).toString('utf8');
        }
        currentPart = null;
        currentFieldChunks = [];
        currentFieldBytes = 0;
      };

      for await (const rawChunk of req) {
        if (timedOut) {
          throw createHttpError(408, 'Unggahan backup melebihi batas waktu');
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;

        let progressed = true;
        while (progressed && state !== 'DONE') {
          progressed = false;

          if (state === 'PREAMBLE') {
            const idx = buffer.indexOf(firstDelimiter);
            if (idx !== -1) {
              buffer = buffer.subarray(idx + firstDelimiter.length);
              state = 'AFTER_BOUNDARY';
              progressed = true;
            } else if (buffer.length > firstDelimiter.length) {
              buffer = buffer.subarray(buffer.length - firstDelimiter.length);
            }
            continue;
          }

          if (state === 'AFTER_BOUNDARY') {
            if (buffer.length >= 2) {
              if (buffer[0] === 0x2d && buffer[1] === 0x2d) {
                state = 'DONE';
                buffer = Buffer.alloc(0);
              } else if (buffer[0] === 0x0d && buffer[1] === 0x0a) {
                buffer = buffer.subarray(2);
                state = 'HEADERS';
                progressed = true;
              } else {
                throw createHttpError(400, 'Format delimiter multipart tidak valid');
              }
            }
            continue;
          }

          if (state === 'HEADERS') {
            const headerEndIdx = buffer.indexOf(HEADER_END);
            if (headerEndIdx === -1) {
              if (buffer.length > MAX_HEADER_BYTES) {
                throw createHttpError(400, 'Header part multipart melebihi batas aman');
              }
              continue;
            }
            const headerText = buffer.subarray(0, headerEndIdx).toString('utf8');
            buffer = buffer.subarray(headerEndIdx + HEADER_END.length);
            const meta = parsePartHeaders(headerText);
            const isFilePart = meta.filename !== null;

            if (isFilePart) {
              if (!fileCaptured) {
                fileCaptured = true;
                originalFilename = sanitizeFilename(path.basename(meta.filename || 'backup.db'), 'backup.db');
                fileHandle = await fs.promises.open(uploadedFilePath, 'wx');
                fileHash = crypto.createHash('sha256');
                currentPart = { ...meta, isTargetFile: true, ignore: false };
              } else {
                throw createHttpError(400, 'Hanya satu file backup yang diizinkan per permintaan');
              }
            } else {
              fieldCount += 1;
              if (fieldCount > MAX_FIELD_COUNT) {
                throw createHttpError(400, 'Terlalu banyak field form pada permintaan upload');
              }
              currentFieldChunks = [];
              currentFieldBytes = 0;
              currentPart = { ...meta, isTargetFile: false, ignore: false };
            }
            state = 'BODY';
            progressed = true;
            continue;
          }

          if (state === 'BODY') {
            const delimIdx = buffer.indexOf(nextDelimiter);
            if (delimIdx !== -1) {
              const partTail = buffer.subarray(0, delimIdx);
              await flushBodyBytes(partTail);
              await finishCurrentPart();
              buffer = buffer.subarray(delimIdx + nextDelimiter.length);
              state = 'AFTER_BOUNDARY';
              progressed = true;
            } else if (buffer.length > holdbackLen) {
              const emitLen = buffer.length - holdbackLen;
              const emitSlice = buffer.subarray(0, emitLen);
              buffer = buffer.subarray(emitLen);
              await flushBodyBytes(emitSlice);
            }
          }
        }
      }

      await closeFileHandleSafe();

      if (state !== 'DONE') {
        throw createHttpError(400, 'Stream multipart/form-data terputus sebelum akhir permintaan');
      }

      if (!fileCaptured || fileBytes <= 0 || !fileHash) {
        throw createHttpError(400, 'File backup wajib diunggah dan tidak boleh kosong');
      }

      req.backupUpload = {
        stagedDir,
        filePath: uploadedFilePath,
        originalFilename,
        sizeBytes: fileBytes,
        sha256: fileHash.digest('hex'),
        fields,
        cleanup: cleanupStaging,
      };
      req.body = fields;
      return next();
    } catch (err) {
      await cleanupStaging();
      const statusCode = timedOut ? 408 : err?.statusCode || 400;
      if (!res.headersSent) {
        if (statusCode === 413 || statusCode === 408) {
          res.setHeader('Connection', 'close');
        }
        return res.status(statusCode).json({
          success: false,
          error: err?.message || 'Gagal menguraikan file upload backup',
        });
      }
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = {
  streamBackupUpload,
  extractBoundary,
};
