import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { NotificationType } from '@prisma/client';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { EmailService } from '../services/email.service';
import { config } from '../config';
import { CalendarController } from './calendar.controller';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';

export class NotificationController {
  private static getUnreadWhere(userId: string, isSuperAdmin: boolean): any {
    const where: any = { userId, isRead: false };
    if (isSuperAdmin) {
      where.type = NotificationType.USER_REGISTRATION;
    }
    return where;
  }

  private static async cleanupSeenChatNotifications(userId: string): Promise<void> {
    await prisma.notification
      .deleteMany({
        where: {
          userId,
          type: NotificationType.CHAT_MESSAGE,
          isRead: true,
        },
      })
      .catch(() => {});

    const memberships = await prisma.conversationMembership.findMany({
      where: { userId, lastReadAt: { not: null } },
      select: { conversationId: true, lastReadAt: true },
    });

    const seenConditions = memberships
      .filter((m) => m.lastReadAt)
      .map((m) => ({
        link: { contains: m.conversationId },
        createdAt: { lte: m.lastReadAt! },
      }));

    if (seenConditions.length > 0) {
      await prisma.notification
        .deleteMany({
          where: {
            userId,
            type: NotificationType.CHAT_MESSAGE,
            OR: seenConditions,
          },
        })
        .catch(() => {});
    }
  }

