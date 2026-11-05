"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.NotificationController = void 0;
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const config_1 = require("../config");
class NotificationController {
    static getUnreadWhere(userId, isSuperAdmin) {
        const where = { userId, isRead: false };
        if (isSuperAdmin) {
            where.type = {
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
            };
        }
        return where;
    }
    // Get notifications for current user with pagination, category filter & search
    static async listNotifications(req, res, next) {
        try {
            const userId = req.user.userId;
            const isSuperAdmin = !!req.user.isSuperAdmin;
            const unreadOnly = req.query.unread === 'true' || req.query.unreadOnly === 'true';
            const page = Math.max(1, parseInt(req.query.page) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
            const type = req.query.type;
            const search = (req.query.search || '').trim();
            const where = { userId };
            if (unreadOnly)
                where.isRead = false;
            if (type && type !== 'ALL') {
                where.type = type;
            }
            if (search) {
                where.OR = [
                    { title: { contains: search, mode: 'insensitive' } },
                    { message: { contains: search, mode: 'insensitive' } },
                ];
            }
            // Master Admin specific: exclude and purge operational report, task, announcement and leave notifications
            if (isSuperAdmin) {
                // Delete any historical or stray report, task, announcement or leave notifications for Master Admin
                await prisma_1.prisma.notification.deleteMany({
                    where: {
                        userId,
                        type: {
                            in: [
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
                    },
                }).catch(() => { });
                // Exclude them from query results
                if (!where.type) {
                    where.type = {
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
                    };
                }
            }
            // Automatically clean up any seen or read CHAT_MESSAGE notifications for this user
            await prisma_1.prisma.notification.deleteMany({
                where: {
                    userId,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    isRead: true,
                },
            }).catch(() => { });
            // Also clean up any CHAT_MESSAGE notifications whose conversation has already been seen
            const memberships = await prisma_1.prisma.conversationMembership.findMany({
                where: { userId, lastReadAt: { not: null } },
                select: { conversationId: true, lastReadAt: true },
            });
            for (const m of memberships) {
                if (m.lastReadAt) {
                    await prisma_1.prisma.notification.deleteMany({
                        where: {
                            userId,
                            type: client_1.NotificationType.CHAT_MESSAGE,
                            link: { contains: m.conversationId },
                            createdAt: { lte: m.lastReadAt },
                        },
                    }).catch(() => { });
                }
            }
            const unreadWhere = NotificationController.getUnreadWhere(userId, isSuperAdmin);
            const [notifications, total, unreadCount] = await Promise.all([
                prisma_1.prisma.notification.findMany({
                    where,
                    orderBy: { createdAt: 'desc' },
                    skip: (page - 1) * limit,
                    take: limit,
                }),
                prisma_1.prisma.notification.count({ where }),
                prisma_1.prisma.notification.count({ where: unreadWhere }),
            ]);
            res.json({
                success: true,
                data: {
                    notifications,
                    pagination: {
                        total,
                        page,
                        limit,
                        totalPages: Math.ceil(total / limit) || 1,
                    },
                    unreadCount,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Mark single notification as read
    static async markAsRead(req, res, next) {
        try {
            const id = req.params.id;
            const userId = req.user.userId;
            const notif = await prisma_1.prisma.notification.findFirst({
                where: { id, userId },
            });
            if (notif?.type === client_1.NotificationType.CHAT_MESSAGE) {
                // Automatically delete chat message notifications once seen / marked as read
                await prisma_1.prisma.notification.deleteMany({
                    where: { id, userId },
                });
            }
            else {
                await prisma_1.prisma.notification.updateMany({
                    where: { id, userId },
                    data: {
                        isRead: true,
                        readAt: new Date(),
                    },
                });
            }
            // Synchronize announcement read receipt if applicable
            const announcementId = notif?.metadata?.announcementId;
            if (notif?.type === 'ANNOUNCEMENT' && announcementId) {
                await prisma_1.prisma.announcementReadReceipt.upsert({
                    where: {
                        announcementId_userId: {
                            announcementId,
                            userId,
                        },
                    },
                    create: {
                        announcementId,
                        userId,
                    },
                    update: {
                        readAt: new Date(),
                    },
                }).catch(() => { });
            }
            const unreadCount = await prisma_1.prisma.notification.count({
                where: NotificationController.getUnreadWhere(userId, !!req.user.isSuperAdmin),
            });
            // Synchronize real-time unread count
            socket_service_1.SocketService.notifyUser(userId, 'unread_count', { unreadCount });
            res.json({
                success: true,
                data: {
                    message: 'Notification marked as read.',
                    unreadCount,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Mark all notifications as read
    static async markAllAsRead(req, res, next) {
        try {
            const userId = req.user.userId;
            await prisma_1.prisma.notification.updateMany({
                where: { userId, isRead: false },
                data: {
                    isRead: true,
                    readAt: new Date(),
                },
            });
            // Synchronize real-time unread count
            socket_service_1.SocketService.notifyUser(userId, 'unread_count', { unreadCount: 0 });
            res.json({
                success: true,
                data: {
                    message: 'All notifications marked as read.',
                    unreadCount: 0,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Delete single notification
    static async deleteNotification(req, res, next) {
        try {
            const id = req.params.id;
            const userId = req.user.userId;
            await prisma_1.prisma.notification.deleteMany({
                where: { id, userId },
            });
            const unreadCount = await prisma_1.prisma.notification.count({
                where: NotificationController.getUnreadWhere(userId, !!req.user.isSuperAdmin),
            });
            socket_service_1.SocketService.notifyUser(userId, 'unread_count', { unreadCount });
            res.json({
                success: true,
                data: {
                    message: 'Notification removed.',
                    unreadCount,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Clear all read notifications
    static async clearAllRead(req, res, next) {
        try {
            const userId = req.user.userId;
            await prisma_1.prisma.notification.deleteMany({
                where: { userId, isRead: true },
            });
            res.json({
                success: true,
                data: { message: 'All read notifications cleared.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get current user's notification preferences
    static async getPreferences(req, res, next) {
        try {
            const userId = req.user.userId;
            const user = await prisma_1.prisma.user.findUnique({
                where: { id: userId },
                select: { notificationPreferences: true },
            });
            const defaults = {
                pushNotifications: true,
                soundEnabled: true,
                emailNotifications: true,
                taskUpdates: true,
                reportUpdates: true,
                announcements: true,
                chatMessages: true,
                systemAlerts: true,
            };
            const prefs = {
                ...defaults,
                ...(user?.notificationPreferences || {}),
            };
            res.json({
                success: true,
                data: { preferences: prefs },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Update notification preferences
    static async updatePreferences(req, res, next) {
        try {
            const userId = req.user.userId;
            const user = await prisma_1.prisma.user.findUnique({
                where: { id: userId },
                select: { notificationPreferences: true },
            });
            const current = user?.notificationPreferences || {};
            const updated = {
                ...current,
                ...req.body,
            };
            await prisma_1.prisma.user.update({
                where: { id: userId },
                data: { notificationPreferences: updated },
            });
            res.json({
                success: true,
                data: {
                    message: 'Notification preferences updated.',
                    preferences: updated,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get active VAPID Public Key for client subscription
    static async getVapidPublicKey(_req, res, next) {
        try {
            res.json({
                success: true,
                data: {
                    publicKey: config_1.config.vapidPublicKey,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Subscribe browser / device to Web Push
    static async subscribePush(req, res, next) {
        try {
            const userId = req.user.userId;
            const { endpoint, keys, userAgent, deviceType } = req.body;
            if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Invalid push subscription payload. Missing endpoint or keys.' },
                });
                return;
            }
            await prisma_1.prisma.pushSubscription.upsert({
                where: { endpoint },
                create: {
                    userId,
                    endpoint,
                    p256dh: keys.p256dh,
                    auth: keys.auth,
                    userAgent: userAgent || req.headers['user-agent'] || null,
                    deviceType: deviceType || 'desktop',
                },
                update: {
                    userId,
                    p256dh: keys.p256dh,
                    auth: keys.auth,
                    userAgent: userAgent || req.headers['user-agent'] || null,
                    deviceType: deviceType || 'desktop',
                },
            });
            res.json({
                success: true,
                data: { message: 'Device registered for push notifications successfully.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Unsubscribe browser / device from Web Push
    static async unsubscribePush(req, res, next) {
        try {
            const userId = req.user.userId;
            const { endpoint } = req.body;
            if (endpoint) {
                await prisma_1.prisma.pushSubscription.deleteMany({
                    where: { endpoint, userId },
                });
            }
            res.json({
                success: true,
                data: { message: 'Device unregistered from push notifications.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Send an immediate test push notification
    static async sendTestPush(req, res, next) {
        try {
            const userId = req.user.userId;
            await notification_service_1.NotificationService.sendPushToUser(userId, {
                title: 'HROS Notifications Active',
                body: 'Push notifications are successfully configured and active on this device!',
                url: '/notifications',
                tag: 'hros-test-push',
                priority: 'HIGH',
            });
            res.json({
                success: true,
                data: { message: 'Test push notification dispatched.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.NotificationController = NotificationController;
