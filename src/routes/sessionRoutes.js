const express = require('express');
const sessionController = require('../controllers/sessionController');
const contactController = require('../controllers/contactController');
const groupRoutes = require('./groupRoutes');
const {
  authenticate,
  requireAdmin,
  requireScope,
  authorizeSessionParam,
  createApiRateLimiter,
} = require('../middlewares/authMiddleware');

const router = express.Router();
const webhookTestLimiter = createApiRateLimiter({ scope: 'webhook-test', maxRequests: 60 });
const heavySyncLimiter = createApiRateLimiter({ scope: 'session-sync-import', maxRequests: 25 });
const exportLimiter = createApiRateLimiter({ scope: 'contacts-export', maxRequests: 25 });
const sessionLifecycleLimiter = createApiRateLimiter({ scope: 'session-lifecycle', maxRequests: 30 });
const canReadSessions = requireScope(['sessions:read', 'sessions:write']);
const canWriteSessions = requireScope('sessions:write');
const canReadContacts = requireScope(['sessions:read', 'contacts:read', 'contacts:write']);
const canWriteContacts = requireScope('contacts:write');

router.use(authenticate);

router.get('/', canReadSessions, sessionController.listSessions);
router.post('/', canWriteSessions, sessionLifecycleLimiter, sessionController.createSession);

router.get('/:sessionId', canReadSessions, authorizeSessionParam('sessionId'), sessionController.getSession);
router.patch(
  '/:sessionId',
  canWriteSessions,
  authorizeSessionParam('sessionId', { requireOwner: true, disallowSessionApiKey: true }),
  sessionController.updateSession
);
router.post('/:sessionId/start', canWriteSessions, authorizeSessionParam('sessionId'), sessionLifecycleLimiter, sessionController.startSession);
router.post('/:sessionId/stop', canWriteSessions, authorizeSessionParam('sessionId', { requireOwner: true }), sessionLifecycleLimiter, sessionController.stopSession);
router.post('/:sessionId/pairing-code', canWriteSessions, authorizeSessionParam('sessionId', { requireOwner: true }), sessionLifecycleLimiter, sessionController.requestSessionPairingCode);
router.post('/:sessionId/sync-history', canWriteSessions, authorizeSessionParam('sessionId'), heavySyncLimiter, sessionController.syncSessionHistory);
router.get('/:sessionId/device-info', canReadSessions, authorizeSessionParam('sessionId'), sessionController.getSessionDeviceInfo);
router.post('/:sessionId/logout', canWriteSessions, authorizeSessionParam('sessionId', { requireOwner: true }), sessionController.logoutSession);
router.get('/:sessionId/qr', canReadSessions, authorizeSessionParam('sessionId'), sessionController.getSessionQr);
router.get('/:sessionId/groups', canReadSessions, authorizeSessionParam('sessionId'), sessionController.getSessionGroups);
router.post('/:sessionId/groups/sync', canWriteSessions, authorizeSessionParam('sessionId'), heavySyncLimiter, sessionController.syncSessionGroups);
router.delete('/:sessionId/groups', canWriteSessions, authorizeSessionParam('sessionId'), sessionController.bulkDeleteSessionGroups);
router.post('/:sessionId/groups/bulk-delete', canWriteSessions, authorizeSessionParam('sessionId'), sessionController.bulkDeleteSessionGroups);
router.delete('/:sessionId/groups/:groupId', canWriteSessions, authorizeSessionParam('sessionId'), sessionController.deleteSessionGroup);
router.use('/:sessionId/groups', groupRoutes);

