const express = require('express');
const systemController = require('../controllers/systemController');
const { authenticate, requireAdmin, requireScope, createApiRateLimiter } = require('../middlewares/authMiddleware');

const router = express.Router();
const heavyAdminLimiter = createApiRateLimiter({ scope: 'system-heavy', maxRequests: 15 });

router.use(authenticate, requireAdmin, requireScope(['admin:system', '*']));

router.get('/metrics', systemController.getMetrics);
router.get('/settings', systemController.getSettings);
router.put('/settings', systemController.updateSettings);
router.get('/audit-logs', systemController.getAuditLogs);
router.get('/audit-logs/export', heavyAdminLimiter, systemController.exportAuditLogsCsv);
router.post('/logs/prune', heavyAdminLimiter, systemController.pruneLogs);
router.get('/backup', heavyAdminLimiter, systemController.downloadBackup);
router.get('/backups', systemController.listBackups);
router.post('/backups/run', heavyAdminLimiter, systemController.runBackupNow);
router.post('/backups/restore', heavyAdminLimiter, systemController.restoreBackup);
router.get('/blocklist', systemController.listGlobalBlocklist);
router.post('/blocklist', systemController.addGlobalBlocklistEntry);
router.delete('/blocklist/:target', systemController.removeGlobalBlocklistEntry);

module.exports = router;
