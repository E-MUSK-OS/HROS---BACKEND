import cron from 'node-cron';
import { prisma } from '../database/prisma';
import { TaskStatus, NotificationType, AnnouncementStatus, InvitationStatus } from '@prisma/client';
import { SocketService } from './socket.service';
import { NotificationService } from './notification.service';
import { config } from '../config';
import { ensureCalendarSchema } from '../database/ensureCalendarSchema';
import { TaskBoardController } from '../controllers/taskBoard.controller';
import { evaluateWorkspaceAutoPriority } from '../services/taskSettings.service';

export class SchedulerService {
  static init(): void {
    console.log('[SchedulerService] Initializing background task schedulers...');

    // Every 5 minutes: Check overdue tasks and scheduled announcements
    cron.schedule('*/5 * * * *', async () => {
      await this.checkOverdueTasks();
      await this.publishScheduledAnnouncements();
    });

    // Every minute: Check and trigger personal calendar reminders & Task Board reminders / auto-priority
    cron.schedule('* * * * *', async () => {
      await this.checkDueReminders();
      await TaskBoardController.checkRemindersAndOverdue();
      await evaluateWorkspaceAutoPriority().catch((e) =>
        console.error('[SchedulerService] Auto priority escalation error:', e)
      );
    });

    // Every hour: Check upcoming deadlines, expire pending invitations, and evaluate daily birthdays
    cron.schedule('0 * * * *', async () => {
      await this.checkUpcomingDeadlines();
      await this.cleanExpiredInvitations();
      await this.checkDailyBirthdays();
    });

    // Run initial birthday check upon startup
    this.checkDailyBirthdays().catch((e) => console.error('[SchedulerService] Startup birthday check error:', e));

    // Auto Keep-Alive for cloud deployments (prevents Render free tier cold-start spin-down)
    const targetUrl = process.env.RENDER_EXTERNAL_URL || config.backendUrl;
    if (targetUrl && (targetUrl.startsWith('https://') || targetUrl.includes('onrender.com'))) {
      console.log(`[SchedulerService] Keep-alive ping configured for: ${targetUrl}`);
      // Ping every 10 minutes to keep container warm and responsive
      cron.schedule('*/10 * * * *', async () => {
        try {
          const res = await fetch(`${targetUrl}/health`);
          if (res.ok) {
            console.log(`[SchedulerService] Keep-alive ping successful at ${new Date().toISOString()}`);
          }
        } catch {
          // Ignore network errors on self-ping
        }
      });
    }

    console.log('[SchedulerService] Background jobs scheduled.');
  }

  static async checkOverdueTasks(): Promise<void> {
    try {
      const now = new Date();
      const overdueTasks = await prisma.task.findMany({
        where: {
          dueDate: { lt: now },
          status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          assigneeId: { not: null },
        },
        select: {
          id: true,
          title: true,
          assigneeId: true,
          dueDate: true,
        },
      });

      for (const task of overdueTasks) {
        if (!task.assigneeId) continue;

        // Check if an overdue notification was already sent today
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const existingNotification = await prisma.notification.findFirst({
          where: {
            userId: task.assigneeId,
            type: NotificationType.TASK_OVERDUE,
            link: `/tasks/${task.id}`,
            createdAt: { gte: startOfDay },
          },
        });

        if (!existingNotification) {
          await NotificationService.create({
            userId: task.assigneeId,
            title: 'Task Overdue',
            message: `Task "${task.title}" is overdue. Please update progress or submit your report.`,
            type: NotificationType.TASK_OVERDUE,
            link: `/tasks/${task.id}`,
            priority: 'HIGH',
            metadata: { taskId: task.id },
          });
        }
      }
    } catch (err) {
      console.error('[SchedulerService] Error in checkOverdueTasks:', err);
    }
  }

  static async checkUpcomingDeadlines(): Promise<void> {
    try {
      const now = new Date();
      const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      const upcomingTasks = await prisma.task.findMany({
        where: {
          dueDate: {
            gte: now,
            lte: tomorrow,
          },
          status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          assigneeId: { not: null },
        },
        select: {
          id: true,
          title: true,
          assigneeId: true,
        },
      });

      for (const task of upcomingTasks) {
        if (!task.assigneeId) continue;

        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const existing = await prisma.notification.findFirst({
          where: {
            userId: task.assigneeId,
            type: NotificationType.DEADLINE_UPCOMING,
            link: `/tasks/${task.id}`,
            createdAt: { gte: startOfDay },
          },
        });

        if (!existing) {
          await NotificationService.create({
            userId: task.assigneeId,
            title: 'Upcoming Deadline',
            message: `Task "${task.title}" is due within 24 hours.`,
            type: NotificationType.DEADLINE_UPCOMING,
            link: `/tasks/${task.id}`,
            priority: 'NORMAL',
            metadata: { taskId: task.id },
          });
        }
      }
    } catch (err) {
      console.error('[SchedulerService] Error in checkUpcomingDeadlines:', err);
    }
  }

