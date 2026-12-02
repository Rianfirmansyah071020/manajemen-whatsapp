const express = require('express');
const userController = require('../controllers/userController');
const { authenticate, requireAdmin, requireScope } = require('../middlewares/authMiddleware');

const router = express.Router();

router.use(authenticate, requireAdmin, requireScope(['admin:users', '*']));

router.get('/', userController.listUsers);
router.post('/', userController.createUser);
router.patch('/:userId', userController.updateUser);
router.delete('/:userId', userController.deleteUser);
router.put('/:userId/sessions', userController.updateUserSessions);
router.post('/:userId/unlock', userController.unlockUser);

module.exports = router;
