"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReportController = void 0;
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
class ReportController {
    // List reports (Company Admin sees company reports; User sees reports they submitted)
    static async listReports(req, res, next) {
        try {
            const user = req.user;
            const status = req.query.status;
            const taskId = req.query.taskId;
            const andConditions = [];
            // Multi-tenant Company Isolation
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    andConditions.push({
                        OR: [
                            { submitter: { adminId: user.userId } },
                            { task: { creatorId: user.userId } },
                            { task: { project: { creatorId: user.userId } } },
                        ],
                    });
                }
                else {
                    andConditions.push({ submitterId: user.userId });
                }
            }
            if (status && status !== 'undefined' && Object.values(client_1.ReportStatus).includes(status)) {
                andConditions.push({ status: status });
            }
            if (taskId && taskId !== 'undefined' && taskId.trim()) {
                andConditions.push({ taskId: taskId.trim() });
            }
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const reports = await prisma_1.prisma.report.findMany({
                where,
                include: {
                    task: {
                        select: { id: true, title: true, priority: true, project: { select: { id: true, name: true } } },
                    },
                    submitter: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true },
                    },
                    reviewer: {
                        select: { id: true, fullName: true },
                    },
                    evidence: true,
                },
                orderBy: { createdAt: 'desc' },
            });
            res.json({
                success: true,
                data: { reports },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get report details
    static async getReport(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const report = await prisma_1.prisma.report.findUnique({
                where: { id },
                include: {
                    task: {
                        include: {
                            project: { select: { id: true, name: true, creatorId: true } },
                        },
                    },
                    submitter: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true, adminId: true },
                    },
                    reviewer: {
                        select: { id: true, fullName: true },
                    },
                    evidence: true,
                },
            });
            if (!report) {
                res.status(404).json({ success: false, error: { message: 'Report not found' } });
                return;
            }
            // Multi-tenant Company Authorization Check:
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    const belongsToCompany = report.submitter?.adminId === user.userId ||
                        report.task?.creatorId === user.userId ||
                        report.task?.project?.creatorId === user.userId;
                    if (!belongsToCompany) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. This report does not belong to your company.' },
                        });
                        return;
                    }
                }
                else if (report.submitterId !== user.userId) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You do not have permission to view this report.' },
                    });
                    return;
                }
            }
            res.json({
                success: true,
                data: { report },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // User: Submit a new progress report / completion evidence
    static async submitReport(req, res, next) {
        try {
            const { taskId, title, description, progressReported, evidence } = req.body;
            const user = req.user;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id: taskId },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            // Check authorization: User must be assignee or Admin
            if (user.role !== client_1.Role.ADMIN && task.assigneeId !== user.userId) {
                res.status(403).json({
                    success: false,
                    error: { message: 'You can only submit reports for tasks assigned to you.' },
                });
                return;
            }
            // Check that all checklist items are completed before allowing report submission
            const uncompletedChecklists = await prisma_1.prisma.taskChecklistItem.count({
                where: { taskId, isCompleted: false },
            });
            if (uncompletedChecklists > 0) {
                res.status(400).json({
                    success: false,
                    error: {
                        message: `Cannot submit report. All checklist items (${uncompletedChecklists} remaining) must be completed first.`,
                    },
                });
                return;
            }
            const parsedProgress = Math.min(100, Math.max(0, parseInt(progressReported, 10) || 0));
            // Transaction: create report, create evidence, set task to IN_REVIEW
            const [report] = await prisma_1.prisma.$transaction([
                prisma_1.prisma.report.create({
                    data: {
                        title: title.trim(),
                        description: description.trim(),
                        taskId,
                        submitterId: user.userId,
                        status: client_1.ReportStatus.SUBMITTED,
                        progressReported: parsedProgress,
                        evidence: {
                            create: (evidence || []).map((e) => ({
                                fileKey: e.fileKey,
                                fileName: e.fileName,
                                fileSize: e.fileSize || 0,
                                mimeType: e.mimeType || 'application/octet-stream',
                                fileUrl: e.fileUrl,
                            })),
                        },
                    },
                    include: {
                        evidence: true,
                    },
                }),
                prisma_1.prisma.task.update({
                    where: { id: taskId },
                    data: {
                        status: client_1.TaskStatus.IN_REVIEW,
                        progress: parsedProgress,
                    },
                }),
            ]);
            // Notify Workspace Company Admin (if submitter is not the admin; NEVER notify Master Admin)
            const submitterUser = await prisma_1.prisma.user.findUnique({
                where: { id: user.userId },
                select: { adminId: true },
            });
            let targetAdminId = submitterUser?.adminId;
            if (!targetAdminId && task.creatorId) {
                const creator = await prisma_1.prisma.user.findUnique({
                    where: { id: task.creatorId },
                    select: { id: true, role: true, isSuperAdmin: true },
                });
                if (creator && creator.role === client_1.Role.ADMIN && !creator.isSuperAdmin) {
                    targetAdminId = creator.id;
                }
            }
            if (!targetAdminId) {
                const workspaceAdmin = await prisma_1.prisma.user.findFirst({
                    where: {
                        role: client_1.Role.ADMIN,
                        isSuperAdmin: false,
                        isDeleted: false,
                    },
                });
                targetAdminId = workspaceAdmin?.id;
            }
            if (targetAdminId && targetAdminId !== user.userId) {
                await notification_service_1.NotificationService.create({
                    userId: targetAdminId,
                    actorId: user.userId,
                    title: 'Report Submitted For Review',
                    message: `${user.fullName} submitted report "${report.title}" for task "${task.title}".`,
                    type: client_1.NotificationType.REPORT_SUBMITTED,
                    link: `/reports`,
                    priority: 'HIGH',
                    metadata: { reportId: report.id, taskId: task.id },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'REPORT_SUBMITTED',
                entityType: 'REPORT',
                entityId: report.id,
                metadata: { taskId, title: report.title },
                req,
            });
            res.status(201).json({
                success: true,
                data: { report },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Review report (Approve / Request Changes / Reject)
    static async reviewReport(req, res, next) {
        try {
            const id = req.params.id;
            const { status, feedback } = req.body;
            const user = req.user;
            // Enforce: User cannot approve their own report
            const report = await prisma_1.prisma.report.findUnique({
                where: { id },
                include: {
                    task: { include: { project: true } },
                    submitter: { select: { adminId: true } },
                },
            });
            if (!report) {
                res.status(404).json({ success: false, error: { message: 'Report not found' } });
                return;
            }
            // Multi-tenant check: Company Admin can only review reports of their company
            if (!user.isSuperAdmin) {
                const belongsToCompany = report.submitter?.adminId === user.userId ||
                    report.task?.creatorId === user.userId ||
                    report.task?.project?.creatorId === user.userId;
                if (!belongsToCompany) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only review reports for tasks within your company.' },
                    });
                    return;
                }
            }
            if (report.submitterId === user.userId) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Conflict of interest: You cannot approve or review your own report.' },
                });
                return;
            }
            if (![client_1.ReportStatus.APPROVED, client_1.ReportStatus.REJECTED, client_1.ReportStatus.CHANGES_REQUESTED].includes(status)) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Invalid review status. Must be APPROVED, REJECTED, or CHANGES_REQUESTED.' },
                });
                return;
            }
            // Determine task status based on review decision
            let taskUpdate = {};
            if (status === client_1.ReportStatus.APPROVED) {
                const uncompletedChecklists = await prisma_1.prisma.taskChecklistItem.count({
                    where: { taskId: report.taskId, isCompleted: false },
                });
                if (uncompletedChecklists > 0) {
                    res.status(400).json({
                        success: false,
                        error: {
                            message: `Cannot approve report and complete task. All checklist items (${uncompletedChecklists} remaining) must be completed first.`,
                        },
                    });
                    return;
                }
                taskUpdate = {
                    status: client_1.TaskStatus.COMPLETED,
                    progress: 100,
                    completedAt: new Date(),
                };
            }
            else if (status === client_1.ReportStatus.CHANGES_REQUESTED) {
                taskUpdate = {
                    status: client_1.TaskStatus.IN_PROGRESS,
                };
            }
            else if (status === client_1.ReportStatus.REJECTED) {
                taskUpdate = {
                    status: client_1.TaskStatus.IN_PROGRESS,
                };
            }
            // Update report and task transactionally
            const [updatedReport] = await prisma_1.prisma.$transaction([
                prisma_1.prisma.report.update({
                    where: { id },
                    data: {
                        status,
                        feedback: feedback?.trim() || null,
                        reviewerId: user.userId,
                        reviewedAt: new Date(),
                    },
                    include: {
                        reviewer: { select: { id: true, fullName: true } },
                    },
                }),
                prisma_1.prisma.task.update({
                    where: { id: report.taskId },
                    data: taskUpdate,
                }),
            ]);
            // Notify report submitter
            const notifType = status === client_1.ReportStatus.APPROVED
                ? client_1.NotificationType.REPORT_APPROVED
                : status === client_1.ReportStatus.REJECTED
                    ? client_1.NotificationType.REPORT_REJECTED
                    : client_1.NotificationType.REPORT_CHANGES_REQUESTED;
            if (report.submitterId !== user.userId) {
                await notification_service_1.NotificationService.create({
                    userId: report.submitterId,
                    actorId: user.userId,
                    title: `Report ${status.replace('_', ' ')}`,
                    message: `Your report "${report.title}" was ${status.toLowerCase().replace('_', ' ')} by the Admin. ${feedback ? `Feedback: "${feedback}"` : ''}`,
                    type: notifType,
                    link: `/tasks/${report.taskId}`,
                    priority: status === client_1.ReportStatus.APPROVED ? 'NORMAL' : 'HIGH',
                    metadata: { reportId: id, taskId: report.taskId },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: `REPORT_REVIEWED_${status}`,
                entityType: 'REPORT',
                entityId: id,
                metadata: { decision: status, feedback },
                req,
            });
            res.json({
                success: true,
                data: { report: updatedReport },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // List users with task summary counts for the Reports directory
    static async getUserSummaries(req, res, next) {
        try {
            const user = req.user;
            const rawSearch = req.query.search;
            const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
            const department = req.query.department;
            const andConditions = [
                { status: { not: client_1.AccountStatus.SUSPENDED } },
                { role: client_1.Role.USER },
            ];
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    andConditions.push({ adminId: user.userId });
                }
                else {
                    andConditions.push({ id: user.userId });
                }
            }
            else {
                andConditions.push({ isSuperAdmin: false });
            }
            if (department && department !== 'undefined' && department !== 'ALL' && department.trim()) {
                andConditions.push({ department: department.trim() });
            }
            if (search) {
                andConditions.push({
                    OR: [
                        { fullName: { contains: search, mode: 'insensitive' } },
                        { email: { contains: search, mode: 'insensitive' } },
                        { userCode: { contains: search, mode: 'insensitive' } },
                        { department: { contains: search, mode: 'insensitive' } },
                        { jobTitle: { contains: search, mode: 'insensitive' } },
                    ],
                });
            }
            const rawUsers = await prisma_1.prisma.user.findMany({
                where: { AND: andConditions },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    avatarUrl: true,
                    createdAt: true,
                    assignedTasks: {
                        select: {
                            id: true,
                            status: true,
                            dueDate: true,
                        },
                    },
                    submittedReports: {
                        where: {
                            status: { in: [client_1.ReportStatus.SUBMITTED, client_1.ReportStatus.UNDER_REVIEW] },
                        },
                        select: { id: true },
                    },
                    _count: {
                        select: {
                            submittedReports: true,
                        },
                    },
                },
                orderBy: { fullName: 'asc' },
            });
            const now = new Date();
            const users = rawUsers.map((u) => {
                const tasks = u.assignedTasks || [];
                const total = tasks.length;
                let completed = 0;
                let inProgress = 0;
                let todo = 0;
                let inReview = 0;
                let blocked = 0;
                let overdue = 0;
                let due = 0;
                for (const t of tasks) {
                    if (t.status === client_1.TaskStatus.COMPLETED) {
                        completed++;
                    }
                    else if (t.status === client_1.TaskStatus.IN_PROGRESS) {
                        inProgress++;
                    }
                    else if (t.status === client_1.TaskStatus.TODO) {
                        todo++;
                    }
                    else if (t.status === client_1.TaskStatus.IN_REVIEW) {
                        inReview++;
                    }
                    else if (t.status === client_1.TaskStatus.BLOCKED) {
                        blocked++;
                    }
                    if (t.status !== client_1.TaskStatus.COMPLETED && t.status !== client_1.TaskStatus.CANCELLED && t.dueDate) {
                        if (new Date(t.dueDate) < now) {
                            overdue++;
                        }
                        else {
                            due++;
                        }
                    }
                }
                const completionRate = total > 0 ? Math.round((completed / total) * 100) : 0;
                return {
                    id: u.id,
                    fullName: u.fullName,
                    email: u.email,
                    userCode: u.userCode,
                    role: u.role,
                    status: u.status,
                    department: u.department,
                    jobTitle: u.jobTitle,
                    avatarUrl: u.avatarUrl,
                    createdAt: u.createdAt,
                    reportCount: u._count.submittedReports,
                    pendingReportCount: u.submittedReports.length,
                    taskStats: {
                        total,
                        completed,
                        inProgress,
                        todo,
                        inReview,
                        blocked,
                        due,
                        overdue,
                        completionRate,
                    },
                };
            });
            const departments = Array.from(new Set(users.map((u) => u.department?.trim()).filter((d) => Boolean(d)))).sort();
            res.json({
                success: true,
                data: { users, departments },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Detailed task & performance report for a specific user
    static async getUserReportDetail(req, res, next) {
        try {
            const user = req.user;
            const userId = req.params.userId;
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    phone: true,
                    avatarUrl: true,
                    adminId: true,
                    createdAt: true,
                },
            });
            if (!targetUser) {
                res.status(404).json({ success: false, error: { message: 'User not found' } });
                return;
            }
            // Company authorization check
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    const belongs = targetUser.id === user.userId || targetUser.adminId === user.userId;
                    if (!belongs) {
                        res.status(403).json({ success: false, error: { message: 'Access denied.' } });
                        return;
                    }
                }
                else if (targetUser.id !== user.userId) {
                    res.status(403).json({ success: false, error: { message: 'Access denied.' } });
                    return;
                }
            }
            const [tasks, reports] = await Promise.all([
                prisma_1.prisma.task.findMany({
                    where: { assigneeId: userId },
                    select: {
                        id: true,
                        title: true,
                        description: true,
                        status: true,
                        priority: true,
                        progress: true,
                        startDate: true,
                        dueDate: true,
                        completedAt: true,
                        createdAt: true,
                        updatedAt: true,
                        project: {
                            select: { id: true, name: true },
                        },
                        attachments: true,
                    },
                    orderBy: { updatedAt: 'desc' },
                }),
                prisma_1.prisma.report.findMany({
                    where: { submitterId: userId },
                    include: {
                        task: {
                            select: { id: true, title: true, project: { select: { id: true, name: true } } },
                        },
                        reviewer: {
                            select: { id: true, fullName: true },
                        },
                        evidence: true,
                    },
                    orderBy: { createdAt: 'desc' },
                }),
            ]);
            const now = new Date();
            const startOfDay = new Date(now);
            startOfDay.setHours(0, 0, 0, 0);
            const endOfDay = new Date(now);
            endOfDay.setHours(23, 59, 59, 999);
            const statusDistribution = {
                TODO: 0,
                IN_PROGRESS: 0,
                IN_REVIEW: 0,
                BLOCKED: 0,
                COMPLETED: 0,
                CANCELLED: 0,
            };
            const priorityDistribution = {
                LOW: 0,
                MEDIUM: 0,
                HIGH: 0,
                URGENT: 0,
            };
            let dueTasks = 0;
            let dueTodayTasks = 0;
            let overdueTasks = 0;
            let onTimeCompleted = 0;
            for (const t of tasks) {
                if (statusDistribution[t.status] !== undefined) {
                    statusDistribution[t.status]++;
                }
                if (priorityDistribution[t.priority] !== undefined) {
                    priorityDistribution[t.priority]++;
                }
                const isActive = t.status !== client_1.TaskStatus.COMPLETED && t.status !== client_1.TaskStatus.CANCELLED;
                if (isActive && t.dueDate) {
                    const due = new Date(t.dueDate);
                    if (due < now) {
                        overdueTasks++;
                    }
                    else {
                        dueTasks++;
                        if (due >= startOfDay && due <= endOfDay) {
                            dueTodayTasks++;
                        }
                    }
                }
                if (t.status === client_1.TaskStatus.COMPLETED) {
                    if (!t.dueDate || (t.completedAt && new Date(t.completedAt) <= new Date(t.dueDate))) {
                        onTimeCompleted++;
                    }
                }
            }
            const totalTasks = tasks.length;
            const completedTasks = statusDistribution.COMPLETED;
            const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
            const onTimeRate = completedTasks > 0 ? Math.round((onTimeCompleted / completedTasks) * 100) : 0;
            // Build last 6 months trend
            const monthlyTrend = [];
            for (let i = 5; i >= 0; i--) {
                const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
                const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
                const label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
                monthlyTrend.push({ key, label, assigned: 0, completed: 0, overdue: 0 });
            }
            const trendMap = new Map(monthlyTrend.map((m) => [m.key, m]));
            for (const t of tasks) {
                const createdKey = `${new Date(t.createdAt).getFullYear()}-${String(new Date(t.createdAt).getMonth() + 1).padStart(2, '0')}`;
                const createdBucket = trendMap.get(createdKey);
                if (createdBucket)
                    createdBucket.assigned++;
                if (t.status === client_1.TaskStatus.COMPLETED && t.completedAt) {
                    const compKey = `${new Date(t.completedAt).getFullYear()}-${String(new Date(t.completedAt).getMonth() + 1).padStart(2, '0')}`;
                    const compBucket = trendMap.get(compKey);
                    if (compBucket)
                        compBucket.completed++;
                }
                const isActiveOverdue = t.status !== client_1.TaskStatus.COMPLETED &&
                    t.status !== client_1.TaskStatus.CANCELLED &&
                    t.dueDate &&
                    new Date(t.dueDate) < now;
                const isCompletedOverdue = (() => {
                    if (t.status !== client_1.TaskStatus.COMPLETED || !t.dueDate)
                        return false;
                    const done = new Date(t.completedAt || t.updatedAt);
                    const due = new Date(t.dueDate);
                    const doneDay = new Date(done.getFullYear(), done.getMonth(), done.getDate()).getTime();
                    const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
                    return doneDay > dueDay;
                })();
                if ((isActiveOverdue || isCompletedOverdue) && t.dueDate) {
                    const dueKey = `${new Date(t.dueDate).getFullYear()}-${String(new Date(t.dueDate).getMonth() + 1).padStart(2, '0')}`;
                    const dueBucket = trendMap.get(dueKey);
                    if (dueBucket)
                        dueBucket.overdue++;
                }
            }
            res.json({
                success: true,
                data: {
                    user: targetUser,
                    metrics: {
                        totalTasks,
                        completedTasks,
                        inProgressTasks: statusDistribution.IN_PROGRESS,
                        todoTasks: statusDistribution.TODO,
                        inReviewTasks: statusDistribution.IN_REVIEW,
                        blockedTasks: statusDistribution.BLOCKED,
                        cancelledTasks: statusDistribution.CANCELLED,
                        dueTasks,
                        dueTodayTasks,
                        overdueTasks,
                        completionRate,
                        onTimeRate,
                        totalReports: reports.length,
                    },
                    statusDistribution,
                    priorityDistribution,
                    monthlyTrend,
                    tasks,
                    reports,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.ReportController = ReportController;
