"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AnalyticsController = void 0;
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
class AnalyticsController {
    static async countOverdueTasks(whereBase, now) {
        const candidateTasks = await prisma_1.prisma.task.findMany({
            where: {
                ...whereBase,
                dueDate: { not: null },
                status: { not: client_1.TaskStatus.CANCELLED },
            },
            select: {
                status: true,
                dueDate: true,
                completedAt: true,
                updatedAt: true,
            },
        });
        return candidateTasks.filter((t) => {
            if (!t.dueDate)
                return false;
            if (t.status !== client_1.TaskStatus.COMPLETED) {
                return new Date(t.dueDate) < now;
            }
            const done = new Date(t.completedAt || t.updatedAt);
            const due = new Date(t.dueDate);
            const doneDay = new Date(done.getFullYear(), done.getMonth(), done.getDate()).getTime();
            const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
            return doneDay > dueDay;
        }).length;
    }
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
            const twoDaysFromNowEnd = new Date(now);
            twoDaysFromNowEnd.setDate(twoDaysFromNowEnd.getDate() + 2);
            twoDaysFromNowEnd.setHours(23, 59, 59, 999);
            // 12-hour timezone buffer so local-midnight ISO dates (e.g. IST +05:30 -> 18:30Z) are not missed on UTC servers
            const leaveWindowStart = new Date(startOfDay.getTime() - 12 * 60 * 60 * 1000);
            const leaveWindowEnd = new Date(twoDaysFromNowEnd.getTime() + 12 * 60 * 60 * 1000);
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
            const [totalActiveUsers, pendingInvitations, activeProjects, totalTasks, overdueTasks, tasksDueToday, pendingReports, statusDistributionRaw, priorityDistributionRaw, topMembers, birthdays, upcomingHolidays,] = await Promise.all([
                prisma_1.prisma.user.count({ where: userWhere }),
                prisma_1.prisma.invitation.count({ where: invitationWhere }),
                prisma_1.prisma.project.count({ where: projectWhere }),
                prisma_1.prisma.task.count({ where: taskWhere() }),
                AnalyticsController.countOverdueTasks(taskWhere(), now),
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
                AnalyticsController.getWorkspaceBirthdays({
                    adminId: isSuper ? undefined : adminId,
                    isSuperAdmin: isSuper,
                    currentUserId: user.userId,
                    isCurrentUserAdmin: true,
                }),
                prisma_1.prisma.leaveRequest.findMany({
                    where: {
                        status: { in: [client_1.LeaveStatus.APPROVED, client_1.LeaveStatus.PENDING] },
                        startDate: { lte: leaveWindowEnd },
                        endDate: { gte: leaveWindowStart },
                        ...(isSuper ? {} : { user: { adminId } }),
                    },
                    select: {
                        id: true,
                        userId: true,
                        applicantName: true,
                        leaveType: true,
                        status: true,
                        startDate: true,
                        endDate: true,
                        user: {
                            select: {
                                id: true,
                                fullName: true,
                                avatarUrl: true,
                                department: true,
                                jobTitle: true,
                            },
                        },
                    },
                    orderBy: { startDate: 'asc' },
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
                    birthdays,
                    upcomingHolidays,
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
                AnalyticsController.countOverdueTasks({ assigneeId: userId }, now),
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
            // Birthday celebrations are restricted to Sub Admin panel only
            const birthdays = {
                today: [],
                upcoming: [],
            };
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
                    birthdays,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * Workspace Birthday Query and Categorization Helper
     * - Enforces strict multi-tenant workspace isolation
     * - Respects privacy setting `showBirthdayToTeam`
     * - Masks birth year completely (only day and month formatted)
     */
    static async getWorkspaceBirthdays(scope) {
        const { adminId, isSuperAdmin, currentUserId, isCurrentUserAdmin } = scope;
        let whereFilter = {
            status: client_1.AccountStatus.ACTIVE,
            isDeleted: false,
            dateOfBirth: { not: null },
        };
        if (!isSuperAdmin) {
            if (adminId) {
                // Scope strictly to this workspace company
                whereFilter.OR = [{ adminId }, { id: adminId }];
            }
            else {
                whereFilter.id = currentUserId;
            }
        }
        const candidateUsers = await prisma_1.prisma.user.findMany({
            where: whereFilter,
            select: {
                id: true,
                fullName: true,
                avatarUrl: true,
                department: true,
                jobTitle: true,
                dateOfBirth: true,
                showBirthdayToTeam: true,
                timezone: true,
            },
        });
        const now = new Date();
        const currentYear = now.getFullYear();
        const currentMonth = now.getMonth();
        const currentDay = now.getDate();
        const todayMidnight = new Date(currentYear, currentMonth, currentDay).getTime();
        const todayBirthdays = [];
        const upcomingBirthdays = [];
        for (const u of candidateUsers) {
            if (!u.dateOfBirth)
                continue;
            // Privacy check: If user opted out of showing birthday to team,
            // only company admins or the user themselves may view it.
            if (!u.showBirthdayToTeam && !isCurrentUserAdmin && !isSuperAdmin && u.id !== currentUserId) {
                continue;
            }
            const dob = new Date(u.dateOfBirth);
            const bMonth = dob.getUTCMonth();
            const bDay = dob.getUTCDate();
            // Formatted date without year (e.g. "Nov 5")
            const birthdayFormatted = new Intl.DateTimeFormat('en-US', {
                month: 'short',
                day: 'numeric',
            }).format(new Date(2000, bMonth, bDay));
            // Calculate next birthday occurrence in local calendar
            let targetBirthdayThisYear = new Date(currentYear, bMonth, bDay);
            if (targetBirthdayThisYear.getTime() < todayMidnight) {
                targetBirthdayThisYear = new Date(currentYear + 1, bMonth, bDay);
            }
            const diffMs = targetBirthdayThisYear.getTime() - todayMidnight;
            const daysRemaining = Math.round(diffMs / (1000 * 60 * 60 * 24));
            if (daysRemaining === 0) {
                todayBirthdays.push({
                    id: u.id,
                    fullName: u.fullName,
                    avatarUrl: u.avatarUrl,
                    department: u.department,
                    jobTitle: u.jobTitle,
                    birthdayFormatted,
                    isToday: true,
                });
            }
            else if (daysRemaining >= 1 && daysRemaining <= 7) {
                upcomingBirthdays.push({
                    id: u.id,
                    fullName: u.fullName,
                    avatarUrl: u.avatarUrl,
                    department: u.department,
                    jobTitle: u.jobTitle,
                    birthdayFormatted,
                    daysRemaining,
                    relativeLabel: daysRemaining === 1 ? 'Tomorrow' : `In ${daysRemaining} days`,
                });
            }
        }
        // Sort upcoming by days remaining ascending
        upcomingBirthdays.sort((a, b) => a.daysRemaining - b.daysRemaining);
        return {
            today: todayBirthdays,
            upcoming: upcomingBirthdays,
        };
    }
}
exports.AnalyticsController = AnalyticsController;
