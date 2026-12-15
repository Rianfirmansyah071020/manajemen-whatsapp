const express = require('express');
const db = require('../config/db');
const messageController = require('../controllers/messageController');
const {
  authenticate,
  authorizeSessionParam,
  isAdminOrMaster,
  hasMinSessionPermission,
  requireScope,
  createApiRateLimiter,
} = require('../middlewares/authMiddleware');

const router = express.Router();
const sendRateLimiter = createApiRateLimiter({ scope: 'messages-send' });
const retryRateLimiter = createApiRateLimiter({ scope: 'messages-retry', maxRequests: 40 });
const exportRateLimiter = createApiRateLimiter({ scope: 'messages-export', maxRequests: 25 });
const canSendMessages = requireScope('messages:send');
const canReadMessages = requireScope(['messages:read', 'messages:send']);

router.use(authenticate);

const sendAgentAccess = authorizeSessionParam('session_id', { minPermission: 'agent' });
const sendOperatorAccess = authorizeSessionParam('session_id', { minPermission: 'operator' });

function requireAgentCapableActor(req, res, next) {
  if (!req.auth) return res.status(401).json({ success: false, error: 'Unauthorized' });
  if (isAdminOrMaster(req.auth) || (req.auth.type === 'apikey' && req.auth.role === 'session')) {
    return next();
  }
  if (req.auth.userId) {
    const userSessions = db.getSessionsForUser(req.auth.userId);
    const hasAgentOrAbove = userSessions.some((s) => hasMinSessionPermission(s.my_permission || s.permission, 'agent'));
    if (!hasAgentOrAbove) {
      return res.status(403).json({
        success: false,
        error: 'Peran akses Anda tidak memiliki izin agent pada sesi mana pun',
      });
    }
  }
  return next();
}

router.post('/send', canSendMessages, sendAgentAccess, sendRateLimiter, messageController.sendMessage);
router.post('/send-bulk', canSendMessages, sendOperatorAccess, sendRateLimiter, messageController.sendBulkMessages);
router.post('/react', canSendMessages, sendAgentAccess, sendRateLimiter, messageController.reactMessage);
router.post('/revoke', canSendMessages, sendAgentAccess, sendRateLimiter, messageController.revokeMessage);
router.post('/edit', canSendMessages, sendAgentAccess, sendRateLimiter, messageController.editMessage);
router.post('/forward', canSendMessages, sendAgentAccess, sendRateLimiter, messageController.forwardMessage);
router.post('/check-numbers', canReadMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.checkNumbersRegistered);
router.post('/probe-media-url', canSendMessages, sendAgentAccess, requireAgentCapableActor, sendRateLimiter, messageController.probeMediaUrl);
router.get('/logs', canReadMessages, authorizeSessionParam('session_id'), messageController.getMessageLogs);
router.get('/logs/grouped', canReadMessages, authorizeSessionParam('session_id'), messageController.getGroupedMessageLogs);
router.get('/logs/peer-thread', canReadMessages, authorizeSessionParam('session_id'), messageController.getGroupedPeerThread);
router.get('/logs/export', canReadMessages, authorizeSessionParam('session_id'), exportRateLimiter, messageController.exportMessageLogsCsv);
router.post('/logs/delete-bulk', canSendMessages, retryRateLimiter, messageController.deleteBulkMessageLogs);
router.post('/logs/delete-peer', canSendMessages, retryRateLimiter, messageController.deletePeerHistory);
router.post('/logs/delete-filtered', canSendMessages, retryRateLimiter, messageController.deleteFilteredHistory);
router.delete('/logs/:logId', canSendMessages, retryRateLimiter, messageController.deleteMessageLog);
router.get('/api-logs/export', canReadMessages, authorizeSessionParam('session_id'), exportRateLimiter, messageController.exportApiSendLogsCsv);
router.get('/api-logs/:logId', canReadMessages, messageController.getApiSendLogDetail);
router.get('/api-logs', canReadMessages, authorizeSessionParam('session_id'), messageController.getApiSendLogs);
router.get('/analytics', canReadMessages, authorizeSessionParam('session_id'), messageController.getAnalytics);
router.get('/analytics/export', canReadMessages, authorizeSessionParam('session_id'), exportRateLimiter, messageController.exportAnalyticsCsvJson);
router.get('/media/:logId', canReadMessages, messageController.getMessageMedia);
router.post('/retry/:logId', canSendMessages, retryRateLimiter, messageController.retryMessage);
router.post('/logs/:logId/cancel', canSendMessages, retryRateLimiter, messageController.cancelQueuedLog);
router.post('/retry-bulk', canSendMessages, retryRateLimiter, messageController.retryBulkMessages);
router.post('/retry-filtered', canSendMessages, retryRateLimiter, messageController.retryFilteredMessages);
router.get('/conversations', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversations);
router.get('/inbox/agents', canReadMessages, authorizeSessionParam('session_id'), messageController.getInboxAgents);
router.get('/conversations/:peer/meta', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversationMeta);
router.patch('/conversations/:peer/meta', canSendMessages, sendAgentAccess, messageController.updateConversationMeta);
router.get('/conversations/:peer/notes', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversationNotes);
router.post('/conversations/:peer/notes', canSendMessages, sendAgentAccess, messageController.addConversationNote);
router.post('/conversations/:peer/archive', canSendMessages, sendAgentAccess, messageController.archiveConversation);
router.post('/conversations/:peer/mute', canSendMessages, sendAgentAccess, messageController.muteConversation);
router.post('/conversations/:peer/handoff', canSendMessages, sendAgentAccess, messageController.toggleConversationHandoff);
router.delete('/notes/:noteId', canSendMessages, messageController.deleteConversationNote);
router.post('/star', canSendMessages, messageController.starMessage);
router.get('/conversations/:peer', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversationThread);
router.post('/inbox/read', canSendMessages, sendAgentAccess, messageController.markInboxRead);
router.get('/inbox/unread', canReadMessages, messageController.getUnreadSummary);
router.get('/queues', canReadMessages, authorizeSessionParam('session_id'), messageController.getQueueStats);
router.get('/queues/:sessionId/jobs', canReadMessages, authorizeSessionParam('sessionId'), messageController.getSessionQueueJobs);
router.post('/queues/:sessionId/pause', canSendMessages, authorizeSessionParam('sessionId', { minPermission: 'operator' }), messageController.pauseQueue);
router.post('/queues/:sessionId/resume', canSendMessages, authorizeSessionParam('sessionId', { minPermission: 'operator' }), messageController.resumeQueue);
router.post('/queues/:sessionId/drain', canSendMessages, authorizeSessionParam('sessionId', { requireOwner: true }), messageController.drainQueue);

module.exports = router;