router.get('/:sessionId/status', canReadSessions, authorizeSessionParam('sessionId'), sessionController.listSessionStatuses);
router.post('/:sessionId/status', canWriteSessions, authorizeSessionParam('sessionId', { requireOwner: true }), sessionLifecycleLimiter, sessionController.postSessionStatus);
router.delete('/:sessionId/status/:messageId', canWriteSessions, authorizeSessionParam('sessionId', { requireOwner: true }), sessionController.revokeSessionStatus);
router.patch('/:sessionId/wa-profile', canWriteSessions, authorizeSessionParam('sessionId', { requireOwner: true }), sessionController.updateSessionWaProfile);
router.post(
  '/:sessionId/webhook-test',
  canWriteSessions,
  authorizeSessionParam('sessionId', { requireOwner: true, disallowSessionApiKey: true }),
  webhookTestLimiter,
  sessionController.testSessionWebhook
);
router.get(
  '/:sessionId/webhook-logs',
  canReadSessions,
  authorizeSessionParam('sessionId'),
  sessionController.getSessionWebhookLogs
);
router.post(
  '/:sessionId/webhook-logs/:logId/retry',
  canWriteSessions,
  authorizeSessionParam('sessionId', { requireOwner: true }),
  webhookTestLimiter,
  sessionController.retrySessionWebhookLog
);
router.delete(
  '/:sessionId',
  canWriteSessions,
  authorizeSessionParam('sessionId', { requireOwner: true, disallowSessionApiKey: true }),
  sessionController.deleteSession
);

const canManageAccess = requireScope(['admin:users', 'sessions:write', '*']);
router.get('/:sessionId/access', requireAdmin, canManageAccess, sessionController.getSessionAccess);
router.put('/:sessionId/access', requireAdmin, canManageAccess, sessionController.upsertSessionAccess);
router.delete('/:sessionId/access/:userId', requireAdmin, canManageAccess, sessionController.removeSessionAccess);

// Per-session contact & tag isolation routes (RBAC operator/owner/admin/session-key enforced)
router.get('/:sessionId/contacts', canReadContacts, authorizeSessionParam('sessionId'), contactController.listContacts);
router.get('/:sessionId/contacts/profile', canReadContacts, authorizeSessionParam('sessionId'), contactController.getContactProfile);
router.get('/:sessionId/contacts/blocked', canReadContacts, authorizeSessionParam('sessionId'), contactController.listBlockedContacts);
router.get('/:sessionId/contacts/duplicates', canReadContacts, authorizeSessionParam('sessionId'), contactController.getDuplicateContacts);
router.post('/:sessionId/contacts/merge', canWriteContacts, authorizeSessionParam('sessionId'), contactController.mergeDuplicateContacts);
router.post('/:sessionId/contacts/block', canWriteContacts, authorizeSessionParam('sessionId'), contactController.blockOrUnblockContact);
router.get('/:sessionId/contacts/export', canReadContacts, authorizeSessionParam('sessionId'), exportLimiter, contactController.exportContactsCsv);
router.post('/:sessionId/contacts', canWriteContacts, authorizeSessionParam('sessionId'), contactController.createOrUpdateContact);
router.delete('/:sessionId/contacts', canWriteContacts, authorizeSessionParam('sessionId'), contactController.bulkDeleteContacts);
router.post('/:sessionId/contacts/bulk-delete', canWriteContacts, authorizeSessionParam('sessionId'), contactController.bulkDeleteContacts);
router.post('/:sessionId/contacts/bulk-action', canWriteContacts, authorizeSessionParam('sessionId'), contactController.bulkActionContacts);
router.post('/:sessionId/contacts/import-dry-run', canWriteContacts, authorizeSessionParam('sessionId'), contactController.dryRunImportContacts);
router.post('/:sessionId/contacts/import', canWriteContacts, authorizeSessionParam('sessionId'), heavySyncLimiter, contactController.importContacts);
router.post('/:sessionId/contacts/sync', canWriteContacts, authorizeSessionParam('sessionId'), heavySyncLimiter, contactController.syncContactsFromWhatsApp);
router.patch('/:sessionId/contacts/:contactId', canWriteContacts, authorizeSessionParam('sessionId'), contactController.updateContact);
router.delete('/:sessionId/contacts/:contactId', canWriteContacts, authorizeSessionParam('sessionId'), contactController.deleteContact);

router.get('/:sessionId/tags', canReadContacts, authorizeSessionParam('sessionId'), contactController.listTags);
router.post('/:sessionId/tags', canWriteContacts, authorizeSessionParam('sessionId'), contactController.createTag);
router.patch('/:sessionId/tags/:tagId', canWriteContacts, authorizeSessionParam('sessionId'), contactController.updateTag);
router.delete('/:sessionId/tags/:tagId', canWriteContacts, authorizeSessionParam('sessionId'), contactController.deleteTag);

module.exports = router;
