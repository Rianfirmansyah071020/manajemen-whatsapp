const express = require('express');
const groupController = require('../controllers/groupController');
const { requireScope, authorizeSessionParam } = require('../middlewares/authMiddleware');

const router = express.Router({ mergeParams: true });
const canReadSessions = requireScope(['sessions:read', 'sessions:write']);
const canWriteSessions = requireScope('sessions:write');
const requireSessionOwner = authorizeSessionParam('sessionId', { requireOwner: true });

router.post('/', canWriteSessions, requireSessionOwner, groupController.createGroup);
router.get('/:groupId/detail', canReadSessions, authorizeSessionParam('sessionId'), groupController.getGroupDetail);
router.patch('/:groupId', canWriteSessions, requireSessionOwner, groupController.updateGroup);
router.post('/:groupId/participants', canWriteSessions, requireSessionOwner, groupController.modifyParticipants);
router.post('/:groupId/invite/revoke', canWriteSessions, requireSessionOwner, groupController.revokeInvite);
router.get('/:groupId/requests', canReadSessions, authorizeSessionParam('sessionId'), groupController.listRequests);
router.post('/:groupId/requests/resolve', canWriteSessions, requireSessionOwner, groupController.resolveRequests);
router.post('/:groupId/leave', canWriteSessions, requireSessionOwner, groupController.leaveGroup);

module.exports = router;
