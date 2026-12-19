import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { NotificationType } from '@prisma/client';
import { ensureCalendarSchema } from '../database/ensureCalendarSchema';

function getTodayRangeIST(): { startOfToday: Date; endOfToday: Date } {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + istOffsetMs);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();
  const startOfToday = new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - istOffsetMs);
  const endOfToday = new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - istOffsetMs);
  return { startOfToday, endOfToday };
}

export class CalendarController {
  /**
   * List calendar events for the logged-in user only (strictly private/self-only)
   */
  static async listEvents(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureCalendarSchema();
      const userId = req.user!.userId;
      const { month, year, date, upcoming } = req.query;

      const where: any = { userId };

      if (date && typeof date === 'string') {
        const startOfDay = new Date(`${date}T00:00:00.000Z`);
        const endOfDay = new Date(`${date}T23:59:59.999Z`);
        where.date = { gte: startOfDay, lte: endOfDay };
      } else if (month && year) {
        const m = parseInt(month as string, 10);
        const y = parseInt(year as string, 10);
        const startOfMonth = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
        const endOfMonth = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
        where.date = { gte: startOfMonth, lte: endOfMonth };
      } else if (upcoming === 'true') {
        where.date = { gte: new Date() };
        where.isCompleted = false;
      }

      const events = await prisma.calendarEvent.findMany({
        where,
        orderBy: { date: 'asc' },
      });

      const hasTimeMap = new Map<string, boolean>();
      if (events.length > 0) {
        const rows = await prisma.$queryRawUnsafe<Array<{ id: string; hasTime: boolean }>>(
          `SELECT "id", "hasTime" FROM "CalendarEvent" WHERE "id" = ANY($1::text[])`,
          events.map((e) => e.id)
        );
        for (const r of rows) {
          hasTimeMap.set(r.id, Boolean(r.hasTime));
        }
      }

      const enrichedEvents = events.map((ev) => ({
        ...ev,
        hasTime: hasTimeMap.has(ev.id) ? hasTimeMap.get(ev.id)! : true,
      }));

      res.json({
        success: true,
        data: { events: enrichedEvents },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Create a new personal self-reminder / event
   */
  static async createEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureCalendarSchema();
      const userId = req.user!.userId;
      const { title, description, date, category, reminderMinutes, color, hasTime } = req.body;
      const hasTimeVal = hasTime !== false;

      if (!title || !title.trim()) {
        res.status(400).json({ success: false, error: { message: 'Title is required' } });
        return;
      }

      if (!date) {
        res.status(400).json({ success: false, error: { message: 'Date and time are required' } });
        return;
      }

      const targetDate = new Date(date);
      if (isNaN(targetDate.getTime())) {
        res.status(400).json({ success: false, error: { message: 'Invalid date/time format' } });
        return;
      }

      const minutesBefore = hasTimeVal
        ? typeof reminderMinutes === 'number'
          ? Math.max(0, reminderMinutes)
          : 10
        : 0;
      const remindAt = new Date(targetDate.getTime() - minutesBefore * 60 * 1000);

      // Prevent accidental rapid duplicate submissions (within 5 seconds)
      const recentDuplicate = await prisma.calendarEvent.findFirst({
        where: {
          userId,
          title: title.trim(),
          date: targetDate,
          createdAt: { gte: new Date(Date.now() - 5000) },
        },
      });

      if (recentDuplicate) {
        res.status(200).json({
          success: true,
          data: { event: { ...recentDuplicate, hasTime: hasTimeVal } },
        });
        return;
      }

      const event = await prisma.calendarEvent.create({
        data: {
          userId,
          title: title.trim(),
          description: description?.trim() || null,
          date: targetDate,
          category: category?.toUpperCase() || 'GENERAL',
          reminderMinutes: minutesBefore,
          remindAt,
          color: color || '#3B82F6',
          isReminded: hasTimeVal ? remindAt < new Date() : false,
        },
      });

      if (!hasTimeVal) {
        await prisma.$executeRawUnsafe(
          `UPDATE "CalendarEvent" SET "hasTime" = false WHERE "id" = $1`,
          event.id
        );
      }

      const enrichedEvent = { ...event, hasTime: hasTimeVal };

      // If this is a no-time reminder created for today, trigger it right away if not yet notified
      if (!hasTimeVal) {
        await CalendarController.triggerDailyNoTimeReminders(userId).catch(() => {});
      }

      SocketService.notifyUser(userId, 'calendar:event_created', enrichedEvent);

      res.status(201).json({
        success: true,
        data: { event: enrichedEvent },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update an existing personal reminder
   */
  static async updateEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureCalendarSchema();
      const userId = req.user!.userId;
      const id = req.params.id as string;
      const { title, description, date, category, reminderMinutes, color, hasTime } = req.body;

      const existing = await prisma.calendarEvent.findUnique({
        where: { id },
      });

      if (!existing) {
        res.status(404).json({ success: false, error: { message: 'Event not found' } });
        return;
      }

      if (existing.userId !== userId) {
        res.status(403).json({ success: false, error: { message: 'Access denied. You can only modify your own events.' } });
        return;
      }

      if (existing.isCompleted) {
        res.status(400).json({ success: false, error: { message: 'Completed reminders cannot be edited.' } });
        return;
      }

      const updateData: any = {};
      if (title !== undefined) updateData.title = title.trim();
      if (description !== undefined) updateData.description = description?.trim() || null;
      if (category !== undefined) updateData.category = category.toUpperCase();
      if (color !== undefined) updateData.color = color;

      let targetDate = existing.date;
      let minutesBefore = existing.reminderMinutes;

      if (date !== undefined) {
        targetDate = new Date(date);
        updateData.date = targetDate;
      }

      if (reminderMinutes !== undefined) {
        minutesBefore = typeof reminderMinutes === 'number' ? Math.max(0, reminderMinutes) : 10;
        updateData.reminderMinutes = minutesBefore;
      }

      if (date !== undefined || reminderMinutes !== undefined) {
        const remindAt = new Date(targetDate.getTime() - minutesBefore * 60 * 1000);
        updateData.remindAt = remindAt;
        // If moved to future, allow re-notifying
        if (remindAt > new Date()) {
          updateData.isReminded = false;
          updateData.remindedAt = null;
        }
      }

      const updated = await prisma.calendarEvent.update({
        where: { id },
        data: updateData,
      });

      if (typeof hasTime === 'boolean') {
        await prisma.$executeRawUnsafe(
          `UPDATE "CalendarEvent" SET "hasTime" = $1 WHERE "id" = $2`,
          hasTime,
          id
        );
      }

      const htRows = await prisma.$queryRawUnsafe<Array<{ hasTime: boolean }>>(
        `SELECT "hasTime" FROM "CalendarEvent" WHERE "id" = $1`,
        id
      );
      const enrichedUpdated = { ...updated, hasTime: htRows[0]?.hasTime ?? true };

      SocketService.notifyUser(userId, 'calendar:event_updated', enrichedUpdated);

      res.json({
        success: true,
        data: { event: enrichedUpdated },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Toggle completion status
   */
  static async toggleComplete(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureCalendarSchema();
      const userId = req.user!.userId;
      const id = req.params.id as string;

      const existing = await prisma.calendarEvent.findUnique({
        where: { id },
      });

      if (!existing) {
        res.status(404).json({ success: false, error: { message: 'Event not found' } });
        return;
      }

      if (existing.userId !== userId) {
        res.status(403).json({ success: false, error: { message: 'Access denied.' } });
        return;
      }

      const newIsCompleted = !existing.isCompleted;

      const updated = await prisma.calendarEvent.update({
        where: { id },
        data: {
          isCompleted: newIsCompleted,
          completedAt: newIsCompleted ? new Date() : null,
        },
      });

      if (newIsCompleted) {
        await prisma.notification
          .updateMany({
            where: {
              userId,
              type: NotificationType.CALENDAR_REMINDER,
              isRead: false,
            },
            data: { isRead: true, readAt: new Date() },
          })
          .catch(() => {});
      }

      const htRows = await prisma.$queryRawUnsafe<Array<{ hasTime: boolean }>>(
        `SELECT "hasTime" FROM "CalendarEvent" WHERE "id" = $1`,
        id
      );
      const enrichedUpdated = { ...updated, hasTime: htRows[0]?.hasTime ?? true };

      SocketService.notifyUser(userId, 'calendar:event_updated', enrichedUpdated);

      res.json({
        success: true,
        data: { event: enrichedUpdated },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete personal event
   */
  static async deleteEvent(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureCalendarSchema();
      const userId = req.user!.userId;
      const id = req.params.id as string;

      const existing = await prisma.calendarEvent.findUnique({
        where: { id },
      });

      if (!existing) {
        res.status(404).json({ success: false, error: { message: 'Event not found' } });
        return;
      }

      if (existing.userId !== userId) {
        res.status(403).json({ success: false, error: { message: 'Access denied. You can only delete your own events.' } });
        return;
      }

      await prisma.calendarEvent.delete({ where: { id } });

      SocketService.notifyUser(userId, 'calendar:event_deleted', { id });

      res.json({
        success: true,
        data: { message: 'Event deleted successfully.' },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Trigger notifications for today's no-time reminders on user's first login/visit of the day
   */
  static async triggerDailyNoTimeReminders(userId: string): Promise<void> {
    await ensureCalendarSchema();
    const { startOfToday, endOfToday } = getTodayRangeIST();

    const dueNoTime = await prisma.$queryRawUnsafe<
      Array<{ id: string; title: string; description: string | null; date: Date; category: string }>
    >(
      `SELECT "id", "title", "description", "date", "category"
       FROM "CalendarEvent"
       WHERE "userId" = $1
         AND "hasTime" = false
         AND "isCompleted" = false
         AND "isReminded" = false
         AND "date" >= $2
         AND "date" <= $3`,
      userId,
      startOfToday,
      endOfToday
    );

    for (const ev of dueNoTime) {
      const affected = await prisma.$executeRawUnsafe(
        `UPDATE "CalendarEvent" SET "isReminded" = true, "remindedAt" = NOW() WHERE "id" = $1 AND "isReminded" = false`,
        ev.id
      );
      if (Number(affected) > 0) {
        await NotificationService.create({
          userId,
          title: `📅 Today's Reminder: ${ev.title}`,
          message: ev.description ? `Scheduled for today • ${ev.description}` : 'Scheduled for today',
          type: NotificationType.CALENDAR_REMINDER,
          link: '/calendar',
          priority: 'HIGH',
          metadata: { calendarEventId: ev.id, date: ev.date, category: ev.category, noTime: true },
        }).catch(() => {});

        SocketService.notifyUser(userId, 'calendar:reminder_due', {
          id: ev.id,
          title: ev.title,
          category: ev.category,
          date: ev.date,
          minutesText: 'Scheduled for today',
        });
      }
    }
  }

  /**
   * Count active (uncompleted and not yet expired) reminders for today
   */
  static async countActiveTodayReminders(userId: string): Promise<number> {
    await ensureCalendarSchema();
    const { startOfToday, endOfToday } = getTodayRangeIST();
    const now = new Date();
    const rows = await prisma.$queryRawUnsafe<Array<{ total: number }>>(
      `SELECT COUNT(*)::int AS total
       FROM "CalendarEvent"
       WHERE "userId" = $1
         AND "isCompleted" = false
         AND "date" >= $2
         AND "date" <= $3
         AND ("hasTime" = false OR "date" >= $4)`,
      userId,
      startOfToday,
      endOfToday,
      now
    );
    return Number(rows?.[0]?.total || 0);
  }
}

