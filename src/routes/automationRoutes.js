const express = require('express');
const automationController = require('../controllers/automationController');
const { authenticate, requireScope, createApiRateLimiter } = require('../middlewares/authMiddleware');

const router = express.Router();
const mutationLimiter = createApiRateLimiter({ scope: 'automation-mutate', maxRequests: 60 });
const canReadAutomation = requireScope(['automation:read', 'automation:write', 'messages:read', 'sessions:read']);
const canWriteAutomation = requireScope('automation:write');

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
router.patch('/auto-replies/:id', canWriteAutomation, automationController.updateAutoReply);
router.delete('/auto-replies/:id', canWriteAutomation, automationController.deleteAutoReply);

router.get('/schedules', canReadAutomation, automationController.listSchedules);
router.post('/schedules', canWriteAutomation, mutationLimiter, automationController.createSchedule);
router.put('/schedules/:id', canWriteAutomation, mutationLimiter, automationController.updateSchedule);
router.post('/schedules/:id/cancel', canWriteAutomation, automationController.cancelSchedule);
router.delete('/schedules/:id', canWriteAutomation, automationController.deleteSchedule);

router.get('/campaigns', canReadAutomation, automationController.listCampaigns);
router.post('/campaigns', canWriteAutomation, mutationLimiter, automationController.createCampaign);
router.get('/campaigns/:id', canReadAutomation, automationController.getCampaign);
router.put('/campaigns/:id', canWriteAutomation, mutationLimiter, automationController.updateCampaign);
router.get('/campaigns/:id/runs', canReadAutomation, automationController.getCampaignRuns);
router.post('/campaigns/:id/pause', canWriteAutomation, automationController.pauseCampaign);
router.post('/campaigns/:id/resume', canWriteAutomation, automationController.resumeCampaign);
router.post('/campaigns/:id/cancel', canWriteAutomation, automationController.cancelCampaign);
router.post('/campaigns/:id/clone', canWriteAutomation, automationController.cloneCampaign);
router.delete('/campaigns/:id', canWriteAutomation, automationController.deleteCampaign);

module.exports = router;
