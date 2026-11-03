"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AnnouncementController = void 0;
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
class AnnouncementController {
    // List announcements (Scoped to company + platform-wide Master Admin announcements)
    static async listAnnouncements(req, res, next) {
        try {
            const user = req.user;
            const andConditions = [];
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    andConditions.push({
                        OR: [
                            { authorId: user.userId },
                            { author: { isSuperAdmin: true } },
                        ],
                    });
                }
                else {
                    andConditions.push({ status: client_1.AnnouncementStatus.PUBLISHED });
                    const userRec = await prisma_1.prisma.user.findUnique({
                        where: { id: user.userId },
                        select: { adminId: true },
                    });
                    const adminId = userRec?.adminId;
                    if (adminId) {
                        andConditions.push({
                            OR: [
                                { authorId: adminId },
                                { author: { isSuperAdmin: true } },
                            ],
                        });
                    }
                    else {
                        andConditions.push({ author: { isSuperAdmin: true } });
                    }
                }
            }
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const announcements = await prisma_1.prisma.announcement.findMany({
                where,
                include: {
                    author: {
                        select: { id: true, fullName: true, avatarUrl: true },
                    },
                    reads: {
                        where: { userId: user.userId },
                        select: { readAt: true },
                    },
                    _count: {
                        select: { reads: true },
                    },
                },
                orderBy: [{ priority: 'desc' }, { publishedAt: 'desc' }],
            });
            const formatted = announcements.map((a) => ({
                ...a,
                isReadByMe: a.reads.length > 0,
                readCount: a._count.reads,
            }));
            const unreadCount = formatted.filter((a) => !a.isReadByMe).length;
            res.json({
                success: true,
                data: { announcements: formatted, unreadCount },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Create announcement
    static async createAnnouncement(req, res, next) {
        try {
            const { title, content, priority, scheduledFor } = req.body;
            const isScheduled = !!scheduledFor && new Date(scheduledFor) > new Date();
            const announcement = await prisma_1.prisma.announcement.create({
                data: {
                    title: title.trim(),
                    content: content.trim(),
                    priority: priority || client_1.AnnouncementPriority.NORMAL,
                    status: isScheduled ? client_1.AnnouncementStatus.DRAFT : client_1.AnnouncementStatus.PUBLISHED,
                    scheduledFor: isScheduled ? new Date(scheduledFor) : null,
                    publishedAt: isScheduled ? null : new Date(),
                    authorId: req.user.userId,
                },
                include: {
                    author: { select: { id: true, fullName: true, avatarUrl: true } },
                },
            });
            // If published immediately, broadcast real-time and send push notifications
            if (!isScheduled) {
                socket_service_1.SocketService.broadcastToAll('new_announcement', announcement);
                // Fetch active workspace members (excluding author and excluding Master Admin)
                prisma_1.prisma.user.findMany({
                    where: {
                        status: 'ACTIVE',
                        isApproved: true,
                        isSuperAdmin: false,
                        id: { not: req.user.userId },
                    },
                    select: { id: true },
                }).then((allUsers) => {
                    const recipientIds = allUsers.map((u) => u.id);
                    notification_service_1.NotificationService.notifyMany(recipientIds, {
                        title: `📢 Announcement: ${announcement.title}`,
                        message: announcement.content.slice(0, 150) + (announcement.content.length > 150 ? '...' : ''),
                        type: client_1.NotificationType.ANNOUNCEMENT,
                        link: '/announcements',
                        priority: announcement.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
                        metadata: { announcementId: announcement.id },
                    }).catch((err) => {
                        console.warn('[Announcement Notification Error]:', err.message);
                    });
                }).catch(() => { });
            }
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'ANNOUNCEMENT_CREATED',
                entityType: 'ANNOUNCEMENT',
                entityId: announcement.id,
                metadata: { title: announcement.title, priority: announcement.priority, isScheduled },
                req,
            });
            res.status(201).json({
                success: true,
                data: { announcement },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Mark announcement read by user
    static async markRead(req, res, next) {
        try {
            const id = req.params.id;
            const userId = req.user.userId;
            await prisma_1.prisma.announcementReadReceipt.upsert({
                where: {
                    announcementId_userId: {
                        announcementId: id,
                        userId,
                    },
                },
                create: {
                    announcementId: id,
                    userId,
                },
                update: {
                    readAt: new Date(),
                },
            });
            // Synchronize: mark matching announcement notification as read
            await prisma_1.prisma.notification.updateMany({
                where: {
                    userId,
                    type: client_1.NotificationType.ANNOUNCEMENT,
                    metadata: { path: ['announcementId'], equals: id },
                    isRead: false,
                },
                data: {
                    isRead: true,
                    readAt: new Date(),
                },
            });
            const unreadNotifCount = await prisma_1.prisma.notification.count({
                where: { userId, isRead: false },
            });
            socket_service_1.SocketService.notifyUser(userId, 'unread_count', { unreadCount: unreadNotifCount });
            res.json({
                success: true,
                data: { message: 'Marked announcement as read' },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Delete announcement
    static async deleteAnnouncement(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            // Verify administrator authority
            if (!user.isSuperAdmin && user.role !== client_1.Role.ADMIN) {
                res.status(403).json({
                    success: false,
                    error: 'Only administrators can delete announcements',
                });
                return;
            }
            const announcement = await prisma_1.prisma.announcement.findUnique({
                where: { id },
                include: { author: true },
            });
            if (!announcement) {
                res.status(404).json({
                    success: false,
                    error: 'Announcement not found',
                });
                return;
            }
            await prisma_1.prisma.announcement.delete({
                where: { id },
            });
            // Broadcast real-time deletion event to all connected clients
            socket_service_1.SocketService.broadcastToAll('announcement_deleted', { id });
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'ANNOUNCEMENT_DELETED',
                entityType: 'ANNOUNCEMENT',
                entityId: id,
                metadata: {
                    title: announcement.title,
                    authorId: announcement.authorId,
                    authorName: announcement.author?.fullName,
                },
                req,
            });
            res.json({
                success: true,
                data: { message: 'Announcement deleted successfully', id },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.AnnouncementController = AnnouncementController;
