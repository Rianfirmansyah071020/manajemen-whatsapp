const { appendFileLog } = require('./logger');

function getSafeErrorMessage(err, fallback = 'Terjadi kesalahan internal server') {
  if (process.env.NODE_ENV === 'production') {
    return fallback;
  }
  return err?.message || fallback;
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
  sendServerError,
};
