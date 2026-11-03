"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TaskController = void 0;
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
const TASK_FULL_INCLUDE = {
    project: {
        include: {
            members: {
                select: { userId: true },
            },
        },
    },
    assignee: {
        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true, adminId: true, userCode: true },
    },
    initialAssignee: {
        select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true, userCode: true },
    },
    creator: {
        select: { id: true, fullName: true, email: true },
    },
    checklists: {
        orderBy: { sortOrder: 'asc' },
    },
    comments: {
        include: {
            author: {
                select: { id: true, fullName: true, avatarUrl: true },
            },
        },
        orderBy: { createdAt: 'asc' },
    },
    activities: {
        include: {
            actor: {
                select: { id: true, fullName: true },
            },
        },
        orderBy: { createdAt: 'desc' },
    },
    reports: {
        include: {
            submitter: {
                select: { id: true, fullName: true, avatarUrl: true },
            },
            reviewer: {
                select: { id: true, fullName: true },
            },
        },
        orderBy: { createdAt: 'desc' },
    },
    attachments: true,
};
class TaskController {
    // List tasks with filtering (status, priority, project, assignee) and search
    static async listTasks(req, res, next) {
        try {
            const user = req.user;
            const status = req.query.status;
            const priority = req.query.priority;
            const projectId = req.query.projectId;
            const assigneeId = req.query.assigneeId;
            const rawSearch = req.query.search;
            const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
            const conditions = [];
            // Multi-tenant Company Isolation
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    // Company Admin: only tasks belonging to this admin's workspace
                    conditions.push({
                        OR: [
                            { creatorId: user.userId },
                            { assignee: { adminId: user.userId } },
                            { project: { creatorId: user.userId } },
                            { project: { ownerId: user.userId } },
                        ],
                    });
                    if (assigneeId && assigneeId !== 'undefined') {
                        conditions.push({ assigneeId });
                    }
                }
                else {
                    // Regular user: tasks assigned to them OR in projects they belong to
                    conditions.push({
                        OR: [
                            { assigneeId: user.userId },
                            {
                                project: {
                                    members: {
                                        some: { userId: user.userId },
                                    },
                                },
                            },
                        ],
                    });
                }
            }
            else if (assigneeId && assigneeId !== 'undefined') {
                conditions.push({ assigneeId });
            }
            if (status && status !== 'undefined' && Object.values(client_1.TaskStatus).includes(status)) {
                conditions.push({ status: status });
            }
            if (priority && priority !== 'undefined' && Object.values(client_1.TaskPriority).includes(priority)) {
                conditions.push({ priority: priority });
            }
            if (projectId && projectId !== 'undefined') {
                conditions.push({ projectId });
            }
            if (search) {
                conditions.push({
                    OR: [
                        { title: { contains: search, mode: 'insensitive' } },
                        { description: { contains: search, mode: 'insensitive' } },
                    ],
                });
            }
            const where = conditions.length > 0 ? { AND: conditions } : {};
            const tasks = await prisma_1.prisma.task.findMany({
                where,
                include: {
                    project: {
                        select: { id: true, name: true },
                    },
                    assignee: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, userCode: true },
                    },
                    initialAssignee: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true, userCode: true },
                    },
                    creator: {
                        select: { id: true, fullName: true },
                    },
                    _count: {
                        select: {
                            checklists: true,
                            comments: true,
                            reports: true,
                        },
                    },
                },
                orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }, { createdAt: 'desc' }],
            });
            res.json({
                success: true,
                data: { tasks },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get task details by ID
    static async getTask(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id },
                include: TASK_FULL_INCLUDE,
            });
            if (!task) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Task not found' },
                });
                return;
            }
            // Authorization check (Company data isolation)
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    const belongsToCompany = task.creatorId === user.userId ||
                        task.assignee?.adminId === user.userId ||
                        task.project?.creatorId === user.userId ||
                        task.project?.ownerId === user.userId;
                    if (!belongsToCompany) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. This task does not belong to your company.' },
                        });
                        return;
                    }
                }
                else {
                    const isAssignee = task.assigneeId === user.userId;
                    const isProjectMember = task.project?.members.some((m) => m.userId === user.userId);
                    if (!isAssignee && !isProjectMember) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. You do not have permission to view this task.' },
                        });
                        return;
                    }
                }
            }
            res.json({
                success: true,
                data: { task },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Create task
    static async createTask(req, res, next) {
        try {
            const { title, description, projectId, assigneeId, priority, dueDate, startDate, checklists } = req.body;
            const operator = req.user;
            // Company isolation: verify assignee belongs to company and is not an administrator
            if (assigneeId && !operator.isSuperAdmin) {
                const targetAssignee = await prisma_1.prisma.user.findFirst({
                    where: {
                        id: assigneeId,
                        role: { not: client_1.Role.ADMIN },
                        isSuperAdmin: false,
                        adminId: operator.userId,
                    },
                });
                if (!targetAssignee) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Tasks can only be assigned to workspace team members, not administrators.' },
                    });
                    return;
                }
            }
            // Company isolation: verify project belongs to company
            if (projectId && !operator.isSuperAdmin) {
                const project = await prisma_1.prisma.project.findFirst({
                    where: {
                        id: projectId,
                        OR: [
                            { creatorId: operator.userId },
                            { ownerId: operator.userId },
                        ],
                    },
                });
                if (!project) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Project must belong to your company.' },
                    });
                    return;
                }
            }
            const task = await prisma_1.prisma.task.create({
                data: {
                    title: title.trim(),
                    description: description?.trim() || null,
                    projectId: projectId || null,
                    assigneeId: assigneeId || null,
                    initialAssigneeId: assigneeId || null,
                    forwardHistory: [],
                    creatorId: operator.userId,
                    priority: priority || client_1.TaskPriority.MEDIUM,
                    status: client_1.TaskStatus.TODO,
                    dueDate: dueDate ? new Date(dueDate) : null,
                    startDate: startDate ? new Date(startDate) : null,
                    progress: 0,
                },
            });
            // Create checklists if provided
            if (Array.isArray(checklists) && checklists.length > 0) {
                for (let i = 0; i < checklists.length; i++) {
                    const item = checklists[i];
                    if (item && item.title) {
                        await prisma_1.prisma.taskChecklistItem.create({
                            data: {
                                taskId: task.id,
                                title: item.title.trim(),
                                sortOrder: i,
                            },
                        });
                    }
                }
            }
            // Log activity
            await prisma_1.prisma.taskActivity.create({
                data: {
                    taskId: task.id,
                    actorId: req.user.userId,
                    action: 'TASK_CREATED',
                    details: { title: task.title, priority: task.priority },
                },
            });
            // Notify assignee if assigned (and not self)
            if (assigneeId && assigneeId !== operator.userId) {
                await notification_service_1.NotificationService.create({
                    userId: assigneeId,
                    actorId: operator.userId,
                    title: 'New Task Assigned',
                    message: `You were assigned the task: "${task.title}"`,
                    type: client_1.NotificationType.TASK_ASSIGNED,
                    link: `/tasks/${task.id}`,
                    priority: task.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
                    metadata: { taskId: task.id },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'TASK_CREATED',
                entityType: 'TASK',
                entityId: task.id,
                metadata: { title: task.title, assigneeId },
                req,
            });
            // Real-time WebSocket broadcast to company workspace & Master Admin
            const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'task:created', task);
            res.status(201).json({
                success: true,
                data: { task },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Update task (Admin or permitted fields by Assignee)
    static async updateTask(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const { title, description, projectId, assigneeId, priority, status, dueDate, startDate, progress } = req.body;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id },
                include: {
                    assignee: { select: { id: true, adminId: true } },
                    project: { select: { id: true, creatorId: true, ownerId: true } },
                },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            const isAdmin = user.role === client_1.Role.ADMIN;
            const isAssignee = task.assigneeId === user.userId;
            if (!isAdmin && !isAssignee) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Permission denied. Only Admin or task assignee can update this task.' },
                });
                return;
            }
            // Company isolation: Company Admin can only update tasks within their authorized company
            if (!user.isSuperAdmin && isAdmin) {
                const belongsToCompany = task.creatorId === user.userId ||
                    task.assignee?.adminId === user.userId ||
                    task.project?.creatorId === user.userId ||
                    task.project?.ownerId === user.userId;
                if (!belongsToCompany) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only update tasks belonging to your company.' },
                    });
                    return;
                }
                if (assigneeId && assigneeId !== task.assigneeId) {
                    const validAssignee = await prisma_1.prisma.user.findFirst({
                        where: {
                            id: assigneeId,
                            OR: [
                                { adminId: user.userId },
                                { id: user.userId },
                            ],
                        },
                    });
                    if (!validAssignee) {
                        res.status(400).json({
                            success: false,
                            error: { message: 'Assigned employee must belong to your company.' },
                        });
                        return;
                    }
                }
            }
            // Assignee permissions: can only update status (within allowed values) and progress
            let updateData = {};
            if (isAdmin) {
                if (title !== undefined)
                    updateData.title = title.trim();
                if (description !== undefined)
                    updateData.description = description ? description.trim() : null;
                if (projectId !== undefined)
                    updateData.projectId = projectId || null;
                if (assigneeId !== undefined)
                    updateData.assigneeId = assigneeId || null;
                if (priority !== undefined)
                    updateData.priority = priority;
                if (dueDate !== undefined)
                    updateData.dueDate = dueDate ? new Date(dueDate) : null;
                if (startDate !== undefined)
                    updateData.startDate = startDate ? new Date(startDate) : null;
                if (progress !== undefined)
                    updateData.progress = Math.min(100, Math.max(0, parseInt(progress, 10)));
                if (status !== undefined) {
                    if (status === client_1.TaskStatus.COMPLETED) {
                        const uncompletedChecklists = await prisma_1.prisma.taskChecklistItem.count({
                            where: { taskId: id, isCompleted: false },
                        });
                        if (uncompletedChecklists > 0) {
                            res.status(400).json({
                                success: false,
                                error: {
                                    message: `Cannot mark task as completed. All checklist items (${uncompletedChecklists} remaining) must be completed first.`,
                                },
                            });
                            return;
                        }
                        updateData.completedAt = new Date();
                        updateData.progress = 100;
                    }
                    else {
                        updateData.completedAt = null;
                        if (status === client_1.TaskStatus.TODO) {
                            updateData.progress = 0;
                            updateData.startedAt = null;
                        }
                        else if (task.status === client_1.TaskStatus.COMPLETED && progress === undefined) {
                            // Reverted from COMPLETED to IN_PROGRESS or IN_REVIEW
                            const totalItems = await prisma_1.prisma.taskChecklistItem.count({ where: { taskId: id } });
                            if (totalItems > 0) {
                                const completedItems = await prisma_1.prisma.taskChecklistItem.count({ where: { taskId: id, isCompleted: true } });
                                updateData.progress = Math.round((completedItems / totalItems) * 100);
                            }
                            else {
                                updateData.progress = status === client_1.TaskStatus.IN_REVIEW ? 80 : 0;
                            }
                        }
                    }
                    updateData.status = status;
                }
            }
            else {
                // User (Assignee)
                if (progress !== undefined) {
                    updateData.progress = Math.min(100, Math.max(0, parseInt(progress, 10)));
                }
                if (status !== undefined) {
                    // Users cannot directly mark tasks COMPLETED or CANCELLED (that requires Admin review/approval)
                    if (status === client_1.TaskStatus.COMPLETED || status === client_1.TaskStatus.CANCELLED) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Only an Administrator can approve and mark tasks as Completed or Cancelled.' },
                        });
                        return;
                    }
                    updateData.status = status;
                }
            }
            // Record activity
            await prisma_1.prisma.taskActivity.create({
                data: {
                    taskId: id,
                    actorId: user.userId,
                    action: 'TASK_UPDATED',
                    details: updateData,
                },
            });
            const updatedTask = await prisma_1.prisma.task.update({
                where: { id },
                data: updateData,
                include: TASK_FULL_INCLUDE,
            });
            // Notify if reassigned (and not self)
            if (isAdmin && assigneeId && assigneeId !== task.assigneeId && assigneeId !== user.userId) {
                await notification_service_1.NotificationService.create({
                    userId: assigneeId,
                    actorId: user.userId,
                    title: 'Task Reassigned',
                    message: `You were assigned the task: "${updatedTask.title}"`,
                    type: client_1.NotificationType.TASK_REASSIGNED,
                    link: `/tasks/${updatedTask.id}`,
                    priority: updatedTask.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
                    metadata: { taskId: updatedTask.id },
                });
            }
            // Real-time WebSocket broadcast for task update
            const effectiveCompanyId = user.isSuperAdmin ? null : (user.role === 'ADMIN' ? user.userId : (user.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'task:updated', updatedTask);
            res.json({
                success: true,
                data: { task: updatedTask },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Toggle checklist item
    static async toggleChecklistItem(req, res, next) {
        try {
            const itemId = req.params.itemId;
            const { isCompleted } = req.body;
            const item = await prisma_1.prisma.taskChecklistItem.findUnique({
                where: { id: itemId },
                include: { task: true },
            });
            if (!item) {
                res.status(404).json({ success: false, error: { message: 'Checklist item not found' } });
                return;
            }
            const updated = await prisma_1.prisma.taskChecklistItem.update({
                where: { id: itemId },
                data: { isCompleted },
            });
            // Recalculate progress for task based on checklists if not completed
            const totalCount = await prisma_1.prisma.taskChecklistItem.count({ where: { taskId: item.taskId } });
            const completedCount = await prisma_1.prisma.taskChecklistItem.count({ where: { taskId: item.taskId, isCompleted: true } });
            const calculatedProgress = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
            if (item.task.status !== client_1.TaskStatus.COMPLETED && item.task.status !== client_1.TaskStatus.TODO) {
                await prisma_1.prisma.task.update({
                    where: { id: item.taskId },
                    data: { progress: calculatedProgress },
                });
            }
            res.json({
                success: true,
                data: { item: updated, progress: calculatedProgress },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Toggle all checklist items for a task
    static async toggleAllChecklistItems(req, res, next) {
        try {
            const taskId = req.params.id;
            const { isCompleted } = req.body;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id: taskId },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            await prisma_1.prisma.taskChecklistItem.updateMany({
                where: { taskId },
                data: { isCompleted: Boolean(isCompleted) },
            });
            const calculatedProgress = Boolean(isCompleted) ? 100 : 0;
            if (task.status !== client_1.TaskStatus.COMPLETED && task.status !== client_1.TaskStatus.TODO) {
                await prisma_1.prisma.task.update({
                    where: { id: taskId },
                    data: { progress: calculatedProgress },
                });
            }
            const checklists = await prisma_1.prisma.taskChecklistItem.findMany({
                where: { taskId },
                orderBy: { sortOrder: 'asc' },
            });
            res.json({
                success: true,
                data: { checklists, progress: calculatedProgress },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Add comment to task
    static async addComment(req, res, next) {
        try {
            const id = req.params.id;
            const { content } = req.body;
            if (!content || !content.trim()) {
                res.status(400).json({ success: false, error: { message: 'Comment content cannot be empty' } });
                return;
            }
            const comment = await prisma_1.prisma.taskComment.create({
                data: {
                    taskId: id,
                    authorId: req.user.userId,
                    content: content.trim(),
                },
                include: {
                    author: {
                        select: { id: true, fullName: true, avatarUrl: true },
                    },
                },
            });
            res.status(201).json({
                success: true,
                data: { comment },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Start task (Assignee marks task as started/in-progress)
    static async startTask(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id },
                include: {
                    assignee: { select: { id: true, fullName: true } },
                    creator: { select: { id: true, fullName: true } },
                },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            const isAssignee = task.assigneeId === user.userId;
            if (!isAssignee) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only the assigned team member can start this task.' },
                });
                return;
            }
            const now = new Date();
            // Log Activity first so it's included in the task activities
            await prisma_1.prisma.taskActivity.create({
                data: {
                    taskId: id,
                    actorId: user.userId,
                    action: 'TASK_STARTED',
                    details: {
                        startedAt: now.toISOString(),
                        startedBy: user.fullName,
                    },
                },
            });
            const updatedTask = await prisma_1.prisma.task.update({
                where: { id },
                data: {
                    status: client_1.TaskStatus.IN_PROGRESS,
                    startedAt: task.startedAt || now,
                },
                include: TASK_FULL_INCLUDE,
            });
            // Notify task creator if creator !== current user
            if (task.creatorId !== user.userId) {
                await notification_service_1.NotificationService.create({
                    userId: task.creatorId,
                    title: 'Task Started',
                    message: `${user.fullName} has started working on "${task.title}"`,
                    type: client_1.NotificationType.TASK_STATUS_CHANGED,
                    link: `/tasks/${task.id}`,
                    metadata: { taskId: task.id },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'TASK_STARTED',
                entityType: 'TASK',
                entityId: task.id,
                metadata: { title: task.title, startedAt: now },
                req,
            });
            const effectiveCompanyId = user.isSuperAdmin ? null : (user.role === 'ADMIN' ? user.userId : (user.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'task:updated', updatedTask);
            res.json({
                success: true,
                data: { task: updatedTask },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Undo start task (Revert task from in-progress back to to-do)
    static async undoStartTask(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id },
                include: {
                    assignee: { select: { id: true, fullName: true } },
                    creator: { select: { id: true, fullName: true } },
                },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            const isAssignee = task.assigneeId === user.userId;
            if (!isAssignee) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only the assigned team member can undo starting this task.' },
                });
                return;
            }
            if (task.status === client_1.TaskStatus.COMPLETED || task.status === client_1.TaskStatus.CANCELLED) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Cannot undo start on a completed or cancelled task.' },
                });
                return;
            }
            // Log Activity first so it's included in the task activities
            await prisma_1.prisma.taskActivity.create({
                data: {
                    taskId: id,
                    actorId: user.userId,
                    action: 'TASK_START_UNDONE',
                    details: {
                        undoneAt: new Date().toISOString(),
                        undoneBy: user.fullName,
                    },
                },
            });
            const updatedTask = await prisma_1.prisma.task.update({
                where: { id },
                data: {
                    status: client_1.TaskStatus.TODO,
                    startedAt: null,
                    progress: 0,
                },
                include: TASK_FULL_INCLUDE,
            });
            // Notify task creator if creator !== current user
            if (task.creatorId !== user.userId) {
                await notification_service_1.NotificationService.create({
                    userId: task.creatorId,
                    title: 'Task Start Reverted',
                    message: `${user.fullName} reverted task "${task.title}" back to To Do`,
                    type: client_1.NotificationType.TASK_STATUS_CHANGED,
                    link: `/tasks/${task.id}`,
                    metadata: { taskId: task.id },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'TASK_START_UNDONE',
                entityType: 'TASK',
                entityId: task.id,
                metadata: { title: task.title },
                req,
            });
            const effectiveCompanyId = user.isSuperAdmin ? null : (user.role === 'ADMIN' ? user.userId : (user.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'task:updated', updatedTask);
            res.json({
                success: true,
                data: { task: updatedTask },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Forward task to another team member (Assignee or Admin)
    static async forwardTask(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const { toUserId, reason } = req.body;
            if (!toUserId) {
                res.status(400).json({ success: false, error: { message: 'Target team member to forward to is required' } });
                return;
            }
            const task = await prisma_1.prisma.task.findUnique({
                where: { id },
                include: {
                    assignee: { select: { id: true, fullName: true } },
                    creator: { select: { id: true, fullName: true } },
                },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            const isAdmin = user.role === client_1.Role.ADMIN;
            const isAssignee = task.assigneeId === user.userId;
            if (!isAdmin && !isAssignee) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only the current assignee or Admin can forward this task.' },
                });
                return;
            }
            if (toUserId === task.assigneeId) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Task is already assigned to this team member.' },
                });
                return;
            }
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id: toUserId },
                select: { id: true, fullName: true, email: true, status: true, adminId: true, role: true, isSuperAdmin: true, userCode: true },
            });
            if (!targetUser || targetUser.status !== 'ACTIVE') {
                res.status(400).json({
                    success: false,
                    error: { message: 'Target team member is invalid or not active.' },
                });
                return;
            }
            // Tasks can only be forwarded to regular team members, not administrators
            if (targetUser.role === client_1.Role.ADMIN || targetUser.isSuperAdmin) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Tasks can only be forwarded to workspace team members, not administrators.' },
                });
                return;
            }
            // Company isolation: Ensure target user belongs to the same company
            if (!user.isSuperAdmin) {
                if (isAdmin) {
                    const isUnderThisAdmin = targetUser.adminId === user.userId || targetUser.id === user.userId;
                    if (!isUnderThisAdmin) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Cannot forward task to an employee of another company.' },
                        });
                        return;
                    }
                }
                else {
                    const currentUserRecord = await prisma_1.prisma.user.findUnique({
                        where: { id: user.userId },
                        select: { adminId: true },
                    });
                    const adminId = currentUserRecord?.adminId;
                    const isSameCompany = targetUser.id === adminId || (adminId && targetUser.adminId === adminId);
                    if (!isSameCompany) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Cannot forward task outside your company.' },
                        });
                        return;
                    }
                }
            }
            const fromUserName = task.assignee?.fullName || user.fullName;
            const initialAssigneeId = task.initialAssigneeId || task.assigneeId || user.userId;
            // Parse existing forwardHistory
            let history = [];
            if (Array.isArray(task.forwardHistory)) {
                history = [...task.forwardHistory];
            }
            else if (typeof task.forwardHistory === 'string') {
                try {
                    history = JSON.parse(task.forwardHistory);
                }
                catch {
                    history = [];
                }
            }
            const forwardEntry = {
                fromUserId: task.assigneeId || user.userId,
                fromUserName,
                toUserId: targetUser.id,
                toUserName: targetUser.fullName,
                reason: reason?.trim() || 'Forwarded to colleague',
                forwardedAt: new Date().toISOString(),
                forwardedByRole: user.role,
            };
            history.push(forwardEntry);
            // Log Activity first so it's included in the task activities
            await prisma_1.prisma.taskActivity.create({
                data: {
                    taskId: id,
                    actorId: user.userId,
                    action: 'TASK_FORWARDED',
                    details: forwardEntry,
                },
            });
            const updatedTask = await prisma_1.prisma.task.update({
                where: { id },
                data: {
                    assigneeId: targetUser.id,
                    initialAssigneeId,
                    forwardHistory: history,
                },
                include: TASK_FULL_INCLUDE,
            });
            // Notify new assignee
            await notification_service_1.NotificationService.create({
                userId: targetUser.id,
                title: 'Task Forwarded to You',
                message: `${fromUserName} forwarded task: "${task.title}" to you${reason ? ' (' + reason.trim() + ')' : ''}`,
                type: client_1.NotificationType.TASK_REASSIGNED,
                link: `/tasks/${task.id}`,
                priority: task.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
                metadata: { taskId: task.id, forwardedBy: fromUserName },
            });
            // Notify task creator if creator !== current user and creator !== targetUser
            if (task.creatorId !== user.userId && task.creatorId !== targetUser.id) {
                await notification_service_1.NotificationService.create({
                    userId: task.creatorId,
                    title: 'Task Forwarded by Assignee',
                    message: `${fromUserName} forwarded task "${task.title}" to ${targetUser.fullName}${reason ? ' (' + reason.trim() + ')' : ''}`,
                    type: client_1.NotificationType.TASK_STATUS_CHANGED,
                    link: `/tasks/${task.id}`,
                    metadata: { taskId: task.id },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'TASK_FORWARDED',
                entityType: 'TASK',
                entityId: task.id,
                metadata: forwardEntry,
                req,
            });
            const effectiveCompanyId = user.isSuperAdmin ? null : (user.role === 'ADMIN' ? user.userId : (user.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'task:updated', updatedTask);
            res.json({
                success: true,
                data: { task: updatedTask },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Delete task
    static async deleteTask(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const task = await prisma_1.prisma.task.findUnique({
                where: { id },
            });
            if (!task) {
                res.status(404).json({ success: false, error: { message: 'Task not found' } });
                return;
            }
            // Only the creator of the task can delete it
            if (task.creatorId !== user.userId) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Access denied. Only the creator of this task can delete it.' },
                });
                return;
            }
            await prisma_1.prisma.task.delete({ where: { id } });
            await audit_service_1.AuditService.log({
                actorId: user.userId,
                action: 'TASK_DELETED',
                entityType: 'TASK',
                entityId: id,
                metadata: { title: task.title },
                req,
            });
            const effectiveCompanyId = user.isSuperAdmin ? null : (user.role === 'ADMIN' ? user.userId : (user.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'task:deleted', { id, title: task.title });
            res.json({
                success: true,
                data: { message: `Task "${task.title}" deleted successfully.` },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.TaskController = TaskController;
