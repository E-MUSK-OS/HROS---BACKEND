"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AnalyticsController = void 0;
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
class AnalyticsController {
    // Admin Dashboard summary metrics (scoped to the Company Admin's workspace)
    static async getAdminDashboard(req, res, next) {
        try {
            const user = req.user;
            const isSuper = !!user.isSuperAdmin;
            const adminId = user.userId;
            const now = new Date();
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            const endOfDay = new Date();
            endOfDay.setHours(23, 59, 59, 999);
            // Scopes for company data isolation
            const userWhere = isSuper
                ? { status: client_1.AccountStatus.ACTIVE }
                : { status: client_1.AccountStatus.ACTIVE, adminId };
            const invitationWhere = isSuper
                ? { status: 'PENDING', expiresAt: { gt: now } }
                : { status: 'PENDING', invitedById: adminId, expiresAt: { gt: now } };
            const projectWhere = isSuper
                ? { status: client_1.ProjectStatus.ACTIVE }
                : { status: client_1.ProjectStatus.ACTIVE, OR: [{ creatorId: adminId }, { ownerId: adminId }] };
            const taskBaseCondition = isSuper
                ? {}
                : {
                    OR: [
                        { creatorId: adminId },
                        { assignee: { adminId } },
                        { project: { creatorId: adminId } },
                        { project: { ownerId: adminId } },
                    ],
                };
            const taskWhere = (extra = {}) => {
                if (isSuper)
                    return extra;
                return {
                    AND: [taskBaseCondition, extra],
                };
            };
            const reportWhere = isSuper
                ? { status: { in: [client_1.ReportStatus.SUBMITTED, client_1.ReportStatus.UNDER_REVIEW] } }
                : {
                    status: { in: [client_1.ReportStatus.SUBMITTED, client_1.ReportStatus.UNDER_REVIEW] },
                    OR: [
                        { submitter: { adminId } },
                        { task: { creatorId: adminId } },
                        { task: { project: { creatorId: adminId } } },
                    ],
                };
            const [totalActiveUsers, pendingInvitations, activeProjects, totalTasks, overdueTasks, tasksDueToday, pendingReports, statusDistributionRaw, priorityDistributionRaw, topMembers,] = await Promise.all([
                prisma_1.prisma.user.count({ where: userWhere }),
                prisma_1.prisma.invitation.count({ where: invitationWhere }),
                prisma_1.prisma.project.count({ where: projectWhere }),
                prisma_1.prisma.task.count({ where: taskWhere() }),
                prisma_1.prisma.task.count({
                    where: taskWhere({
                        dueDate: { lt: now },
                        status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    }),
                }),
                prisma_1.prisma.task.count({
                    where: taskWhere({
                        dueDate: { gte: startOfDay, lte: endOfDay },
                        status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    }),
                }),
                prisma_1.prisma.report.count({ where: reportWhere }),
                prisma_1.prisma.task.groupBy({
                    by: ['status'],
                    _count: { status: true },
                    where: taskWhere(),
                }),
                prisma_1.prisma.task.groupBy({
                    by: ['priority'],
                    _count: { priority: true },
                    where: taskWhere(),
                }),
                prisma_1.prisma.user.findMany({
                    where: isSuper
                        ? { status: client_1.AccountStatus.ACTIVE, role: client_1.Role.USER }
                        : { status: client_1.AccountStatus.ACTIVE, role: client_1.Role.USER, adminId },
                    select: {
                        id: true,
                        fullName: true,
                        jobTitle: true,
                        avatarUrl: true,
                        _count: {
                            select: {
                                assignedTasks: true,
                            },
                        },
                    },
                    orderBy: {
                        assignedTasks: { _count: 'desc' },
                    },
                    take: 6,
                }),
            ]);
            // Map grouped task distributions
            const statusMap = {};
            statusDistributionRaw.forEach((item) => {
                statusMap[item.status] = item._count.status;
            });
            const priorityMap = {};
            priorityDistributionRaw.forEach((item) => {
                priorityMap[item.priority] = item._count.priority;
            });
            const completedTasks = statusMap[client_1.TaskStatus.COMPLETED] || 0;
            const inReviewTasks = statusMap[client_1.TaskStatus.IN_REVIEW] || 0;
            const todoCount = statusMap[client_1.TaskStatus.TODO] || 0;
            const inProgressCount = statusMap[client_1.TaskStatus.IN_PROGRESS] || 0;
            const blockedCount = statusMap[client_1.TaskStatus.BLOCKED] || 0;
            const cancelledCount = statusMap[client_1.TaskStatus.CANCELLED] || 0;
            const lowPriority = priorityMap[client_1.TaskPriority.LOW] || 0;
            const medPriority = priorityMap[client_1.TaskPriority.MEDIUM] || 0;
            const highPriority = priorityMap[client_1.TaskPriority.HIGH] || 0;
            const urgentPriority = priorityMap[client_1.TaskPriority.URGENT] || 0;
            res.json({
                success: true,
                data: {
                    metrics: {
                        totalActiveUsers,
                        pendingInvitations,
                        activeProjects,
                        totalTasks,
                        completedTasks,
                        inReviewTasks,
                        overdueTasks,
                        tasksDueToday,
                        pendingReports,
                        overallCompletionRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0,
                    },
                    statusDistribution: {
                        TODO: todoCount,
                        IN_PROGRESS: inProgressCount,
                        IN_REVIEW: inReviewTasks,
                        COMPLETED: completedTasks,
                        BLOCKED: blockedCount,
                        CANCELLED: cancelledCount,
                    },
                    priorityDistribution: {
                        LOW: lowPriority,
                        MEDIUM: medPriority,
                        HIGH: highPriority,
                        URGENT: urgentPriority,
                    },
                    workload: topMembers.map((m) => ({
                        id: m.id,
                        name: m.fullName,
                        title: m.jobTitle || 'Member',
                        avatar: m.avatarUrl,
                        taskCount: m._count.assignedTasks,
                    })),
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // User Dashboard personal metrics
    static async getUserDashboard(req, res, next) {
        try {
            const userId = req.user.userId;
            const now = new Date();
            const startOfDay = new Date();
            startOfDay.setHours(0, 0, 0, 0);
            const endOfDay = new Date();
            endOfDay.setHours(23, 59, 59, 999);
            const [assignedActiveTasks, completedTasks, overdueTasks, tasksDueToday, pendingReports, projectMemberships, recentAnnouncements, unreadNotifications, assignedTasksList,] = await Promise.all([
                prisma_1.prisma.task.count({
                    where: {
                        assigneeId: userId,
                        status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    },
                }),
                prisma_1.prisma.task.count({
                    where: {
                        assigneeId: userId,
                        status: client_1.TaskStatus.COMPLETED,
                    },
                }),
                prisma_1.prisma.task.count({
                    where: {
                        assigneeId: userId,
                        dueDate: { lt: now },
                        status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    },
                }),
                prisma_1.prisma.task.count({
                    where: {
                        assigneeId: userId,
                        dueDate: { gte: startOfDay, lte: endOfDay },
                        status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    },
                }),
                prisma_1.prisma.report.count({
                    where: {
                        submitterId: userId,
                        status: { in: [client_1.ReportStatus.SUBMITTED, client_1.ReportStatus.UNDER_REVIEW] },
                    },
                }),
                prisma_1.prisma.projectMembership.count({ where: { userId } }),
                prisma_1.prisma.announcement.findMany({
                    where: { status: 'PUBLISHED' },
                    take: 3,
                    orderBy: { publishedAt: 'desc' },
                }),
                prisma_1.prisma.notification.count({ where: { userId, isRead: false } }),
                prisma_1.prisma.task.findMany({
                    where: {
                        assigneeId: userId,
                        status: { notIn: [client_1.TaskStatus.COMPLETED, client_1.TaskStatus.CANCELLED] },
                    },
                    include: {
                        project: { select: { id: true, name: true } },
                    },
                    orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }],
                    take: 5,
                }),
            ]);
            res.json({
                success: true,
                data: {
                    metrics: {
                        assignedActiveTasks,
                        completedTasks,
                        overdueTasks,
                        tasksDueToday,
                        pendingReports,
                        projectMemberships,
                        unreadNotifications,
                    },
                    upcomingTasks: assignedTasksList,
                    recentAnnouncements,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.AnalyticsController = AnalyticsController;
