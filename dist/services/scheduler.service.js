"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SchedulerService = void 0;
const node_cron_1 = __importDefault(require("node-cron"));
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
const socket_service_1 = require("./socket.service");
const notification_service_1 = require("./notification.service");
const config_1 = require("../config");
class SchedulerService {
    static init() {
        console.log('[SchedulerService] Initializing background task schedulers...');
        // Every 5 minutes: Check overdue tasks and scheduled announcements
        node_cron_1.default.schedule('*/5 * * * *', async () => {
            await this.checkOverdueTasks();
            await this.publishScheduledAnnouncements();
        });
        // Every minute: Check and trigger personal calendar reminders
        node_cron_1.default.schedule('* * * * *', async () => {
            await this.checkDueReminders();
        });
        // Every hour: Check upcoming deadlines, expire pending invitations, and evaluate daily birthdays
        node_cron_1.default.schedule('0 * * * *', async () => {
            await this.checkUpcomingDeadlines();
            await this.cleanExpiredInvitations();
            await this.checkDailyBirthdays();
        });
        // Run initial birthday check upon startup
        this.checkDailyBirthdays().catch((e) => console.error('[SchedulerService] Startup birthday check error:', e));
        // Auto Keep-Alive for cloud deployments (prevents Render free tier cold-start spin-down)
        const targetUrl = process.env.RENDER_EXTERNAL_URL || config_1.config.backendUrl;
        if (targetUrl && (targetUrl.startsWith('https://') || targetUrl.includes('onrender.com'))) {
            console.log(`[SchedulerService] Keep-alive ping configured for: ${targetUrl}`);
            // Ping every 10 minutes to keep container warm and responsive
            node_cron_1.default.schedule('*/10 * * * *', async () => {
                try {
                    const res = await fetch(`${targetUrl}/health`);
                    if (res.ok) {
                        console.log(`[SchedulerService] Keep-alive ping successful at ${new Date().toISOString()}`);
                    }
                }
                catch {
                    // Ignore network errors on self-ping
                }
            });
        }
        console.log('[SchedulerService] Background jobs scheduled.');
    }
    static async checkOverdueTasks() {
        try {
            const now = new Date();
            const overdueTasks = await prisma_1.prisma.task.findMany({
                where: {
                    dueDate: { lt: now },
                    status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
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
                if (!task.assigneeId)
                    continue;
                // Check if an overdue notification was already sent today
                const startOfDay = new Date();
                startOfDay.setHours(0, 0, 0, 0);
                const existingNotification = await prisma_1.prisma.notification.findFirst({
                    where: {
                        userId: task.assigneeId,
                        type: client_1.NotificationType.TASK_OVERDUE,
                        link: `/tasks/${task.id}`,
                        createdAt: { gte: startOfDay },
                    },
                });
                if (!existingNotification) {
                    await notification_service_1.NotificationService.create({
                        userId: task.assigneeId,
                        title: 'Task Overdue',
                        message: `Task "${task.title}" is overdue. Please update progress or submit your report.`,
                        type: client_1.NotificationType.TASK_OVERDUE,
                        link: `/tasks/${task.id}`,
                        priority: 'HIGH',
                        metadata: { taskId: task.id },
                    });
                }
            }
        }
        catch (err) {
            console.error('[SchedulerService] Error in checkOverdueTasks:', err);
        }
    }
    static async checkUpcomingDeadlines() {
        try {
            const now = new Date();
            const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
            const upcomingTasks = await prisma_1.prisma.task.findMany({
                where: {
                    dueDate: {
                        gte: now,
                        lte: tomorrow,
                    },
                    status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    assigneeId: { not: null },
                },
                select: {
                    id: true,
                    title: true,
                    assigneeId: true,
                },
            });
            for (const task of upcomingTasks) {
                if (!task.assigneeId)
                    continue;
                const startOfDay = new Date();
                startOfDay.setHours(0, 0, 0, 0);
                const existing = await prisma_1.prisma.notification.findFirst({
                    where: {
                        userId: task.assigneeId,
                        type: client_1.NotificationType.DEADLINE_UPCOMING,
                        link: `/tasks/${task.id}`,
                        createdAt: { gte: startOfDay },
                    },
                });
                if (!existing) {
                    await notification_service_1.NotificationService.create({
                        userId: task.assigneeId,
                        title: 'Upcoming Deadline',
                        message: `Task "${task.title}" is due within 24 hours.`,
                        type: client_1.NotificationType.DEADLINE_UPCOMING,
                        link: `/tasks/${task.id}`,
                        priority: 'NORMAL',
                        metadata: { taskId: task.id },
                    });
                }
            }
        }
        catch (err) {
            console.error('[SchedulerService] Error in checkUpcomingDeadlines:', err);
        }
    }
    static async publishScheduledAnnouncements() {
        try {
            const now = new Date();
            const readyAnnouncements = await prisma_1.prisma.announcement.findMany({
                where: {
                    status: client_1.AnnouncementStatus.DRAFT,
                    scheduledFor: { lte: now },
                },
            });
            for (const ann of readyAnnouncements) {
                const updated = await prisma_1.prisma.announcement.update({
                    where: { id: ann.id },
                    data: {
                        status: client_1.AnnouncementStatus.PUBLISHED,
                        publishedAt: now,
                    },
                });
                // Broadcast to all active users
                socket_service_1.SocketService.broadcastToAll('new_announcement', updated);
                // Deliver persistent in-app and push notifications to all users (excluding the author and Master Admin)
                const allUsers = await prisma_1.prisma.user.findMany({
                    where: {
                        status: 'ACTIVE',
                        isApproved: true,
                        isSuperAdmin: false,
                        id: { not: ann.authorId },
                    },
                    select: { id: true },
                });
                const recipientIds = allUsers.map((u) => u.id);
                notification_service_1.NotificationService.notifyMany(recipientIds, {
                    title: `📢 Announcement: ${updated.title}`,
                    message: updated.content.slice(0, 150) + (updated.content.length > 150 ? '...' : ''),
                    type: client_1.NotificationType.ANNOUNCEMENT,
                    link: '/announcements',
                    priority: updated.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
                    metadata: { announcementId: updated.id },
                }).catch(() => { });
            }
        }
        catch (err) {
            console.error('[SchedulerService] Error in publishScheduledAnnouncements:', err);
        }
    }
    static async cleanExpiredInvitations() {
        try {
            const now = new Date();
            await prisma_1.prisma.invitation.updateMany({
                where: {
                    status: client_1.InvitationStatus.PENDING,
                    expiresAt: { lt: now },
                },
                data: {
                    status: client_1.InvitationStatus.EXPIRED,
                },
            });
        }
        catch (err) {
            console.error('[SchedulerService] Error in cleanExpiredInvitations:', err);
        }
    }
    /**
     * Check for due self-reminders and dispatch in-app, push, and desktop alerts
     */
    static async checkDueReminders() {
        try {
            const now = new Date();
            const dueReminders = await prisma_1.prisma.calendarEvent.findMany({
                where: {
                    isReminded: false,
                    isCompleted: false,
                    remindAt: { lte: now },
                },
            });
            for (const ev of dueReminders) {
                // Mark as reminded first to avoid duplicate dispatch
                await prisma_1.prisma.calendarEvent.update({
                    where: { id: ev.id },
                    data: { isReminded: true, remindedAt: now },
                });
                const timeString = new Date(ev.date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                const minutesText = ev.reminderMinutes > 0
                    ? `Starts in ${ev.reminderMinutes} min (${timeString})`
                    : `Starting now (${timeString})`;
                await notification_service_1.NotificationService.create({
                    userId: ev.userId,
                    title: `⏰ Reminder: ${ev.title}`,
                    message: `${minutesText}${ev.description ? ' • ' + ev.description : ''}`,
                    type: client_1.NotificationType.CALENDAR_REMINDER,
                    link: '/calendar',
                    priority: 'URGENT',
                    metadata: { calendarEventId: ev.id, date: ev.date, category: ev.category },
                });
                socket_service_1.SocketService.notifyUser(ev.userId, 'calendar:reminder_due', {
                    id: ev.id,
                    title: ev.title,
                    category: ev.category,
                    date: ev.date,
                    minutesText,
                });
            }
        }
        catch (err) {
            console.error('[SchedulerService] Error in checkDueReminders:', err.message);
        }
    }
    /**
     * Daily Automatic Birthday Detection and Notification System
     * - Evaluates each active employee's dateOfBirth according to their workspace/user timezone
     * - Deduplicates per employee, per recipient, per calendar year using database uniqueness
     * - Dispatches in-app, push, and real-time Socket.IO alerts to authorized company admin(s)
     */
    static async checkDailyBirthdays() {
        try {
            // Find all active users who have entered a date of birth
            const activeUsersWithDob = await prisma_1.prisma.user.findMany({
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
            if (!activeUsersWithDob.length)
                return;
            // Cache master admin IDs for optional governance alerts
            const masterAdmins = await prisma_1.prisma.user.findMany({
                where: { isSuperAdmin: true, status: 'ACTIVE' },
                select: { id: true, notificationPreferences: true },
            });
            for (const employee of activeUsersWithDob) {
                if (!employee.dateOfBirth)
                    continue;
                // Resolve current day and month in employee's configured timezone
                const tz = employee.timezone || 'UTC';
                let localMonth;
                let localDay;
                let localYear;
                try {
                    const formatter = new Intl.DateTimeFormat('en-US', {
                        timeZone: tz,
                        year: 'numeric',
                        month: 'numeric',
                        day: 'numeric',
                    });
                    const parts = formatter.formatToParts(new Date());
                    localMonth = parseInt(parts.find((p) => p.type === 'month').value, 10);
                    localDay = parseInt(parts.find((p) => p.type === 'day').value, 10);
                    localYear = parseInt(parts.find((p) => p.type === 'year').value, 10);
                }
                catch {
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
                const recipientIds = new Set();
                if (employee.adminId) {
                    recipientIds.add(employee.adminId);
                    // If there are other co-admins in the same company
                    const coAdmins = await prisma_1.prisma.user.findMany({
                        where: {
                            role: 'ADMIN',
                            status: 'ACTIVE',
                            OR: [{ id: employee.adminId }, { adminId: employee.adminId }],
                        },
                        select: { id: true },
                    });
                    coAdmins.forEach((a) => recipientIds.add(a.id));
                }
                else if (employee.role === 'ADMIN') {
                    // Employee is the company admin: notify master admins
                    masterAdmins.forEach((ma) => recipientIds.add(ma.id));
                }
                // Exclude the employee themselves from recipient list (admin shouldn't get notified of themselves)
                recipientIds.delete(employee.id);
                if (recipientIds.size === 0)
                    continue;
                const formattedDate = new Intl.DateTimeFormat('en-US', {
                    month: 'short',
                    day: 'numeric',
                }).format(dobDate);
                for (const recipientId of Array.from(recipientIds)) {
                    try {
                        // Deduplication check: Has this recipient been notified for this employee this calendar year?
                        const existingLog = await prisma_1.prisma.birthdayNotificationLog.findUnique({
                            where: {
                                employeeId_recipientId_year: {
                                    employeeId: employee.id,
                                    recipientId,
                                    year: localYear,
                                },
                            },
                        });
                        if (existingLog)
                            continue; // Already notified!
                        // Log deduplication record first
                        await prisma_1.prisma.birthdayNotificationLog.create({
                            data: {
                                employeeId: employee.id,
                                recipientId,
                                year: localYear,
                            },
                        });
                        // Create and dispatch notification
                        await notification_service_1.NotificationService.create({
                            userId: recipientId,
                            actorId: employee.id,
                            title: 'Birthday Celebration! 🎂',
                            message: `Today is ${employee.fullName}'s birthday! Wish them a happy birthday.`,
                            type: client_1.NotificationType.BIRTHDAY,
                            link: '/dashboard',
                            priority: 'NORMAL',
                            metadata: {
                                employeeId: employee.id,
                                employeeName: employee.fullName,
                                birthdayFormatted: formattedDate,
                                avatarUrl: employee.avatarUrl,
                            },
                        });
                        console.log(`[SchedulerService] Birthday notification sent: ${employee.fullName} -> Recipient ${recipientId} (${localYear})`);
                    }
                    catch (err) {
                        // Safe handling if already logged by another concurrent process
                        console.warn(`[SchedulerService] Birthday notification deduplication skip or error:`, err?.message);
                    }
                }
                // Live real-time socket event so active dashboards update immediately
                const companyAdminId = employee.adminId || (employee.role === 'ADMIN' ? employee.id : null);
                socket_service_1.SocketService.notifyCompany(companyAdminId, 'birthday:today', {
                    employeeId: employee.id,
                    fullName: employee.fullName,
                    avatarUrl: employee.avatarUrl,
                    birthdayFormatted: formattedDate,
                });
            }
        }
        catch (err) {
            console.error('[SchedulerService] Error in checkDailyBirthdays:', err?.message);
        }
    }
}
exports.SchedulerService = SchedulerService;
