const { appendFileLog } = require('./logger');

const INTERNAL_ERR_RE =
  /SQLITE_|ENOENT|EACCES|EPERM|ECONNREFUSED|Protocol error|Evaluation failed|Target closed|Session closed|waiting failed|at .+\(.+:\d+:\d+\)|[A-Z]:\\|\/(?:app|home|usr|var)\//i;

function getSafeErrorMessage(err, fallback = 'Terjadi kesalahan internal server') {
  if (process.env.NODE_ENV === 'production') {
    return fallback;
  }
  return err?.message || fallback;
}

/**
 * Sanitizes domain/4xx client error messages so internal paths, SQLite codes,
 * or browser stack details are not leaked in production while keeping user errors clear.
 */
function sanitizeClientErrorMessage(err, fallback = 'Operasi tidak dapat diselesaikan') {
  const raw = err?.message ? String(err.message).trim() : '';
  if (!raw) return fallback;
  if (process.env.NODE_ENV === 'production' && INTERNAL_ERR_RE.test(raw)) {
    return fallback;
  }
  return raw;
}

function sendServerError(
  res,
  err,
  { status = 500, fallback = 'Terjadi kesalahan internal server', context = '' } = {}
) {
  if (err) {
    try {
      appendFileLog(
        'error',
        `[HTTP ${status}]${context ? ` [${context}]` : ''} ${err.message || String(err)}`
      );
    } catch {
      // Never fail error responses due to logging.
    }
  }
  if (!res || res.headersSent) return undefined;
  return res.status(status).json({
    success: false,
    error: getSafeErrorMessage(err, fallback),
  });
}

module.exports = {
  getSafeErrorMessage,
  sanitizeClientErrorMessage,
  sendServerError,
};
