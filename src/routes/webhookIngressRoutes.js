'use strict';

const express = require('express');
const db = require('../config/db');
const SessionManager = require('../services/SessionManager');
const { CloudApiDriver } = require('../services/drivers/CloudApiDriver');
const { timingSafeEqualStr, createApiRateLimiter } = require('../middlewares/authMiddleware');
const { sendServerError } = require('../utils/errorSanitizer');

const router = express.Router();
const cloudDriver = new CloudApiDriver();
const webhookIngressLimiter = createApiRateLimiter({
  scope: 'webhook-ingress',
  maxRequests: Number(process.env.WEBHOOK_INGRESS_RATE_LIMIT_MAX || 300),
  useIpOnly: true,
});

router.use(webhookIngressLimiter);

router.get('/meta-cloud/:sessionId', (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = db.getSessionById(sessionId);
    if (!session || session.driver_type !== 'cloud_api') {
      return res.status(404).json({ success: false, error: 'Sesi Cloud API tidak ditemukan' });
    }

    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const expectedToken = session.driver_config?.cloudVerifyToken || '';

    if (mode === 'subscribe' && expectedToken && timingSafeEqualStr(String(token || ''), expectedToken)) {
      return res.status(200).type('text/plain').send(String(challenge || ''));
    }

    return res.status(403).json({ success: false, error: 'Verifikasi verify_token Meta Cloud API gagal' });
  } catch (err) {
    return sendServerError(res, err);
  }
});

router.post('/meta-cloud/:sessionId', async (req, res) => {
  try {
    const { sessionId } = req.params;
    const session = db.getSessionById(sessionId);
    if (!session || session.driver_type !== 'cloud_api') {
      return res.status(404).json({ success: false, error: 'Sesi Cloud API tidak ditemukan' });
    }

    const appSecret = session.driver_config?.cloudAppSecret || '';
    const allowUnsigned = process.env.ALLOW_UNSIGNED_CLOUD_WEBHOOK === 'true';
    const sigHeader = req.get('X-Hub-Signature-256');
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}), 'utf8');

    if (appSecret) {
      if (!cloudDriver.verifyWebhookSignature(rawBody, sigHeader, appSecret)) {
        return res.status(401).json({ success: false, error: 'Signature X-Hub-Signature-256 tidak valid' });
      }
    } else if (!allowUnsigned) {
      return res.status(401).json({
        success: false,
        error: 'cloudAppSecret belum dikonfigurasi pada sesi untuk memverifikasi webhook',
      });
    }

    const result = await SessionManager.handleCloudApiWebhook(sessionId, req.body);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return sendServerError(res, err);
  }
});

module.exports = router;
