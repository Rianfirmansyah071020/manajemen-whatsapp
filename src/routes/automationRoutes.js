const express = require('express');
const db = require('../config/db');
const automationController = require('../controllers/automationController');
const {
  authenticate,
  isAdminOrMaster,
  hasMinSessionPermission,
  requireScope,
  createApiRateLimiter,
} = require('../middlewares/authMiddleware');

const router = express.Router();
const mutationLimiter = createApiRateLimiter({ scope: 'automation-mutate', maxRequests: 60 });
const canReadAutomation = requireScope(['automation:read', 'automation:write', 'messages:read', 'sessions:read']);
const requireScopeWriteAutomation = requireScope('automation:write');

function canWriteAutomation(req, res, next) {
  return requireScopeWriteAutomation(req, res, () => {
    if (!req.auth || isAdminOrMaster(req.auth)) return next();
    const targetSid = req.body?.session_id ? String(req.body.session_id).trim() : '';
    if (req.auth.type === 'apikey') {
      if (req.auth.sessionId && targetSid && targetSid !== req.auth.sessionId) {
        return res.status(403).json({
          success: false,
          error: 'Session API key tidak diizinkan mengubah aturan otomasi sesi lain',
        });
      }
      return next();
    }
    if (req.auth.userId) {
      const targetSid = req.body?.session_id ? String(req.body.session_id).trim() : '';
      if (targetSid) {
        const perm = db.getUserSessionPermission(req.auth.userId, targetSid);
        if (!hasMinSessionPermission(perm, 'operator')) {
          return res.status(403).json({
            success: false,
            error: 'Peran akses Anda pada sesi ini tidak diizinkan mengubah aturan otomasi',
          });
        }
        return next();
      }
      const userSessions = db.getSessionsForUser(req.auth.userId);
      const hasOp = userSessions.some((s) => hasMinSessionPermission(s.my_permission || s.permission, 'operator'));
      if (!hasOp && !req.auth.canCreateSessions) {
        return res.status(403).json({
          success: false,
          error: 'Peran akses Anda tidak memiliki izin operator pada sesi mana pun',
        });
      }
    }
    return next();
  });
}

router.use(authenticate);

router.get('/templates', canReadAutomation, automationController.listTemplates);
router.post('/templates', canWriteAutomation, automationController.createTemplate);
router.post('/templates/preview', canReadAutomation, automationController.previewTemplateVariations);
router.get('/templates/:id', canReadAutomation, automationController.getTemplate);
router.put('/templates/:id', canWriteAutomation, automationController.updateTemplate);
router.delete('/templates/:id', canWriteAutomation, automationController.deleteTemplate);

router.get('/message-tokens', canReadAutomation, automationController.listMessageTokens);
router.post('/message-tokens/restore-defaults', canWriteAutomation, automationController.restoreDefaultMessageTokens);
router.post('/message-tokens', canWriteAutomation, automationController.createMessageToken);
router.put('/message-tokens/:id', canWriteAutomation, automationController.updateMessageToken);
router.delete('/message-tokens/:id', canWriteAutomation, automationController.deleteMessageToken);

router.get('/auto-replies', canReadAutomation, automationController.listAutoReplies);
router.post('/auto-replies', canWriteAutomation, automationController.createAutoReply);
router.post('/auto-replies/test', canReadAutomation, automationController.testAutoReplyMatch);
router.get('/auto-replies/:id', canReadAutomation, automationController.getAutoReply);
router.patch('/auto-replies/:id', canWriteAutomation, automationController.updateAutoReply);
router.delete('/auto-replies/:id', canWriteAutomation, automationController.deleteAutoReply);

router.get('/flows', canReadAutomation, automationController.listFlows);
router.post('/flows', canWriteAutomation, automationController.createFlow);
router.post('/flows/test', canWriteAutomation, automationController.testChatbotFlow);
router.get('/flows/:id', canReadAutomation, automationController.getFlow);
router.put('/flows/:id', canWriteAutomation, automationController.updateFlow);
router.delete('/flows/:id', canWriteAutomation, automationController.deleteFlow);
router.get('/flows/:id/states', canReadAutomation, automationController.listFlowStates);
router.delete('/flows/:id/states', canWriteAutomation, automationController.clearFlowState);

router.get('/smart-synonyms', canReadAutomation, automationController.listSmartSynonyms);
router.post('/smart-synonyms', canWriteAutomation, automationController.createSmartSynonym);
router.put('/smart-synonyms/:id', canWriteAutomation, automationController.updateSmartSynonym);
router.delete('/smart-synonyms/:id', canWriteAutomation, automationController.deleteSmartSynonym);

router.get('/schedules', canReadAutomation, automationController.listSchedules);
router.post('/schedules', canWriteAutomation, mutationLimiter, automationController.createSchedule);
router.get('/schedules/:id', canReadAutomation, automationController.getSchedule);
router.put('/schedules/:id', canWriteAutomation, mutationLimiter, automationController.updateSchedule);
router.post('/schedules/:id/clone', canWriteAutomation, mutationLimiter, automationController.cloneSchedule);
router.post('/schedules/:id/cancel', canWriteAutomation, automationController.cancelSchedule);
router.delete('/schedules/:id', canWriteAutomation, automationController.deleteSchedule);

router.get('/campaigns', canReadAutomation, automationController.listCampaigns);
router.post('/campaigns', canWriteAutomation, mutationLimiter, automationController.createCampaign);
router.get('/campaigns/:id', canReadAutomation, automationController.getCampaign);
router.put('/campaigns/:id', canWriteAutomation, mutationLimiter, automationController.updateCampaign);
router.get('/campaigns/:id/runs', canReadAutomation, automationController.getCampaignRuns);
router.get('/campaigns/:id/runs/export', canReadAutomation, automationController.exportCampaignRunsCsv);
router.post('/campaigns/:id/pause', canWriteAutomation, automationController.pauseCampaign);
router.post('/campaigns/:id/resume', canWriteAutomation, automationController.resumeCampaign);
router.post('/campaigns/:id/cancel', canWriteAutomation, automationController.cancelCampaign);
router.post('/campaigns/:id/clone', canWriteAutomation, automationController.cloneCampaign);
router.delete('/campaigns/:id', canWriteAutomation, automationController.deleteCampaign);

module.exports = router;
