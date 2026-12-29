import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { AuditService } from '../services/audit.service';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { AnnouncementPriority, AnnouncementStatus, Role, NotificationType } from '@prisma/client';

export class AnnouncementController {
  // List announcements (Scoped to company + platform-wide Master Admin announcements)
  static async listAnnouncements(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const andConditions: any[] = [];

      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { authorId: user.userId },
              { author: { adminId: user.userId } },
              { author: { isSuperAdmin: true } },
            ],
          });
        } else {
          andConditions.push({ status: AnnouncementStatus.PUBLISHED });
          const userRec = await prisma.user.findUnique({
            where: { id: user.userId },
            select: { adminId: true },
          });
          const adminId = userRec?.adminId;
          if (adminId) {
            andConditions.push({
              OR: [
                { authorId: adminId },
                { author: { adminId } },
              ],
            });
          } else {
            andConditions.push({ id: '__none__' });
          }
        }
      }

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const announcements = await prisma.announcement.findMany({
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
    } catch (error) {
      next(error);
    }
  }

  // Admin: Create announcement
  static async createAnnouncement(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { title, content, priority, scheduledFor } = req.body;
      const isScheduled = !!scheduledFor && new Date(scheduledFor) > new Date();

      const announcement = await prisma.announcement.create({
        data: {
          title: title.trim(),
          content: content.trim(),
          priority: priority || AnnouncementPriority.NORMAL,
          status: isScheduled ? AnnouncementStatus.DRAFT : AnnouncementStatus.PUBLISHED,
          scheduledFor: isScheduled ? new Date(scheduledFor) : null,
          publishedAt: isScheduled ? null : new Date(),
          authorId: req.user!.userId,
        },
        include: {
          author: { select: { id: true, fullName: true, avatarUrl: true } },
        },
      });

      // If published immediately, broadcast real-time and send notifications scoped to this workspace
      if (!isScheduled) {
        const authorRec = await prisma.user.findUnique({
          where: { id: req.user!.userId },
          select: { isSuperAdmin: true, role: true, adminId: true },
        });
        const workspaceAdminId = authorRec?.isSuperAdmin
          ? null
          : authorRec?.role === Role.ADMIN
          ? req.user!.userId
          : authorRec?.adminId || null;

        if (authorRec?.isSuperAdmin) {
          SocketService.broadcastToAll('new_announcement', announcement);
        } else if (workspaceAdminId) {
          SocketService.notifyCompany(workspaceAdminId, 'new_announcement', announcement);
        }

        // Fetch active members in this workspace (excluding author and Master Admin)
        const userWhere: any = {
          status: 'ACTIVE',
          isApproved: true,
          isSuperAdmin: false,
          id: { not: req.user!.userId },
        };
        if (!authorRec?.isSuperAdmin) {
          if (workspaceAdminId) {
            userWhere.OR = [{ id: workspaceAdminId }, { adminId: workspaceAdminId }];
          } else {
            userWhere.id = '__none__';
          }
        }

        prisma.user.findMany({
          where: userWhere,
          select: { id: true },
        }).then((allUsers) => {
          const recipientIds = Array.from(new Set(allUsers.map((u) => u.id)));
          if (recipientIds.length === 0) return;

          NotificationService.notifyMany(recipientIds, {
            title: `📢 Announcement: ${announcement.title}`,
            message: announcement.content.slice(0, 150) + (announcement.content.length > 150 ? '...' : ''),
            type: NotificationType.ANNOUNCEMENT,
            link: '/announcements',
            priority: announcement.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
            metadata: { announcementId: announcement.id },
          }).catch((err) => {
            console.warn('[Announcement Notification Error]:', err.message);
          });
        }).catch(() => {});
      }

      await AuditService.log({
        actorId: req.user!.userId,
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
    } catch (error) {
      next(error);
    }
  }

  // Mark announcement read by user
  static async markRead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const userId = req.user!.userId;

      await prisma.announcementReadReceipt.upsert({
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
      await prisma.notification.updateMany({
        where: {
          userId,
          type: NotificationType.ANNOUNCEMENT,
          metadata: { path: ['announcementId'], equals: id },
          isRead: false,
        },
        data: {
          isRead: true,
          readAt: new Date(),
        },
      });

      const unreadNotifCount = await prisma.notification.count({
        where: { userId, isRead: false },
      });
      SocketService.notifyUser(userId, 'unread_count', { unreadCount: unreadNotifCount });

      res.json({
        success: true,
        data: { message: 'Marked announcement as read' },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Delete announcement
  static async deleteAnnouncement(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const user = req.user!;

      // Verify administrator authority
      if (!user.isSuperAdmin && user.role !== Role.ADMIN) {
        res.status(403).json({
          success: false,
          error: 'Only administrators can delete announcements',
        });
        return;
      }

      const announcement = await prisma.announcement.findUnique({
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

      if (
        !user.isSuperAdmin &&
        announcement.authorId !== user.userId &&
        announcement.author?.adminId !== user.userId
      ) {
        res.status(403).json({
          success: false,
          error: 'You do not have permission to delete this announcement',
        });
        return;
      }

      await prisma.announcement.delete({
        where: { id },
      });

      // Remove all notifications associated with this deleted announcement
      await prisma.notification.deleteMany({
        where: {
          type: NotificationType.ANNOUNCEMENT,
          metadata: { path: ['announcementId'], equals: id },
        },
      });

      // Broadcast real-time deletion event scoped to this workspace (or all if Master Admin)
      const workspaceAdminId = announcement.author?.isSuperAdmin
        ? null
        : announcement.author?.role === Role.ADMIN
        ? announcement.authorId
        : announcement.author?.adminId || null;
      if (announcement.author?.isSuperAdmin) {
        SocketService.broadcastToAll('announcement_deleted', { id });
      } else if (workspaceAdminId) {
        SocketService.notifyCompany(workspaceAdminId, 'announcement_deleted', { id });
      }

      await AuditService.log({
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
    } catch (error) {
      next(error);
    }
  }
}
