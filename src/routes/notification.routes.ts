import { Router } from 'express';
import { NotificationController } from '../controllers/notification.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';

const router = Router();

// Public VAPID public key
router.get('/push/public-key', NotificationController.getVapidPublicKey);

router.use(requireAuth);

// Notification retrieval & status
router.get('/badges', NotificationController.getBadgeCounts);
router.get('/', NotificationController.listNotifications);
router.patch('/:id/read', NotificationController.markAsRead);
router.post('/read-all', NotificationController.markAllAsRead);
router.delete('/clear-all', NotificationController.clearAllRead);
router.delete('/:id', NotificationController.deleteNotification);

// User notification preferences
router.get('/preferences', NotificationController.getPreferences);
router.put('/preferences', NotificationController.updatePreferences);

// Web Push subscriptions
router.post('/push/subscribe', NotificationController.subscribePush);
router.post('/push/unsubscribe', NotificationController.unsubscribePush);
router.post('/push/test', NotificationController.sendTestPush);

// Admin: Test external mail service delivery
router.post('/mail/test', requireAdmin, NotificationController.sendTestMail);

export default router;