  static async publishScheduledAnnouncements(): Promise<void> {
    try {
      const now = new Date();
      const readyAnnouncements = await prisma.announcement.findMany({
        where: {
          status: AnnouncementStatus.DRAFT,
          scheduledFor: { lte: now },
        },
        include: {
          author: {
            select: { id: true, isSuperAdmin: true, role: true, adminId: true },
          },
        },
      });

      for (const ann of readyAnnouncements) {
        // Atomically claim the DRAFT announcement so concurrent ticks cannot publish/notify twice
        const claim = await prisma.announcement.updateMany({
          where: { id: ann.id, status: AnnouncementStatus.DRAFT },
          data: {
            status: AnnouncementStatus.PUBLISHED,
            publishedAt: now,
          },
        });
        if (claim.count === 0) continue;

        const updated = await prisma.announcement.findUnique({
          where: { id: ann.id },
          include: {
            author: { select: { id: true, fullName: true, avatarUrl: true } },
          },
        });
        if (!updated) continue;

        const workspaceAdminId = ann.author?.isSuperAdmin
          ? null
          : ann.author?.role === 'ADMIN'
          ? ann.authorId
          : ann.author?.adminId || null;

        if (ann.author?.isSuperAdmin) {
          SocketService.broadcastToAll('new_announcement', updated);
        } else if (workspaceAdminId) {
          SocketService.notifyCompany(workspaceAdminId, 'new_announcement', updated);
        }

        const userWhere: any = {
          status: 'ACTIVE',
          isApproved: true,
          isSuperAdmin: false,
          id: { not: ann.authorId },
        };
        if (!ann.author?.isSuperAdmin) {
          if (workspaceAdminId) {
            userWhere.OR = [{ id: workspaceAdminId }, { adminId: workspaceAdminId }];
          } else {
            userWhere.id = '__none__';
          }
        }

        const allUsers = await prisma.user.findMany({
          where: userWhere,
          select: { id: true },
        });
        const recipientIds = Array.from(new Set(allUsers.map((u) => u.id)));
        if (recipientIds.length === 0) continue;

        NotificationService.notifyMany(recipientIds, {
          title: `📢 Announcement: ${updated.title}`,
          message: updated.content.slice(0, 150) + (updated.content.length > 150 ? '...' : ''),
          type: NotificationType.ANNOUNCEMENT,
          link: '/announcements',
          priority: updated.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
          metadata: { announcementId: updated.id },
        }).catch(() => {});
      }
    } catch (err) {
      console.error('[SchedulerService] Error in publishScheduledAnnouncements:', err);
    }
  }

  static async cleanExpiredInvitations(): Promise<void> {
    try {
      const now = new Date();
      await prisma.invitation.updateMany({
        where: {
          status: InvitationStatus.PENDING,
          expiresAt: { lt: now },
        },
        data: {
          status: InvitationStatus.EXPIRED,
        },
      });
    } catch (err) {
      console.error('[SchedulerService] Error in cleanExpiredInvitations:', err);
    }
  }

