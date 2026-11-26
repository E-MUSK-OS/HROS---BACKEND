"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const notification_controller_1 = require("../controllers/notification.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const router = (0, express_1.Router)();
// Public VAPID public key
router.get('/push/public-key', notification_controller_1.NotificationController.getVapidPublicKey);
router.use(auth_middleware_1.requireAuth);
// Notification retrieval & status
router.get('/badges', notification_controller_1.NotificationController.getBadgeCounts);
router.get('/', notification_controller_1.NotificationController.listNotifications);
router.patch('/:id/read', notification_controller_1.NotificationController.markAsRead);
router.post('/read-all', notification_controller_1.NotificationController.markAllAsRead);
router.delete('/:id', notification_controller_1.NotificationController.deleteNotification);
router.delete('/clear-all', notification_controller_1.NotificationController.clearAllRead);
// User notification preferences
router.get('/preferences', notification_controller_1.NotificationController.getPreferences);
router.put('/preferences', notification_controller_1.NotificationController.updatePreferences);
// Web Push subscriptions
router.post('/push/subscribe', notification_controller_1.NotificationController.subscribePush);
router.post('/push/unsubscribe', notification_controller_1.NotificationController.unsubscribePush);
router.post('/push/test', notification_controller_1.NotificationController.sendTestPush);
exports.default = router;
