import cron from 'node-cron';
import { prisma } from '../database/prisma';
import { TaskStatus, NotificationType, AnnouncementStatus, InvitationStatus } from '@prisma/client';
import { SocketService } from './socket.service';
import { NotificationService } from './notification.service';
import { config } from '../config';

export class SchedulerService {
  static init(): void {
    console.log('[SchedulerService] Initializing background task schedulers...');

    // Every 5 minutes: Check overdue tasks and scheduled announcements
    cron.schedule('*/5 * * * *', async () => {
      await this.checkOverdueTasks();
      await this.publishScheduledAnnouncements();
    });

    // Every minute: Check and trigger personal calendar reminders
    cron.schedule('* * * * *', async () => {
      await this.checkDueReminders();
    });

    // Every hour: Check upcoming deadlines & expire pending invitations
    cron.schedule('0 * * * *', async () => {
      await this.checkUpcomingDeadlines();
      await this.cleanExpiredInvitations();
    });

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
      });

      for (const ann of readyAnnouncements) {
        const updated = await prisma.announcement.update({
          where: { id: ann.id },
          data: {
            status: AnnouncementStatus.PUBLISHED,
            publishedAt: now,
          },
        });

        // Broadcast to all active users
        SocketService.broadcastToAll('new_announcement', updated);

        // Deliver persistent in-app and push notifications to all users (excluding the author and Master Admin)
        const allUsers = await prisma.user.findMany({
          where: {
            status: 'ACTIVE',
            isApproved: true,
            isSuperAdmin: false,
            id: { not: ann.authorId },
          },
          select: { id: true },
        });
        const recipientIds = allUsers.map((u) => u.id);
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
      const now = new Date();
      const dueReminders = await prisma.calendarEvent.findMany({
        where: {
          isReminded: false,
          isCompleted: false,
          remindAt: { lte: now },
        },
      });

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
}