  // Lightweight single-roundtrip badge counts for Sidebar & TopNav
  static async getBadgeCounts(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const isSuperAdmin = !!req.user!.isSuperAdmin;
      const role = req.user!.role;
      const adminId = (req.user as any).adminId as string | undefined | null;

      await NotificationController.cleanupSeenChatNotifications(userId);
      await CalendarController.triggerDailyNoTimeReminders(userId).catch(() => {});
      const unreadWhere = NotificationController.getUnreadWhere(userId, isSuperAdmin);

      // Build announcement visibility filter matching AnnouncementController.listAnnouncements
      const announcementAnd: any[] = [];
      if (!isSuperAdmin) {
        if (role === 'ADMIN') {
          announcementAnd.push({
            OR: [{ authorId: userId }, { author: { isSuperAdmin: true } }],
          });
        } else {
          announcementAnd.push({ status: 'PUBLISHED' });
          if (adminId) {
            announcementAnd.push({ authorId: adminId });
          } else {
            announcementAnd.push({ id: '__none__' });
          }
        }
      }
      announcementAnd.push({ reads: { none: { userId } } });

      const workspaceId = role === 'ADMIN' ? userId : adminId;
      await ensureTaskBoardSchema();

      const [
        groupedNotifs,
        unreadAnnouncements,
        unreadChatsRaw,
        pendingApprovals,
        activeTodayReminders,
        unreadTaskBoardNotifsRaw,
        unreadTaskBoardReports,
        activeLegacyTasksCount,
        activeTbCardsRaw,
        pendingTbApprovalsRaw,
      ] = await Promise.all([
        prisma.notification.groupBy({
          by: ['type'],
          where: unreadWhere,
          _count: { _all: true },
        }),
        prisma.announcement.count({ where: { AND: announcementAnd } }),
        prisma.$queryRaw<Array<{ total: number }>>`
          SELECT COUNT(*)::int AS total
          FROM "Message" m
          INNER JOIN "ConversationMembership" cm ON cm."conversationId" = m."conversationId"
          WHERE cm."userId" = ${userId}
            AND m."senderId" <> ${userId}
            AND (cm."lastReadAt" IS NULL OR m."createdAt" > cm."lastReadAt")
        `.catch(() => [{ total: 0 }]),
        isSuperAdmin
          ? prisma.user.count({
              where: {
                isApproved: false,
                status: { not: 'SUSPENDED' },
              },
            })
          : Promise.resolve(0),
        CalendarController.countActiveTodayReminders(userId).catch(() => 0),
        isSuperAdmin || !workspaceId
          ? Promise.resolve([{ cnt: 0 }])
          : prisma.$queryRawUnsafe<Array<{ cnt: number }>>(
              `SELECT COUNT(*)::int AS cnt
               FROM "Notification" n
               JOIN "TaskBoardTask" t ON n."link" = ('/task-board/' || t."id")
               WHERE n."userId" = $1
                 AND n."isRead" = false
                 AND t."workspaceId" = $2
                 AND (
                   t."assignerId" = $1
                   OR t."assigneeId" = $1
                   OR EXISTS (
                     SELECT 1 FROM "TaskBoardItem" i
                     WHERE i."taskId" = t."id" AND i."assigneeId" = $1
                   )
                 )`,
              userId,
              workspaceId
            ).catch(() => [{ cnt: 0 }]),
        prisma.notification.count({
          where: {
            userId,
            isRead: false,
            link: { startsWith: '/task-board' },
            type: {
              in: [
                'REPORT_SUBMITTED',
                'REPORT_APPROVED',
                'REPORT_REJECTED',
                'REPORT_CHANGES_REQUESTED',
              ],
            },
          },
        }),
        isSuperAdmin
          ? Promise.resolve(0)
          : prisma.task.count({
              where: {
                status: { notIn: ['COMPLETED', 'CANCELLED'] },
                ...(role === 'ADMIN'
                  ? { OR: [{ creatorId: userId }, { creator: { adminId: userId } }] }
                  : { OR: [{ assigneeId: userId }, { creatorId: userId }] }),
              },
            }),
        isSuperAdmin || !workspaceId
          ? Promise.resolve([{ cnt: 0 }])
          : role === 'ADMIN'
          ? prisma.$queryRawUnsafe<Array<{ cnt: number }>>(
               `SELECT COUNT(*)::int AS cnt FROM (
                 SELECT t."id"
                 FROM "TaskBoardItem" i
                 JOIN "TaskBoardTask" t ON t."id" = i."taskId"
                 WHERE t."workspaceId" = $1
                 GROUP BY t."id", COALESCE(i."assigneeId", t."assigneeId")
                 HAVING BOOL_AND(
                   i."status" = 'COMPLETED'::"TaskBoardStatus"
                   AND (COALESCE(i."assigneeId", t."assigneeId", '') = t."assignerId" OR i."approvedAt" IS NOT NULL)
                 ) = false
               ) sub`,
              workspaceId
            )
          : prisma.$queryRawUnsafe<Array<{ cnt: number }>>(
              `SELECT COUNT(*)::int AS cnt FROM (
                 SELECT t."id"
                 FROM "TaskBoardItem" i
                 JOIN "TaskBoardTask" t ON t."id" = i."taskId"
                 WHERE t."workspaceId" = $1
                   AND (t."assignerId" = $2 OR COALESCE(i."assigneeId", t."assigneeId") = $2)
                 GROUP BY t."id", COALESCE(i."assigneeId", t."assigneeId")
                 HAVING BOOL_AND(
                   i."status" = 'COMPLETED'::"TaskBoardStatus"
                   AND (COALESCE(i."assigneeId", t."assigneeId", '') = t."assignerId" OR i."approvedAt" IS NOT NULL)
                 ) = false
               ) sub`,
              workspaceId,
              userId
            ),
        isSuperAdmin || !workspaceId
          ? Promise.resolve([{ cnt: 0 }])
          : prisma.$queryRawUnsafe<Array<{ cnt: number }>>(
              `SELECT COUNT(*)::int AS cnt
               FROM "TaskBoardItem" i
               JOIN "TaskBoardTask" t ON t."id" = i."taskId"
               WHERE t."workspaceId" = $1
                 AND t."assignerId" = $2
                 AND i."status" IN ('REVIEW'::"TaskBoardStatus", 'COMPLETED'::"TaskBoardStatus")
                 AND i."approvedAt" IS NULL
                 AND COALESCE(i."assigneeId", t."assigneeId", '') <> t."assignerId"`,
              workspaceId,
              userId
            ),
      ]);

      const typeCounts = new Map<string, number>();
      let unreadNotifications = 0;
      for (const row of groupedNotifs) {
        const count = row._count._all;
        typeCounts.set(row.type, count);
        unreadNotifications += count;
      }

      const sumTypes = (types: string[]) => types.reduce((acc, t) => acc + (typeCounts.get(t) || 0), 0);

      const unreadTasks = Number(activeLegacyTasksCount || 0) + Number(activeTbCardsRaw?.[0]?.cnt || 0);
      const pendingTbApprovals = Number(pendingTbApprovalsRaw?.[0]?.cnt || 0);
      const unreadTaskBoardNotifs = Number((unreadTaskBoardNotifsRaw as any)?.[0]?.cnt || 0);
      const unreadTaskBoard = Math.max(unreadTaskBoardNotifs, pendingTbApprovals);
      const rawUnreadReports = sumTypes([
        'REPORT_SUBMITTED',
        'REPORT_APPROVED',
        'REPORT_REJECTED',
        'REPORT_CHANGES_REQUESTED',
      ]);
      const unreadReports = Math.max(0, rawUnreadReports - unreadTaskBoardReports);
      const unreadLeaves = sumTypes(['LEAVE_REQUEST', 'LEAVE_APPROVED', 'LEAVE_REJECTED']);
      const unreadCalendar = activeTodayReminders + sumTypes(['BIRTHDAY']);
      const unreadTeam = sumTypes(['USER_REGISTRATION', 'USER_APPROVED']);
      const unreadChats = Number(unreadChatsRaw?.[0]?.total || 0);

      res.json({
        success: true,
        data: {
          unreadNotifications,
          unreadAnnouncements,
          unreadChats,
          unreadTasks,
          unreadTaskBoard,
          unreadReports,
          unreadLeaves,
          unreadCalendar,
          unreadTeam,
          pendingApprovals,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Get notifications for current user with pagination, category filter & search
  static async listNotifications(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const isSuperAdmin = !!req.user!.isSuperAdmin;
      const unreadOnly = req.query.unread === 'true' || req.query.unreadOnly === 'true';
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20));
      const type = req.query.type as string | undefined;
      const search = (req.query.search as string || '').trim();

      const where: any = { userId };
      if (unreadOnly) where.isRead = false;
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
        await prisma.notification.deleteMany({
          where: {
            userId,
            type: { not: NotificationType.USER_REGISTRATION },
          },
        }).catch(() => {});

        // Exclusively query USER_REGISTRATION
        where.type = NotificationType.USER_REGISTRATION;
      }

      // Automatically clean up any seen or read CHAT_MESSAGE notifications for this user
      await NotificationController.cleanupSeenChatNotifications(userId);

      const unreadWhere = NotificationController.getUnreadWhere(userId, isSuperAdmin);

      const [notifications, total, unreadCount] = await Promise.all([
        prisma.notification.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
        prisma.notification.count({ where }),
        prisma.notification.count({ where: unreadWhere }),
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
    } catch (error) {
      next(error);
    }
  }

  // Mark single notification as read
  static async markAsRead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const userId = req.user!.userId;

      const notif = await prisma.notification.findFirst({
        where: { id, userId },
      });

      if (notif?.type === NotificationType.CHAT_MESSAGE) {
        // Automatically delete chat message notifications once seen / marked as read
        await prisma.notification.deleteMany({
          where: { id, userId },
        });
      } else {
        await prisma.notification.updateMany({
          where: { id, userId },
          data: {
            isRead: true,
            readAt: new Date(),
          },
        });
      }

      // Synchronize announcement read receipt if applicable
      const announcementId = (notif?.metadata as any)?.announcementId;
      if (notif?.type === 'ANNOUNCEMENT' && announcementId) {
        await prisma.announcementReadReceipt.upsert({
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
        }).catch(() => {});
      }

      const unreadCount = await prisma.notification.count({
        where: NotificationController.getUnreadWhere(userId, !!req.user!.isSuperAdmin),
      });

      // Synchronize real-time unread count
      SocketService.notifyUser(userId, 'unread_count', { unreadCount });

      res.json({
        success: true,
        data: {
          message: 'Notification marked as read.',
          unreadCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Mark all notifications (or a specific sidebar category) as read
  static async markAllAsRead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const category = typeof req.body?.category === 'string' ? req.body.category.toLowerCase().trim() : 'all';

      const CATEGORY_TYPE_MAP: Record<string, NotificationType[]> = {
        tasks: [
          NotificationType.TASK_ASSIGNED,
          NotificationType.TASK_REASSIGNED,
          NotificationType.DEADLINE_UPCOMING,
          NotificationType.TASK_OVERDUE,
          NotificationType.TASK_STATUS_CHANGED,
        ],
        task_board: [
          NotificationType.TASK_ASSIGNED,
          NotificationType.TASK_REASSIGNED,
          NotificationType.DEADLINE_UPCOMING,
          NotificationType.TASK_OVERDUE,
          NotificationType.TASK_STATUS_CHANGED,
          NotificationType.REPORT_SUBMITTED,
        ],
        reports: [
          NotificationType.REPORT_SUBMITTED,
          NotificationType.REPORT_APPROVED,
          NotificationType.REPORT_REJECTED,
          NotificationType.REPORT_CHANGES_REQUESTED,
        ],
        leaves: [
          NotificationType.LEAVE_REQUEST,
          NotificationType.LEAVE_APPROVED,
          NotificationType.LEAVE_REJECTED,
        ],
        calendar: [NotificationType.CALENDAR_REMINDER, NotificationType.BIRTHDAY],
        announcements: [NotificationType.ANNOUNCEMENT],
        team: [NotificationType.USER_REGISTRATION, NotificationType.USER_APPROVED],
      };

      const targetTypes = category !== 'all' ? CATEGORY_TYPE_MAP[category] : undefined;

      await prisma.notification.updateMany({
        where: {
          userId,
          isRead: false,
          ...(targetTypes ? { type: { in: targetTypes } } : {}),
          ...(category === 'task_board'
            ? { link: { startsWith: '/task-board' } }
            : category === 'tasks'
            ? { NOT: { link: { startsWith: '/task-board' } } }
            : {}),
        },
        data: {
          isRead: true,
          readAt: new Date(),
        },
      });

      const unreadCount = await prisma.notification.count({
        where: NotificationController.getUnreadWhere(userId, !!req.user!.isSuperAdmin),
      });

      // Synchronize real-time unread count
      SocketService.notifyUser(userId, 'unread_count', { unreadCount });

      res.json({
        success: true,
        data: {
          message: targetTypes ? `Category "${category}" notifications marked as read.` : 'All notifications marked as read.',
          unreadCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Delete single notification
  static async deleteNotification(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const userId = req.user!.userId;

      await prisma.notification.deleteMany({
        where: { id, userId },
      });

      const unreadCount = await prisma.notification.count({
        where: NotificationController.getUnreadWhere(userId, !!req.user!.isSuperAdmin),
      });

      SocketService.notifyUser(userId, 'unread_count', { unreadCount });

      res.json({
        success: true,
        data: {
          message: 'Notification removed.',
          unreadCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Clear all read notifications
  static async clearAllRead(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;

      await prisma.notification.deleteMany({
        where: { userId, isRead: true },
      });

      res.json({
        success: true,
        data: { message: 'All read notifications cleared.' },
      });
    } catch (error) {
      next(error);
    }
  }

  // Get current user's notification preferences
  static async getPreferences(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const user = await prisma.user.findUnique({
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
        ...((user?.notificationPreferences as any) || {}),
      };

      res.json({
        success: true,
        data: { preferences: prefs },
      });
    } catch (error) {
      next(error);
    }
  }

  // Update notification preferences
  static async updatePreferences(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { notificationPreferences: true },
      });

      const current = (user?.notificationPreferences as any) || {};
      const updated = {
        ...current,
        ...req.body,
      };

      await prisma.user.update({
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
    } catch (error) {
      next(error);
    }
  }

  // Get active VAPID Public Key for client subscription
  static async getVapidPublicKey(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      res.json({
        success: true,
        data: {
          publicKey: config.vapidPublicKey,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Subscribe browser / device to Web Push
  static async subscribePush(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { endpoint, keys, userAgent, deviceType } = req.body;

      if (!endpoint || !keys || !keys.p256dh || !keys.auth) {
        res.status(400).json({
          success: false,
          error: { message: 'Invalid push subscription payload. Missing endpoint or keys.' },
        });
        return;
      }

      const origin = (req.headers.origin || '').replace(/\/$/, '');
      const baseUa = userAgent || req.headers['user-agent'] || '';
      const storedUa = origin ? `${baseUa} [origin=${origin}]`.trim() : baseUa || null;

      // If subscribing from a live non-localhost origin, prune stale localhost subscriptions for this user
      if (origin && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
        await prisma.pushSubscription.deleteMany({
          where: {
            userId,
            OR: [
              { userAgent: { contains: '[origin=http://localhost' } },
              { userAgent: { contains: '[origin=http://127.0.0.1' } },
            ],
          },
        }).catch(() => {});
      }

      await prisma.pushSubscription.upsert({
        where: { endpoint },
        create: {
          userId,
          endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          userAgent: storedUa,
          deviceType: deviceType || 'desktop',
        },
        update: {
          userId,
          p256dh: keys.p256dh,
          auth: keys.auth,
          userAgent: storedUa,
          deviceType: deviceType || 'desktop',
        },
      });

      res.json({
        success: true,
        data: { message: 'Device registered for push notifications successfully.' },
      });
    } catch (error) {
      next(error);
    }
  }

  // Unsubscribe browser / device from Web Push
  static async unsubscribePush(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { endpoint } = req.body;

      if (endpoint) {
        await prisma.pushSubscription.deleteMany({
          where: { endpoint, userId },
        });
      }

      res.json({
        success: true,
        data: { message: 'Device unregistered from push notifications.' },
      });
    } catch (error) {
      next(error);
    }
  }

  // Send an immediate test push notification
  static async sendTestPush(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;

      const delivery = await NotificationService.sendPushToUser(userId, {
        title: 'HROS Notifications Active',
        body: 'Push notifications are successfully configured and active on this device!',
        url: '/notifications',
        tag: 'hros-test-push',
        priority: 'HIGH',
      });

      if (delivery.subscriptions === 0) {
        res.status(409).json({
          success: false,
          error: { message: 'This account has no registered background push subscription. Enable Push Notifications on this device again.' },
        });
        return;
      }
      if (delivery.sent === 0) {
        res.status(502).json({
          success: false,
          error: { message: 'The push service could not deliver the test notification. Check the server VAPID configuration and push subscription.' },
          data: { delivery },
        });
        return;
      }

      res.json({
        success: true,
        data: { message: `Test push sent to ${delivery.sent} device(s).`, delivery },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Send a test email through the external Vercel mail service
  static async sendTestMail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const targetEmail =
        typeof req.body?.to === 'string' && req.body.to.includes('@')
          ? req.body.to.trim()
          : req.user!.email;

      const result = await EmailService.sendEmail({
        to: targetEmail,
        subject: '[HROS] Mail Service Test',
        templateType: 'ADMIN_APPROVAL_GRANTED',
        html: `<p>Hello ${req.user!.fullName},</p><p>Your HROS Mail Service (Vercel SMTP) integration is working properly.</p>`,
        text: `Hello ${req.user!.fullName},\n\nYour HROS Mail Service (Vercel SMTP) integration is working properly.`,
      });

      if (!result.accepted) {
        res.status(502).json({
          success: false,
          error: { message: result.error || 'Failed to deliver test email.' },
        });
        return;
      }

      res.json({
        success: true,
        data: {
          message: `Test email dispatched to ${targetEmail}.`,
          messageId: result.messageId,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
