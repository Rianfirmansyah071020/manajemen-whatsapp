const express = require('express');
const authController = require('../controllers/authController');
const { authenticate, createApiRateLimiter } = require('../middlewares/authMiddleware');

const router = express.Router();
const changePasswordLimiter = createApiRateLimiter({
  scope: 'auth-change-password',
  maxRequests: 15,
  windowMs: 10 * 60 * 1000,
});
const loginIpLimiter = createApiRateLimiter({
  scope: 'auth-login-ip',
  maxRequests: Number(process.env.LOGIN_IP_RATE_LIMIT_MAX || 40),
  windowMs: 5 * 60 * 1000,
  useIpOnly: true,
});
const registerIpLimiter = createApiRateLimiter({
  scope: 'auth-register-ip',
  maxRequests: Number(process.env.REGISTER_IP_RATE_LIMIT_MAX || 25),
  windowMs: 10 * 60 * 1000,
  useIpOnly: true,
});

router.post('/login', loginIpLimiter, authController.login);
router.post('/login-key', loginIpLimiter, authController.loginWithApiKey);
router.post('/2fa/verify-login', loginIpLimiter, authController.verify2faLogin);
router.post('/register', registerIpLimiter, authController.register);
router.post('/logout', authController.logout);
router.post('/logout-all', authenticate, authController.logoutAll);
router.get('/status', authController.status);
router.get('/me', authenticate, authController.me);
router.patch('/profile', authenticate, authController.updateProfile);
router.post('/2fa/setup', authenticate, authController.setup2fa);
router.post('/2fa/enable', authenticate, authController.enable2fa);
router.post('/2fa/disable', authenticate, authController.disable2fa);
router.get('/sessions', authenticate, authController.listAuthSessions);
router.delete('/sessions/:jti', authenticate, authController.revokeAuthSessionById);
router.get('/api-keys', authenticate, authController.listApiKeys);
router.post('/api-keys', authenticate, authController.createApiKey);
router.delete('/api-keys/:keyId', authenticate, authController.revokeApiKey);
router.post('/change-password', authenticate, changePasswordLimiter, authController.changePassword);

module.exports = router;
