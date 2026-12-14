"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProjectController = void 0;
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const socket_service_1 = require("../services/socket.service");
const client_1 = require("@prisma/client");
class ProjectController {
    // List projects (Company Admin sees company projects; User sees projects where they are a member)
    static async listProjects(req, res, next) {
        try {
            const user = req.user;
            const status = req.query.status;
            const rawSearch = req.query.search;
            const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
            const andConditions = [];
            // Multi-tenant Company Isolation
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    // Company Admin: only their company's projects (created or owned by this admin)
                    andConditions.push({
                        OR: [
                            { creatorId: user.userId },
                            { ownerId: user.userId },
                        ],
                    });
                }
                else {
                    // Regular user / Supervisor: projects they created/own OR are a member OR have tasks assigned
                    andConditions.push({
                        OR: [
                            { creatorId: user.userId },
                            { ownerId: user.userId },
                            { members: { some: { userId: user.userId } } },
                            { tasks: { some: { assigneeId: user.userId } } },
                        ],
                    });
                }
            }
            if (status && status !== 'undefined' && Object.values(client_1.ProjectStatus).includes(status)) {
                andConditions.push({ status: status });
            }
            if (search) {
                andConditions.push({
                    OR: [
                        { name: { contains: search, mode: 'insensitive' } },
                        { description: { contains: search, mode: 'insensitive' } },
                    ],
                });
            }
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const projects = await prisma_1.prisma.project.findMany({
                where,
                include: {
                    owner: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true },
                    },
                    members: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true },
                            },
                        },
                    },
                    _count: {
                        select: {
                            tasks: true,
                        },
                    },
                    tasks: {
                        select: {
                            assigneeId: true,
                        },
                    },
                },
                orderBy: { updatedAt: 'desc' },
            });
            // Calculate progress for each project based on completed tasks
            const projectsWithProgress = await Promise.all(projects.map(async (project) => {
                const totalTasks = project._count.tasks;
                const completedTasks = await prisma_1.prisma.task.count({
                    where: {
                        projectId: project.id,
                        status: client_1.TaskStatus.COMPLETED,
                    },
                });
                const progressPercentage = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
                const workingIds = new Set();
                for (const m of project.members) {
                    const isOwnerOrCreator = m.userId === project.creatorId || m.userId === project.ownerId || m.role === client_1.ProjectRole.OWNER;
                    if (!isOwnerOrCreator) {
                        workingIds.add(m.userId);
                    }
                }
                for (const t of project.tasks) {
                    if (t.assigneeId) {
                        workingIds.add(t.assigneeId);
                    }
                }
                return {
                    ...project,
                    completedTasksCount: completedTasks,
                    progress: progressPercentage,
                    assignedTeamCount: workingIds.size,
                };
            }));
            res.json({
                success: true,
                data: { projects: projectsWithProgress },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Get project by ID
    static async getProject(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const project = await prisma_1.prisma.project.findUnique({
                where: { id },
                include: {
                    owner: {
                        select: { id: true, fullName: true, email: true, avatarUrl: true },
                    },
                    creator: {
                        select: { id: true, fullName: true, email: true },
                    },
                    members: {
                        include: {
                            user: {
                                select: { id: true, fullName: true, email: true, avatarUrl: true, department: true, jobTitle: true },
                            },
                        },
                    },
                    tasks: {
                        include: {
                            assignee: {
                                select: { id: true, fullName: true, avatarUrl: true, jobTitle: true, department: true },
                            },
                        },
                        orderBy: { createdAt: 'desc' },
                    },
                },
            });
            if (!project) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Project not found' },
                });
                return;
            }
            // Check authorization: SuperAdmin, or Company Admin of this project, or member
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    const isOwnerOrCreator = project.creatorId === user.userId || project.ownerId === user.userId;
                    if (!isOwnerOrCreator) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. This project does not belong to your company.' },
                        });
                        return;
                    }
                }
                else {
                    const isMember = project.members.some((m) => m.userId === user.userId);
                    const hasAssignedTask = project.tasks.some((t) => t.assigneeId === user.userId);
                    if (!isMember && !hasAssignedTask) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. You are not a member of this project.' },
                        });
                        return;
                    }
                }
            }
            const totalTasks = project.tasks.length;
            const completedTasks = project.tasks.filter((t) => t.status === client_1.TaskStatus.COMPLETED).length;
            const progress = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
            res.json({
                success: true,
                data: {
                    project: {
                        ...project,
                        progress,
                        totalTasks,
                        completedTasks,
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Create project
    static async createProject(req, res, next) {
        try {
            const { name, description, status, startDate, targetEndDate, ownerId, memberIds } = req.body;
            const operator = req.user;
            const isCallerSupervisor = operator.role !== client_1.Role.ADMIN && !operator.isSuperAdmin && Boolean(operator.isSupervisor);
            const workspaceAdminId = operator.role === client_1.Role.ADMIN ? operator.userId : (operator.adminId || operator.userId);
            if (isCallerSupervisor && !operator.department?.trim()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Your account must be assigned to a department to create a department project.' },
                });
                return;
            }
            // Validate ownerId belongs to this admin's company if provided
            if (ownerId && !operator.isSuperAdmin) {
                const ownerUser = await prisma_1.prisma.user.findFirst({
                    where: {
                        id: ownerId,
                        OR: [
                            { adminId: workspaceAdminId },
                            { id: workspaceAdminId },
                        ],
                    },
                });
                if (!ownerUser) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Project owner must belong to your company.' },
                    });
                    return;
                }
            }
            const project = await prisma_1.prisma.project.create({
                data: {
                    name: name.trim(),
                    description: description?.trim() || null,
                    status: status || client_1.ProjectStatus.PLANNING,
                    startDate: startDate ? new Date(startDate) : null,
                    targetEndDate: targetEndDate ? new Date(targetEndDate) : null,
                    ownerId: ownerId || null,
                    creatorId: operator.userId,
                },
            });
            // Create associated project group conversation
            await prisma_1.prisma.conversation.create({
                data: {
                    type: client_1.ConversationType.PROJECT,
                    projectId: project.id,
                    title: `${project.name} Chat`,
                },
            });
            // Add members if specified (validate they belong to this company)
            // Do not auto-add the project creator/owner as a team member unless they are working on tasks
            let initialMemberIds = Array.from(new Set(memberIds || []));
            if (!operator.isSuperAdmin && initialMemberIds.length > 0) {
                const validMembers = await prisma_1.prisma.user.findMany({
                    where: {
                        id: { in: initialMemberIds },
                        OR: [
                            { adminId: workspaceAdminId },
                            { id: workspaceAdminId },
                        ],
                        ...(isCallerSupervisor && operator.department
                            ? { department: { equals: operator.department.trim(), mode: 'insensitive' } }
                            : {}),
                    },
                    select: { id: true },
                });
                const validSet = new Set(validMembers.map((m) => m.id));
                if (isCallerSupervisor && initialMemberIds.some((id) => !validSet.has(id))) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Supervisors can only assign members from their own department.' },
                    });
                    return;
                }
                initialMemberIds = initialMemberIds.filter((id) => validSet.has(id));
            }
            for (const mId of initialMemberIds) {
                await prisma_1.prisma.projectMembership.create({
                    data: {
                        projectId: project.id,
                        userId: mId,
                        role: mId === operator.userId ? client_1.ProjectRole.OWNER : client_1.ProjectRole.MEMBER,
                    },
                });
            }
            await audit_service_1.AuditService.log({
                actorId: operator.userId,
                action: 'PROJECT_CREATED',
                entityType: 'PROJECT',
                entityId: project.id,
                metadata: { name: project.name },
                req,
            });
            const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'project:created', project);
            res.status(201).json({
                success: true,
                data: { project },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Update project details
    static async updateProject(req, res, next) {
        try {
            const id = req.params.id;
            const { name, description, status, startDate, targetEndDate, ownerId } = req.body;
            const operator = req.user;
            const existing = await prisma_1.prisma.project.findUnique({ where: { id } });
            if (!existing) {
                res.status(404).json({ success: false, error: { message: 'Project not found' } });
                return;
            }
            // Multi-tenant authorization
            if (!operator.isSuperAdmin) {
                const isOwnerOrCreator = existing.creatorId === operator.userId || existing.ownerId === operator.userId;
                if (!isOwnerOrCreator) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only update projects within your authorized company.' },
                    });
                    return;
                }
            }
            const updated = await prisma_1.prisma.project.update({
                where: { id },
                data: {
                    ...(name && { name: name.trim() }),
                    description: description !== undefined ? description : undefined,
                    status: status || undefined,
                    startDate: startDate !== undefined ? (startDate ? new Date(startDate) : null) : undefined,
                    targetEndDate: targetEndDate !== undefined ? (targetEndDate ? new Date(targetEndDate) : null) : undefined,
                    ownerId: ownerId !== undefined ? ownerId : undefined,
                },
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'PROJECT_UPDATED',
                entityType: 'PROJECT',
                entityId: id,
                metadata: { name: updated.name, status: updated.status },
                req,
            });
            const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'project:updated', updated);
            res.json({
                success: true,
                data: { project: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Add or remove members from project
    static async updateProjectMembers(req, res, next) {
        try {
            const id = req.params.id;
            const { userIds } = req.body; // array of userIds to be members
            const operator = req.user;
            const project = await prisma_1.prisma.project.findUnique({ where: { id } });
            if (!project) {
                res.status(404).json({ success: false, error: { message: 'Project not found' } });
                return;
            }
            // Multi-tenant verification
            if (!operator.isSuperAdmin) {
                if (project.creatorId !== operator.userId && project.ownerId !== operator.userId) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only modify projects within your authorized company.' },
                    });
                    return;
                }
                const isCallerSupervisor = operator.role !== client_1.Role.ADMIN && Boolean(operator.isSupervisor);
                const workspaceAdminId = operator.role === client_1.Role.ADMIN ? operator.userId : (operator.adminId || operator.userId);
                // Verify member IDs belong to this company (and department if Supervisor)
                const validMembers = await prisma_1.prisma.user.findMany({
                    where: {
                        id: { in: userIds },
                        OR: [
                            { adminId: workspaceAdminId },
                            { id: workspaceAdminId },
                        ],
                        ...(isCallerSupervisor && operator.department
                            ? { department: { equals: operator.department.trim(), mode: 'insensitive' } }
                            : {}),
                    },
                    select: { id: true },
                });
                const validSet = new Set(validMembers.map((m) => m.id));
                const invalid = userIds.filter((uId) => !validSet.has(uId));
                if (invalid.length > 0) {
                    res.status(400).json({
                        success: false,
                        error: {
                            message: isCallerSupervisor
                                ? 'Supervisors can only add team members from their own department.'
                                : 'Cannot add team members that do not belong to your company.',
                        },
                    });
                    return;
                }
            }
            // Sync members transactionally
            await prisma_1.prisma.$transaction(async (tx) => {
                // Remove existing memberships
                await tx.projectMembership.deleteMany({
                    where: { projectId: id },
                });
                // Add new memberships
                const uniqueIds = Array.from(new Set(userIds));
                for (const uId of uniqueIds) {
                    await tx.projectMembership.create({
                        data: {
                            projectId: id,
                            userId: uId,
                            role: uId === project.creatorId ? client_1.ProjectRole.OWNER : client_1.ProjectRole.MEMBER,
                        },
                    });
                }
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'PROJECT_MEMBERS_UPDATED',
                entityType: 'PROJECT',
                entityId: id,
                metadata: { memberCount: userIds.length },
                req,
            });
            res.json({
                success: true,
                data: { message: 'Project members updated successfully.' },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Delete project
    static async deleteProject(req, res, next) {
        try {
            const id = req.params.id;
            const operator = req.user;
            const project = await prisma_1.prisma.project.findUnique({ where: { id } });
            if (!project) {
                res.status(404).json({ success: false, error: { message: 'Project not found' } });
                return;
            }
            if (!operator.isSuperAdmin) {
                if (project.creatorId !== operator.userId && project.ownerId !== operator.userId) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only delete projects belonging to your company.' },
                    });
                    return;
                }
            }
            await prisma_1.prisma.project.delete({ where: { id } });
            await audit_service_1.AuditService.log({
                actorId: operator.userId,
                action: 'PROJECT_DELETED',
                entityType: 'PROJECT',
                entityId: id,
                metadata: { name: project.name },
                req,
            });
            const effectiveCompanyId = operator.isSuperAdmin ? null : (operator.role === 'ADMIN' ? operator.userId : (operator.adminId || null));
            socket_service_1.SocketService.notifyCompany(effectiveCompanyId, 'project:deleted', { id, name: project.name });
            res.json({
                success: true,
                data: { message: `Project "${project.name}" has been successfully deleted.` },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.ProjectController = ProjectController;
