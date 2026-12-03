const express = require('express');
const messageController = require('../controllers/messageController');
const {
  authenticate,
  authorizeSessionParam,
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

router.post('/send', canSendMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.sendMessage);
router.post('/send-bulk', canSendMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.sendBulkMessages);
router.post('/react', canSendMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.reactMessage);
router.post('/revoke', canSendMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.revokeMessage);
router.post('/edit', canSendMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.editMessage);
router.post('/forward', canSendMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.forwardMessage);
router.post('/check-numbers', canReadMessages, authorizeSessionParam('session_id'), sendRateLimiter, messageController.checkNumbersRegistered);
router.get('/logs', canReadMessages, authorizeSessionParam('session_id'), messageController.getMessageLogs);
router.get('/logs/export', canReadMessages, authorizeSessionParam('session_id'), exportRateLimiter, messageController.exportMessageLogsCsv);
router.get('/analytics', canReadMessages, authorizeSessionParam('session_id'), messageController.getAnalytics);
router.get('/media/:logId', canReadMessages, messageController.getMessageMedia);
router.post('/retry/:logId', canSendMessages, retryRateLimiter, messageController.retryMessage);
router.post('/logs/:logId/cancel', canSendMessages, retryRateLimiter, messageController.cancelQueuedLog);
router.post('/retry-bulk', canSendMessages, retryRateLimiter, messageController.retryBulkMessages);
router.get('/conversations', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversations);
router.get('/inbox/agents', canReadMessages, authorizeSessionParam('session_id'), messageController.getInboxAgents);
router.get('/conversations/:peer/meta', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversationMeta);
router.patch('/conversations/:peer/meta', canSendMessages, authorizeSessionParam('session_id'), messageController.updateConversationMeta);
router.get('/conversations/:peer/notes', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversationNotes);
router.post('/conversations/:peer/notes', canSendMessages, authorizeSessionParam('session_id'), messageController.addConversationNote);
router.post('/conversations/:peer/archive', canSendMessages, authorizeSessionParam('session_id'), messageController.archiveConversation);
router.post('/conversations/:peer/mute', canSendMessages, authorizeSessionParam('session_id'), messageController.muteConversation);
router.delete('/notes/:noteId', canSendMessages, messageController.deleteConversationNote);
router.post('/star', canSendMessages, messageController.starMessage);
router.get('/conversations/:peer', canReadMessages, authorizeSessionParam('session_id'), messageController.getConversationThread);
router.post('/inbox/read', canSendMessages, authorizeSessionParam('session_id'), messageController.markInboxRead);
router.get('/inbox/unread', canReadMessages, messageController.getUnreadSummary);
router.get('/queues', canReadMessages, authorizeSessionParam('session_id'), messageController.getQueueStats);
router.get('/queues/:sessionId/jobs', canReadMessages, authorizeSessionParam('sessionId'), messageController.getSessionQueueJobs);
router.post('/queues/:sessionId/pause', canSendMessages, authorizeSessionParam('sessionId'), messageController.pauseQueue);
router.post('/queues/:sessionId/resume', canSendMessages, authorizeSessionParam('sessionId'), messageController.resumeQueue);
router.post('/queues/:sessionId/drain', canSendMessages, authorizeSessionParam('sessionId'), messageController.drainQueue);

module.exports = router;
