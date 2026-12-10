const express = require('express');
const systemController = require('../controllers/systemController');
const { authenticate, requireAdmin, requireScope, createApiRateLimiter } = require('../middlewares/authMiddleware');

const router = express.Router();
const heavyAdminLimiter = createApiRateLimiter({ scope: 'system-heavy', maxRequests: 15 });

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
router.get('/backups/:id/download', heavyAdminLimiter, systemController.downloadBackupById);
router.post('/backups/run', heavyAdminLimiter, systemController.runBackupNow);
router.post('/backups/restore', heavyAdminLimiter, systemController.restoreBackup);
router.delete('/backups/:id', heavyAdminLimiter, systemController.deleteBackupRecord);
router.post('/database/vacuum', heavyAdminLimiter, systemController.vacuumDatabase);
router.post('/cache/prune', heavyAdminLimiter, systemController.pruneSystemCaches);
router.post('/webhooks/reset-circuits', systemController.resetWebhookCircuits);
router.get('/blocklist', systemController.listGlobalBlocklist);
router.post('/blocklist', systemController.addGlobalBlocklistEntry);
router.delete('/blocklist/:target', systemController.removeGlobalBlocklistEntry);

module.exports = router;