  /**
   * Check for due self-reminders and dispatch in-app, push, and desktop alerts
   */
  static async checkDueReminders(): Promise<void> {
    try {
      await ensureCalendarSchema();
      const now = new Date();
      const dueReminders = await prisma.$queryRawUnsafe<
        Array<{
          id: string;
          userId: string;
          title: string;
          description: string | null;
          date: Date;
          category: string;
          reminderMinutes: number;
        }>
      >(
        `SELECT "id", "userId", "title", "description", "date", "category", "reminderMinutes"
         FROM "CalendarEvent"
         WHERE "hasTime" = true
           AND "isReminded" = false
           AND "isCompleted" = false
           AND "remindAt" <= $1`,
        now
      );

      for (const ev of dueReminders) {
        // Mark as reminded first to avoid duplicate dispatch
        await prisma.calendarEvent.update({
          where: { id: ev.id },
          data: { isReminded: true, remindedAt: now },
        });

        const timeString = new Date(ev.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const minutesText =
          ev.reminderMinutes > 0
            ? `Starts in ${ev.reminderMinutes} min (${timeString})`
            : `Starting now (${timeString})`;

        await NotificationService.create({
          userId: ev.userId,
          title: `⏰ Reminder: ${ev.title}`,
          message: `${minutesText}${ev.description ? ' • ' + ev.description : ''}`,
          type: NotificationType.CALENDAR_REMINDER,
          link: '/calendar',
          priority: 'URGENT',
          metadata: { calendarEventId: ev.id, date: ev.date, category: ev.category },
        });

        SocketService.notifyUser(ev.userId, 'calendar:reminder_due', {
          id: ev.id,
          title: ev.title,
          category: ev.category,
          date: ev.date,
          minutesText,
        });
      }
    } catch (err: any) {
      console.error('[SchedulerService] Error in checkDueReminders:', err.message);
    }
  }

  /**
   * Daily Automatic Birthday Detection and Notification System
   * - Evaluates each active employee's dateOfBirth according to their workspace/user timezone
   * - Deduplicates per employee, per recipient, per calendar year using database uniqueness
   * - Dispatches in-app, push, and real-time Socket.IO alerts to authorized company admin(s)
   */
  static async checkDailyBirthdays(): Promise<void> {
    try {
      // Find all active users who have entered a date of birth
      const activeUsersWithDob = await prisma.user.findMany({
        where: {
          status: 'ACTIVE',
          isDeleted: false,
          dateOfBirth: { not: null },
        },
        select: {
          id: true,
          fullName: true,
          avatarUrl: true,
          role: true,
          adminId: true,
          timezone: true,
          dateOfBirth: true,
          department: true,
          jobTitle: true,
        },
      });

      if (!activeUsersWithDob.length) return;

      for (const employee of activeUsersWithDob) {
        if (!employee.dateOfBirth) continue;

        // Resolve current day and month in employee's configured timezone
        const tz = employee.timezone || 'UTC';
        let localMonth: number;
        let localDay: number;
        let localYear: number;

        try {
          const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
          });
          const parts = formatter.formatToParts(new Date());
          localMonth = parseInt(parts.find((p) => p.type === 'month')!.value, 10);
          localDay = parseInt(parts.find((p) => p.type === 'day')!.value, 10);
          localYear = parseInt(parts.find((p) => p.type === 'year')!.value, 10);
        } catch {
          const now = new Date();
          localMonth = now.getUTCMonth() + 1;
          localDay = now.getUTCDate();
          localYear = now.getUTCFullYear();
        }

        // Parse user's birth month and day (stored as UTC / Date)
        const dobDate = new Date(employee.dateOfBirth);
        const birthMonth = dobDate.getUTCMonth() + 1;
        const birthDay = dobDate.getUTCDate();

        // Check if today matches the employee's birthday
        if (birthMonth !== localMonth || birthDay !== localDay) {
          continue;
        }

        // Determine authorized recipients:
        // 1. Company Admin(s) for this employee
        const recipientIds = new Set<string>();

        if (employee.adminId) {
          recipientIds.add(employee.adminId);

          // If there are other co-admins in the same company
          const coAdmins = await prisma.user.findMany({
            where: {
              role: 'ADMIN',
              isSuperAdmin: false,
              status: 'ACTIVE',
              OR: [{ id: employee.adminId }, { adminId: employee.adminId }],
            },
            select: { id: true },
          });
          coAdmins.forEach((a) => recipientIds.add(a.id));
        }

        // Exclude the employee themselves from recipient list (admin shouldn't get notified of themselves)
        recipientIds.delete(employee.id);

        if (recipientIds.size === 0) continue;

        const formattedDate = new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
        }).format(dobDate);

        for (const recipientId of Array.from(recipientIds)) {
          try {
            // Deduplication check: Has this recipient been notified for this employee this calendar year?
            const existingLog = await prisma.birthdayNotificationLog.findUnique({
              where: {
                employeeId_recipientId_year: {
                  employeeId: employee.id,
                  recipientId,
                  year: localYear,
                },
              },
            });

            if (existingLog) continue; // Already notified!

            // Log deduplication record first
            await prisma.birthdayNotificationLog.create({
              data: {
                employeeId: employee.id,
                recipientId,
                year: localYear,
              },
            });

            // Create and dispatch notification
            await NotificationService.create({
              userId: recipientId,
              actorId: employee.id,
              title: 'Birthday Celebration! 🎂',
              message: `Today is ${employee.fullName}'s birthday! Wish them a happy birthday.`,
              type: NotificationType.BIRTHDAY,
              link: '/dashboard',
              priority: 'NORMAL',
              metadata: {
                employeeId: employee.id,
                employeeName: employee.fullName,
                birthdayFormatted: formattedDate,
                avatarUrl: employee.avatarUrl,
              },
            });

            console.log(
              `[SchedulerService] Birthday notification sent: ${employee.fullName} -> Recipient ${recipientId} (${localYear})`
            );
          } catch (err: any) {
            // Safe handling if already logged by another concurrent process
            console.warn(`[SchedulerService] Birthday notification deduplication skip or error:`, err?.message);
          }
        }

        // Live real-time socket event so active dashboards update immediately
        const companyAdminId = employee.adminId || (employee.role === 'ADMIN' ? employee.id : null);
        SocketService.notifyCompany(companyAdminId, 'birthday:today', {
          employeeId: employee.id,
          fullName: employee.fullName,
          avatarUrl: employee.avatarUrl,
          birthdayFormatted: formattedDate,
        });
      }
    } catch (err: any) {
      console.error('[SchedulerService] Error in checkDailyBirthdays:', err?.message);
    }
  }
}
