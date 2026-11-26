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
            where.type = client_1.NotificationType.USER_REGISTRATION;
        }
        return where;
    }
    // Lightweight single-roundtrip badge counts for Sidebar & TopNav
    static async getBadgeCounts(req, res, next) {
        try {
            const userId = req.user.userId;
            const isSuperAdmin = !!req.user.isSuperAdmin;
            const role = req.user.role;
            const adminId = req.user.adminId;
            const unreadWhere = NotificationController.getUnreadWhere(userId, isSuperAdmin);
            // Build announcement visibility filter matching AnnouncementController.listAnnouncements
            const announcementAnd = [];
            if (!isSuperAdmin) {
                if (role === 'ADMIN') {
                    announcementAnd.push({
                        OR: [{ authorId: userId }, { author: { isSuperAdmin: true } }],
                    });
                }
                else {
                    announcementAnd.push({ status: 'PUBLISHED' });
                    if (adminId) {
                        announcementAnd.push({
                            OR: [{ authorId: adminId }, { author: { isSuperAdmin: true } }],
                        });
                    }
                    else {
                        announcementAnd.push({ author: { isSuperAdmin: true } });
                    }
                }
            }
            announcementAnd.push({ reads: { none: { userId } } });
            const [unreadNotifications, unreadAnnouncements, unreadChatsRaw, pendingApprovals] = await Promise.all([
                prisma_1.prisma.notification.count({ where: unreadWhere }),
                prisma_1.prisma.announcement.count({ where: { AND: announcementAnd } }),
                prisma_1.prisma.$queryRaw `
          SELECT COUNT(*)::int AS total
          FROM "Message" m
          INNER JOIN "ConversationMembership" cm ON cm."conversationId" = m."conversationId"
          WHERE cm."userId" = ${userId}
            AND m."senderId" <> ${userId}
            AND (cm."lastReadAt" IS NULL OR m."createdAt" > cm."lastReadAt")
        `.catch(() => [{ total: 0 }]),
                isSuperAdmin
                    ? prisma_1.prisma.user.count({
                        where: {
                            isApproved: false,
                            status: { not: 'SUSPENDED' },
                        },
                    })
                    : Promise.resolve(0),
            ]);
            const unreadChats = Number(unreadChatsRaw?.[0]?.total || 0);
            res.json({
                success: true,
                data: {
                    unreadNotifications,
                    unreadAnnouncements,
                    unreadChats,
                    pendingApprovals,
                },
            });
        }
        catch (error) {
            next(error);
        }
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
            // Master Admin specific: strictly allow ONLY new registration request notifications and purge all others
            if (isSuperAdmin) {
                // Delete all non-USER_REGISTRATION notifications for Master Admin
                await prisma_1.prisma.notification.deleteMany({
                    where: {
                        userId,
                        type: { not: client_1.NotificationType.USER_REGISTRATION },
                    },
                }).catch(() => { });
                // Exclusively query USER_REGISTRATION
                where.type = client_1.NotificationType.USER_REGISTRATION;
            }
            // Automatically clean up any seen or read CHAT_MESSAGE notifications for this user
            await prisma_1.prisma.notification.deleteMany({
                where: {
                    userId,
                    type: client_1.NotificationType.CHAT_MESSAGE,
                    isRead: true,
                },
            }).catch(() => { });
            // Also clean up any CHAT_MESSAGE notifications whose conversation has already been seen (single batched query)
            const memberships = await prisma_1.prisma.conversationMembership.findMany({
                where: { userId, lastReadAt: { not: null } },
                select: { conversationId: true, lastReadAt: true },
            });
            const seenConditions = memberships
                .filter((m) => m.lastReadAt)
                .map((m) => ({
                link: { contains: m.conversationId },
                createdAt: { lte: m.lastReadAt },
            }));
            if (seenConditions.length > 0) {
                await prisma_1.prisma.notification
                    .deleteMany({
                    where: {
                        userId,
                        type: client_1.NotificationType.CHAT_MESSAGE,
                        OR: seenConditions,
                    },
                })
                    .catch(() => { });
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
