"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CalendarController = void 0;
const prisma_1 = require("../database/prisma");
const socket_service_1 = require("../services/socket.service");
class CalendarController {
    /**
     * List calendar events for the logged-in user only (strictly private/self-only)
     */
    static async listEvents(req, res, next) {
        try {
            const userId = req.user.userId;
            const { month, year, date, upcoming } = req.query;
            const where = { userId };
            if (date && typeof date === 'string') {
                const startOfDay = new Date(`${date}T00:00:00.000Z`);
                const endOfDay = new Date(`${date}T23:59:59.999Z`);
                where.date = { gte: startOfDay, lte: endOfDay };
            }
            else if (month && year) {
                const m = parseInt(month, 10);
                const y = parseInt(year, 10);
                const startOfMonth = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
                const endOfMonth = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
                where.date = { gte: startOfMonth, lte: endOfMonth };
            }
            else if (upcoming === 'true') {
                where.date = { gte: new Date() };
                where.isCompleted = false;
            }
            const events = await prisma_1.prisma.calendarEvent.findMany({
                where,
                orderBy: { date: 'asc' },
            });
            res.json({
                success: true,
                data: { events },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * Create a new personal self-reminder / event
     */
    static async createEvent(req, res, next) {
        try {
            const userId = req.user.userId;
            const { title, description, date, category, reminderMinutes, color } = req.body;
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
            const minutesBefore = typeof reminderMinutes === 'number' ? Math.max(0, reminderMinutes) : 10;
            const remindAt = new Date(targetDate.getTime() - minutesBefore * 60 * 1000);
            // Prevent accidental rapid duplicate submissions (within 5 seconds)
            const recentDuplicate = await prisma_1.prisma.calendarEvent.findFirst({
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
                    data: { event: recentDuplicate },
                });
                return;
            }
            const event = await prisma_1.prisma.calendarEvent.create({
                data: {
                    userId,
                    title: title.trim(),
                    description: description?.trim() || null,
                    date: targetDate,
                    category: category?.toUpperCase() || 'GENERAL',
                    reminderMinutes: minutesBefore,
                    remindAt,
                    color: color || '#3B82F6',
                    isReminded: remindAt < new Date(), // If scheduled in the past or immediately, flag handled
                },
            });
            socket_service_1.SocketService.notifyUser(userId, 'calendar:event_created', event);
            res.status(201).json({
                success: true,
                data: { event },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * Update an existing personal reminder
     */
    static async updateEvent(req, res, next) {
        try {
            const userId = req.user.userId;
            const id = req.params.id;
            const { title, description, date, category, reminderMinutes, color } = req.body;
            const existing = await prisma_1.prisma.calendarEvent.findUnique({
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
            const updateData = {};
            if (title !== undefined)
                updateData.title = title.trim();
            if (description !== undefined)
                updateData.description = description?.trim() || null;
            if (category !== undefined)
                updateData.category = category.toUpperCase();
            if (color !== undefined)
                updateData.color = color;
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
            const updated = await prisma_1.prisma.calendarEvent.update({
                where: { id },
                data: updateData,
            });
            socket_service_1.SocketService.notifyUser(userId, 'calendar:event_updated', updated);
            res.json({
                success: true,
                data: { event: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * Toggle completion status
     */
    static async toggleComplete(req, res, next) {
        try {
            const userId = req.user.userId;
            const id = req.params.id;
            const existing = await prisma_1.prisma.calendarEvent.findUnique({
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
            const updated = await prisma_1.prisma.calendarEvent.update({
                where: { id },
                data: {
                    isCompleted: newIsCompleted,
                    completedAt: newIsCompleted ? new Date() : null,
                },
            });
            socket_service_1.SocketService.notifyUser(userId, 'calendar:event_updated', updated);
            res.json({
                success: true,
                data: { event: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * Delete personal event
     */
    static async deleteEvent(req, res, next) {
        try {
            const userId = req.user.userId;
            const id = req.params.id;
            const existing = await prisma_1.prisma.calendarEvent.findUnique({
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
            await prisma_1.prisma.calendarEvent.delete({ where: { id } });
            socket_service_1.SocketService.notifyUser(userId, 'calendar:event_deleted', { id });
            res.json({
                success: true,
                data: { message: 'Event deleted successfully.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.CalendarController = CalendarController;
