const zlib = require('node:zlib');

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|xml|csv|svg\+xml)|image\/svg\+xml)/i;

function createGzipMiddleware({ thresholdBytes = 1024 } = {}) {
  return (req, res, next) => {
    if (req.method === 'HEAD') return next();
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!/\bgzip\b/i.test(acceptEncoding)) return next();

    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);
    let gzipStream = null;
    let bypassed = false;
    let ended = false;
    let bufferedChunks = [];
    let bufferedBytes = 0;
    let waitingGzipDrain = false;
    const endCallbacks = [];

    const shouldCompress = () => {
      if (res.headersSent) return false;
      if (res.statusCode === 204 || res.statusCode === 304) return false;
      if (res.getHeader('Content-Encoding')) return false;
      const cacheControl = String(res.getHeader('Cache-Control') || '');
      if (/\bno-transform\b/i.test(cacheControl)) return false;
      const contentType = String(res.getHeader('Content-Type') || '');
      if (!contentType) return true;
      if (/^text\/event-stream\b/i.test(contentType)) return false;
      return COMPRESSIBLE_RE.test(contentType);
    };

    const startPassthrough = () => {
      bypassed = true;
      for (const item of bufferedChunks) {
        originalWrite(item.chunk, item.encoding);
      }
      bufferedChunks = [];
      bufferedBytes = 0;
    };

    const startGzip = () => {
      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', 'gzip');
      const existingVary = String(res.getHeader('Vary') || '').trim();
      if (!existingVary) {
        res.setHeader('Vary', 'Accept-Encoding');
      } else if (!existingVary.split(',').some((v) => v.trim().toLowerCase() === 'accept-encoding')) {
        res.setHeader('Vary', `${existingVary}, Accept-Encoding`);
      }

      gzipStream = zlib.createGzip({ level: zlib.constants.Z_BEST_SPEED });

      gzipStream.on('data', (compressedChunk) => {
        if (res.destroyed) return;
        const ok = originalWrite(compressedChunk);
        if (!ok && gzipStream && !gzipStream.destroyed) {
          gzipStream.pause();
          const drainTarget = res.socket || res;
          drainTarget.once('drain', () => {
            if (gzipStream && !gzipStream.destroyed) gzipStream.resume();
          });
        }
      });

      // Forward zlib Transform backpressure release to res so pipe() resumes reading
      gzipStream.on('drain', () => {
        if (waitingGzipDrain) {
          waitingGzipDrain = false;
          if (!res.destroyed) res.emit('drain');
        }
      });

      gzipStream.on('end', () => {
        if (res.destroyed || res.writableEnded) return;
        originalEnd(() => {
          while (endCallbacks.length > 0) {
            const fn = endCallbacks.shift();
            if (typeof fn === 'function') fn();
          }
        });
      });

      gzipStream.on('error', () => {
        if (!res.destroyed && !res.writableEnded) {
          originalEnd(() => {
            while (endCallbacks.length > 0) {
              const fn = endCallbacks.shift();
              if (typeof fn === 'function') fn();
            }
          });
        } else {
          endCallbacks.length = 0;
        }
      });

      res.once('close', () => {
        if (gzipStream && !gzipStream.destroyed) {
          gzipStream.destroy();
        }
      });

      let writeOk = true;
      for (const item of bufferedChunks) {
        writeOk = gzipStream.write(item.chunk, item.encoding);
      }
      bufferedChunks = [];
      bufferedBytes = 0;
      if (!writeOk) waitingGzipDrain = true;
      return writeOk;
    };

    res.write = (chunk, encoding, cb) => {
      if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      if (bypassed) return originalWrite(chunk, encoding, cb);
      if (gzipStream) {
        const ok = gzipStream.write(chunk, encoding, cb);
        if (!ok) waitingGzipDrain = true;
        return ok;
      }

      if (!shouldCompress()) {
        startPassthrough();
        return originalWrite(chunk, encoding, cb);
      }

      const buf = chunk === undefined || chunk === null
        ? Buffer.alloc(0)
        : (Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding === 'buffer' ? undefined : (encoding || 'utf8')));
      bufferedChunks.push({ chunk: buf, encoding: undefined });
      bufferedBytes += buf.length;

      let ok = true;
      if (bufferedBytes >= thresholdBytes) {
        ok = startGzip();
      }
      if (typeof cb === 'function') cb();
      return ok;
    };

    res.end = (chunk, encoding, cb) => {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
        encoding = undefined;
      } else if (typeof encoding === 'function') {
        cb = encoding;
        encoding = undefined;
      }
      if (ended) {
        if (typeof cb === 'function') cb();
        return res;
      }
      ended = true;

      if (bypassed) return originalEnd(chunk, encoding, cb);
      if (gzipStream) {
        if (typeof cb === 'function') endCallbacks.push(cb);
        if (chunk !== undefined && chunk !== null) gzipStream.end(chunk, encoding);
        else gzipStream.end();
        return res;
      }

      if (chunk !== undefined && chunk !== null) {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk), encoding === 'buffer' ? undefined : (encoding || 'utf8'));
        bufferedChunks.push({ chunk: buf, encoding: undefined });
        bufferedBytes += buf.length;
      }

      if (!shouldCompress() || bufferedBytes < thresholdBytes) {
        bypassed = true;
        if (bufferedBytes === 0) {
          return originalEnd(undefined, undefined, cb);
        }
        const combined = bufferedChunks.length === 1
          ? bufferedChunks[0].chunk
          : Buffer.concat(bufferedChunks.map((x) => x.chunk));
        bufferedChunks = [];
        bufferedBytes = 0;
        return originalEnd(combined, undefined, cb);
      }

      if (typeof cb === 'function') endCallbacks.push(cb);
      startGzip();
      gzipStream.end();
      return res;
    };

    return next();
  };
}

module.exports = { createGzipMiddleware };
