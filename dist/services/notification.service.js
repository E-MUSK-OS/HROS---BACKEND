"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.NotificationService = void 0;
const web_push_1 = __importDefault(require("web-push"));
const config_1 = require("../config");
const prisma_1 = require("../database/prisma");
const socket_service_1 = require("./socket.service");
const client_1 = require("@prisma/client");
// Configure Web Push VAPID credentials
if (config_1.config.vapidPublicKey && config_1.config.vapidPrivateKey) {
    try {
        web_push_1.default.setVapidDetails(config_1.config.vapidSubject, config_1.config.vapidPublicKey, config_1.config.vapidPrivateKey);
        console.log('[WebPush] VAPID credentials successfully configured');
    }
    catch (err) {
        console.warn('[WebPush] Failed to set VAPID details:', err.message);
    }
}
class NotificationService {
    /**
     * Helper to check if user preferences permit this notification type
     */
    static shouldNotify(type, preferences) {
        if (!preferences || typeof preferences !== 'object')
            return true;
        // Direct mapping to user preference switches
        switch (type) {
            case client_1.NotificationType.TASK_ASSIGNED:
            case client_1.NotificationType.TASK_REASSIGNED:
            case client_1.NotificationType.TASK_STATUS_CHANGED:
            case client_1.NotificationType.DEADLINE_UPCOMING:
            case client_1.NotificationType.TASK_OVERDUE:
                return preferences.taskUpdates !== false;
            case client_1.NotificationType.REPORT_SUBMITTED:
            case client_1.NotificationType.REPORT_APPROVED:
            case client_1.NotificationType.REPORT_REJECTED:
            case client_1.NotificationType.REPORT_CHANGES_REQUESTED:
                return preferences.reportUpdates !== false;
            case client_1.NotificationType.ANNOUNCEMENT:
                return preferences.announcements !== false;
            case client_1.NotificationType.CHAT_MESSAGE:
                return preferences.chatMessages !== false;
            case client_1.NotificationType.SYSTEM_ALERT:
            case client_1.NotificationType.SECURITY_ALERT:
            case client_1.NotificationType.USER_REGISTRATION:
            case client_1.NotificationType.USER_APPROVED:
                return preferences.systemAlerts !== false;
            case client_1.NotificationType.CALENDAR_REMINDER:
            case client_1.NotificationType.LEAVE_REQUEST:
            case client_1.NotificationType.LEAVE_APPROVED:
            case client_1.NotificationType.LEAVE_REJECTED:
                return true;
            default:
                return true;
        }
    }
    /**
     * Send Web Push notification to all active devices registered for a user
     */
    static async sendPushToUser(userId, payload) {
        try {
            const subscriptions = await prisma_1.prisma.pushSubscription.findMany({
                where: { userId },
            });
            if (!subscriptions.length)
                return;
            const pushData = JSON.stringify({
                title: payload.title,
                body: payload.body,
                icon: payload.icon || '/icon-192.png',
                badge: payload.badge || '/icon.png',
                tag: payload.tag || 'hros-notification',
                timestamp: Date.now(),
                data: {
                    url: payload.url || '/notifications',
                    ...payload.data,
                },
            });
            const sendPromises = subscriptions.map(async (sub) => {
                try {
                    await web_push_1.default.sendNotification({
                        endpoint: sub.endpoint,
                        keys: {
                            p256dh: sub.p256dh,
                            auth: sub.auth,
                        },
                    }, pushData, {
                        urgency: payload.priority === 'URGENT' ? 'high' : 'normal',
                        TTL: 86400, // 24 hours
                    });
                }
                catch (error) {
                    // If subscription is 404 or 410 (expired/unregistered), safely remove from DB
                    if (error.statusCode === 404 || error.statusCode === 410) {
                        console.log(`[WebPush] Pruning expired subscription for user ${userId} (${sub.endpoint.slice(0, 30)}...)`);
                        await prisma_1.prisma.pushSubscription.delete({
                            where: { id: sub.id },
                        }).catch(() => { });
                    }
                    else {
                        console.warn(`[WebPush Error] Delivery failed to endpoint for user ${userId}:`, error.message);
                    }
                }
            });
            await Promise.allSettled(sendPromises);
        }
        catch (err) {
            console.warn(`[WebPush] Error dispatching push for user ${userId}:`, err.message);
        }
    }
    /**
     * Centralized method to persist a notification, emit real-time WebSocket, and send Web Push
     */
    static async create(params) {
        try {
            // Suppress notifications directed to the actor themselves (except ANNOUNCEMENT which should be delivered across all accounts)
            if (params.actorId && params.actorId === params.userId && params.type !== client_1.NotificationType.ANNOUNCEMENT) {
                return null;
            }
            // Fetch user preferences
            const user = await prisma_1.prisma.user.findUnique({
                where: { id: params.userId },
                select: {
                    id: true,
                    email: true,
                    fullName: true,
                    isSuperAdmin: true,
                    notificationPreferences: true,
                },
            });
            if (!user) {
                console.warn(`[NotificationService] Target user ${params.userId} not found.`);
                return null;
            }
            // Master Admin guard: SuperAdmin should NEVER receive operational reports, tasks, announcements, or leaves
            if (user.isSuperAdmin) {
                const barredTypes = [
                    client_1.NotificationType.REPORT_SUBMITTED,
                    client_1.NotificationType.REPORT_APPROVED,
                    client_1.NotificationType.REPORT_REJECTED,
                    client_1.NotificationType.REPORT_CHANGES_REQUESTED,
                    client_1.NotificationType.TASK_ASSIGNED,
                    client_1.NotificationType.TASK_REASSIGNED,
                    client_1.NotificationType.TASK_STATUS_CHANGED,
                    client_1.NotificationType.DEADLINE_UPCOMING,
                    client_1.NotificationType.TASK_OVERDUE,
                    client_1.NotificationType.LEAVE_REQUEST,
                    client_1.NotificationType.LEAVE_APPROVED,
                    client_1.NotificationType.LEAVE_REJECTED,
                    client_1.NotificationType.ANNOUNCEMENT,
                ];
                if (barredTypes.includes(params.type)) {
                    return null;
                }
            }
            const prefs = user.notificationPreferences;
            const isAllowed = this.shouldNotify(params.type, prefs);
            // Even if muted, URGENT notifications are always delivered
            if (!isAllowed && params.priority !== 'URGENT') {
                return null;
            }
            // 1. Persist notification in database
            const notification = await prisma_1.prisma.notification.create({
                data: {
                    userId: params.userId,
                    title: params.title,
                    message: params.message,
                    type: params.type,
                    link: params.link || null,
                    priority: params.priority || 'NORMAL',
                    metadata: params.metadata || undefined,
                },
            });
            // 2. Fetch updated unread count
            const unreadCount = await prisma_1.prisma.notification.count({
                where: {
                    userId: params.userId,
                    isRead: false,
                    ...(user.isSuperAdmin
                        ? {
                            type: {
                                notIn: [
                                    client_1.NotificationType.ANNOUNCEMENT,
                                    client_1.NotificationType.LEAVE_REQUEST,
                                    client_1.NotificationType.LEAVE_APPROVED,
                                    client_1.NotificationType.LEAVE_REJECTED,
                                    client_1.NotificationType.REPORT_SUBMITTED,
                                    client_1.NotificationType.REPORT_APPROVED,
                                    client_1.NotificationType.REPORT_REJECTED,
                                    client_1.NotificationType.REPORT_CHANGES_REQUESTED,
                                    client_1.NotificationType.TASK_ASSIGNED,
                                    client_1.NotificationType.TASK_REASSIGNED,
                                    client_1.NotificationType.TASK_STATUS_CHANGED,
                                    client_1.NotificationType.DEADLINE_UPCOMING,
                                    client_1.NotificationType.TASK_OVERDUE,
                                ],
                            },
                        }
                        : {}),
                },
            });
            // 3. Emit real-time WebSocket events to user's private channel
            socket_service_1.SocketService.notifyUser(params.userId, 'notification', {
                ...notification,
                unreadCount,
            });
            socket_service_1.SocketService.notifyUser(params.userId, 'unread_count', { unreadCount });
            // 4. Send Web Push Notification if not opted-out
            const pushEnabled = prefs?.pushNotifications !== false;
            if (pushEnabled && !params.skipPush) {
                this.sendPushToUser(params.userId, {
                    title: params.title,
                    body: params.message,
                    url: params.link || '/notifications',
                    priority: params.priority,
                    tag: params.type === client_1.NotificationType.CHAT_MESSAGE && params.metadata?.conversationId
                        ? `chat-${params.metadata.conversationId}`
                        : `hros-${params.type.toLowerCase()}`,
                    data: {
                        notificationId: notification.id,
                        type: params.type,
                        conversationId: params.metadata?.conversationId,
                        messageId: params.metadata?.messageId,
                        senderName: params.metadata?.senderName,
                        senderAvatarUrl: params.metadata?.senderAvatarUrl,
                        apiBaseUrl: `${config_1.config.backendUrl.replace(/\/+$/, '')}/api/v1`,
                        url: params.link || (params.metadata?.conversationId ? `/chat?c=${params.metadata.conversationId}` : '/notifications'),
                        ...params.metadata,
                    },
                }).catch((err) => {
                    console.warn('[NotificationService Push Error]:', err.message);
                });
            }
            return notification;
        }
        catch (error) {
            console.error('[NotificationService Error]: Failed to create notification:', error);
            return null;
        }
    }
    /**
     * Dispatch notification to multiple users simultaneously
     */
    static async notifyMany(userIds, params) {
        const uniqueUserIds = Array.from(new Set(userIds)).filter(Boolean);
        const results = await Promise.allSettled(uniqueUserIds.map((userId) => this.create({ ...params, userId })));
        return results;
    }
    /**
     * Dispatch notification to Super Admins & Company Admins
     */
    static async notifyAdmins(params, companyAdminId) {
        const adminQuery = {
            OR: [{ isSuperAdmin: true }, { role: 'ADMIN' }],
        };
        if (companyAdminId) {
            adminQuery.OR.push({ id: companyAdminId });
        }
        const admins = await prisma_1.prisma.user.findMany({
            where: adminQuery,
            select: { id: true },
        });
        const adminIds = admins.map((a) => a.id);
        return this.notifyMany(adminIds, params);
    }
}
exports.NotificationService = NotificationService;
