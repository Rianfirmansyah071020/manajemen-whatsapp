const express = require('express');
const systemController = require('../controllers/systemController');
const { authenticate, requireAdmin, requireScope, createApiRateLimiter, timingSafeEqualStr } = require('../middlewares/authMiddleware');
const { streamBackupUpload } = require('../middlewares/backupUploadMiddleware');
const AuthService = require('../services/AuthService');

const router = express.Router();
const heavyAdminLimiter = createApiRateLimiter({ scope: 'system-heavy', maxRequests: 15 });
const backupImportLimiter = createApiRateLimiter({ scope: 'system-backup-import', maxRequests: 12 });

function requireCookieCsrfOnImport(req, res, next) {
  const isCookieAuth = Boolean(req.auth?.viaCookie || req.auth?.authChannel === 'cookie_user');
  if (!isCookieAuth) return next();
  const cookies = AuthService.parseCookies(req.headers.cookie);
  const csrfCookie = cookies[AuthService.CSRF_COOKIE_NAME] || '';
  const csrfHeader = req.get('X-CSRF-Token') || '';
  if (!csrfCookie || !csrfHeader || !timingSafeEqualStr(csrfCookie, csrfHeader)) {
    return res.status(403).json({
      success: false,
      error: 'Token CSRF wajib disertakan dan cocok untuk operasi impor database',
    });
  }
  return next();
}

router.use(authenticate, requireAdmin, requireScope(['admin:system', '*']));

router.get('/metrics', systemController.getMetrics);
router.get('/settings', systemController.getSettings);
router.put('/settings', systemController.updateSettings);
router.get('/tls-hosts', systemController.getTlsHostsOverview);
router.post('/tls-hosts/probe', heavyAdminLimiter, systemController.probeTlsHostCertificate);
router.get('/audit-logs', systemController.getAuditLogs);
router.get('/audit-logs/export', heavyAdminLimiter, systemController.exportAuditLogsCsv);
router.post('/logs/prune', heavyAdminLimiter, systemController.pruneLogs);
router.get('/logs/files', systemController.listGatewayLogFiles);
router.get('/logs/files/:filename', heavyAdminLimiter, systemController.downloadGatewayLogFile);
router.get('/backup', heavyAdminLimiter, systemController.downloadBackup);
router.get('/backups', systemController.listBackups);
router.get('/backups/:id/manifest', systemController.getBackupManifest);
router.get('/backups/:id/download', heavyAdminLimiter, systemController.downloadBackupById);
router.post('/backups/run', heavyAdminLimiter, systemController.runBackupNow);
router.post(
  '/backups/import/prepare',
  requireCookieCsrfOnImport,
  backupImportLimiter,
  streamBackupUpload({ fieldName: 'file' }),
  systemController.prepareBackupImport
);
router.post('/backups/import/commit', requireCookieCsrfOnImport, backupImportLimiter, systemController.commitBackupImport);
router.delete('/backups/import/:prepareToken', requireCookieCsrfOnImport, backupImportLimiter, systemController.cancelBackupImport);
router.post('/backups/restore', heavyAdminLimiter, systemController.restoreBackup);
router.delete('/backups/:id', heavyAdminLimiter, systemController.deleteBackupRecord);
router.post('/database/vacuum', heavyAdminLimiter, systemController.vacuumDatabase);
router.post('/cache/prune', heavyAdminLimiter, systemController.pruneSystemCaches);
router.post('/webhooks/reset-circuits', systemController.resetWebhookCircuits);
router.get('/blocklist', systemController.listGlobalBlocklist);
router.post('/blocklist', systemController.addGlobalBlocklistEntry);
router.delete('/blocklist/:target', systemController.removeGlobalBlocklistEntry);

module.exports = router;
