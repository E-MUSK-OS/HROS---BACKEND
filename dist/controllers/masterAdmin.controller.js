"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MasterAdminController = void 0;
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
const email_service_1 = require("../services/email.service");
const socket_service_1 = require("../services/socket.service");
const notification_service_1 = require("../services/notification.service");
const audit_service_1 = require("../services/audit.service");
const auth_service_1 = require("../services/auth.service");
const config_1 = require("../config");
class MasterAdminController {
    // 1. Overview Statistics
    static async getOverview(req, res, next) {
        try {
            const [totalAdmins, totalUsers, pendingAdminRequests, totalProjects, totalTasks, completedTasks, recentActivities,] = await Promise.all([
                prisma_1.prisma.user.count({ where: { role: client_1.Role.ADMIN, isApproved: true } }),
                prisma_1.prisma.user.count({ where: { role: client_1.Role.USER, isApproved: true } }),
                prisma_1.prisma.user.count({ where: { isApproved: false } }),
                prisma_1.prisma.project.count(),
                prisma_1.prisma.task.count(),
                prisma_1.prisma.task.count({ where: { status: 'COMPLETED' } }),
                prisma_1.prisma.auditLog.findMany({
                    take: 10,
                    orderBy: { createdAt: 'desc' },
                    include: { actor: { select: { id: true, fullName: true, email: true, avatarUrl: true, role: true } } },
                }),
            ]);
            // Calculate user breakdown per admin
            const admins = await prisma_1.prisma.user.findMany({
                where: { role: client_1.Role.ADMIN, isApproved: true },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    isSuperAdmin: true,
                    _count: {
                        select: {
                            managedUsers: true,
                            createdProjects: true,
                            createdTasks: true,
                        },
                    },
                },
            });
            res.json({
                success: true,
                data: {
                    totalAdmins,
                    totalUsers,
                    pendingAdminRequests,
                    totalProjects,
                    totalTasks,
                    completedTasks,
                    adminsOverview: admins.map((a) => ({
                        id: a.id,
                        fullName: a.fullName,
                        email: a.email,
                        isSuperAdmin: !!a.isSuperAdmin,
                        userCount: a._count.managedUsers,
                        projectCount: a._count.createdProjects,
                        taskCount: a._count.createdTasks,
                    })),
                    recentActivities,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 2. Admins Directory with team users under each admin
    static async getAdmins(req, res, next) {
        try {
            const [admins, unassignedUsers] = await Promise.all([
                prisma_1.prisma.user.findMany({
                    where: { role: client_1.Role.ADMIN, isApproved: true },
                    select: {
                        id: true,
                        fullName: true,
                        userCode: true,
                        userCodePrefix: true,
                        email: true,
                        department: true,
                        jobTitle: true,
                        phone: true,
                        avatarUrl: true,
                        status: true,
                        isSuperAdmin: true,
                        createdAt: true,
                        approvedAt: true,
                        managedUsers: {
                            select: {
                                id: true,
                                fullName: true,
                                userCode: true,
                                email: true,
                                department: true,
                                jobTitle: true,
                                avatarUrl: true,
                                status: true,
                                createdAt: true,
                            },
                            orderBy: { createdAt: 'desc' },
                        },
                        _count: {
                            select: {
                                createdProjects: true,
                                createdTasks: true,
                            },
                        },
                    },
                    orderBy: [{ isSuperAdmin: 'desc' }, { createdAt: 'asc' }],
                }),
                prisma_1.prisma.user.findMany({
                    where: { role: client_1.Role.USER, isApproved: true, adminId: null },
                    select: {
                        id: true,
                        fullName: true,
                        userCode: true,
                        userCodePrefix: true,
                        email: true,
                        department: true,
                        jobTitle: true,
                        avatarUrl: true,
                        status: true,
                        createdAt: true,
                    },
                    orderBy: { createdAt: 'desc' },
                }),
            ]);
            const formatted = admins.map((admin) => ({
                ...admin,
                isSuperAdmin: !!admin.isSuperAdmin,
                managedUsersCount: admin.managedUsers.length,
                createdProjectsCount: admin._count.createdProjects,
                createdTasksCount: admin._count.createdTasks,
            }));
            res.json({
                success: true,
                data: { admins: formatted, unassignedUsers },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 2b. Admin Workspace Details (Comprehensive Drill-down: admin info, stats, workforce users, projects, tasks, activities)
    static async getAdminWorkspaceDetails(req, res, next) {
        try {
            const id = req.params.id;
            const admin = await prisma_1.prisma.user.findUnique({
                where: { id },
                select: {
                    id: true,
                    fullName: true,
                    userCode: true,
                    email: true,
                    phone: true,
                    department: true,
                    jobTitle: true,
                    status: true,
                    role: true,
                    avatarUrl: true,
                    isSuperAdmin: true,
                    isApproved: true,
                    createdAt: true,
                    approvedAt: true,
                },
            });
            if (!admin) {
                res.status(404).json({ success: false, error: { message: 'Administrator not found' } });
                return;
            }
            // Fetch workforce users directly managed by this admin
            const managedUsers = await prisma_1.prisma.user.findMany({
                where: { adminId: id },
                select: {
                    id: true,
                    fullName: true,
                    userCode: true,
                    email: true,
                    phone: true,
                    department: true,
                    jobTitle: true,
                    status: true,
                    avatarUrl: true,
                    isApproved: true,
                    createdAt: true,
                    _count: {
                        select: {
                            assignedTasks: true,
                            projectMemberships: true,
                        },
                    },
                },
                orderBy: { createdAt: 'desc' },
            });
            const managedUserIds = managedUsers.map((u) => u.id);
            const companyUserIds = [id, ...managedUserIds];
            // Fetch projects for this company workspace
            const projects = await prisma_1.prisma.project.findMany({
                where: {
                    OR: [
                        { creatorId: id },
                        { ownerId: id },
                        { members: { some: { userId: { in: companyUserIds } } } },
                    ],
                },
                include: {
                    creator: { select: { id: true, fullName: true, email: true } },
                    owner: { select: { id: true, fullName: true, email: true } },
                    members: {
                        include: {
                            user: { select: { id: true, fullName: true, email: true, avatarUrl: true } },
                        },
                    },
                    _count: {
                        select: { tasks: true, members: true },
                    },
                },
                orderBy: { createdAt: 'desc' },
            });
            const projectIds = projects.map((p) => p.id);
            // Fetch tasks for this company workspace
            const tasks = await prisma_1.prisma.task.findMany({
                where: {
                    OR: [
                        { creatorId: id },
                        { assigneeId: id },
                        { assigneeId: { in: managedUserIds } },
                        ...(projectIds.length > 0 ? [{ projectId: { in: projectIds } }] : []),
                    ],
                },
                include: {
                    project: { select: { id: true, name: true } },
                    assignee: { select: { id: true, fullName: true, email: true, department: true, avatarUrl: true } },
                    creator: { select: { id: true, fullName: true, email: true } },
                },
                orderBy: { createdAt: 'desc' },
            });
            const now = new Date();
            const stats = {
                totalUsers: managedUsers.length,
                activeUsers: managedUsers.filter((u) => u.status === client_1.AccountStatus.ACTIVE).length,
                suspendedUsers: managedUsers.filter((u) => u.status === client_1.AccountStatus.SUSPENDED).length,
                totalProjects: projects.length,
                totalTasks: tasks.length,
                completedTasks: tasks.filter((t) => t.status === 'COMPLETED').length,
                inProgressTasks: tasks.filter((t) => t.status === 'IN_PROGRESS').length,
                todoTasks: tasks.filter((t) => t.status === 'TODO').length,
                inReviewTasks: tasks.filter((t) => t.status === 'IN_REVIEW').length,
                overdueTasks: tasks.filter((t) => t.status !== 'COMPLETED' && t.dueDate && new Date(t.dueDate) < now).length,
            };
            res.json({
                success: true,
                data: {
                    admin: {
                        ...admin,
                        isSuperAdmin: !!admin.isSuperAdmin,
                    },
                    stats,
                    users: managedUsers,
                    projects: projects.map((p) => ({
                        id: p.id,
                        name: p.name,
                        description: p.description,
                        status: p.status,
                        startDate: p.startDate,
                        targetEndDate: p.targetEndDate,
                        createdByName: p.creator?.fullName || 'Admin',
                        createdByEmail: p.creator?.email,
                        ownerName: p.owner?.fullName,
                        tasksCount: p._count.tasks,
                        membersCount: p._count.members,
                        members: p.members.map((m) => m.user),
                        createdAt: p.createdAt,
                    })),
                    tasks: tasks.map((t) => ({
                        id: t.id,
                        title: t.title,
                        description: t.description,
                        status: t.status,
                        priority: t.priority,
                        progress: t.progress,
                        dueDate: t.dueDate,
                        projectName: t.project?.name || 'General Workspace',
                        projectId: t.project?.id,
                        assigneeName: t.assignee?.fullName || 'Unassigned',
                        assigneeEmail: t.assignee?.email,
                        assigneeAvatar: t.assignee?.avatarUrl,
                        createdByName: t.creator?.fullName || 'Admin',
                        createdAt: t.createdAt,
                    })),
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 3. Pending User & Admin Registration Requests
    static async getPendingRequests(req, res, next) {
        try {
            const requests = await prisma_1.prisma.user.findMany({
                where: {
                    isApproved: false,
                    status: { not: client_1.AccountStatus.SUSPENDED },
                },
                select: {
                    id: true,
                    fullName: true,
                    userCode: true,
                    email: true,
                    phone: true,
                    department: true,
                    jobTitle: true,
                    role: true,
                    createdAt: true,
                    status: true,
                },
                orderBy: { createdAt: 'desc' },
            });
            res.json({
                success: true,
                data: { requests },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 3b. Registration Request & Decision History
    static async getRequestHistory(req, res, next) {
        try {
            const page = parseInt(req.query.page, 10) || 1;
            const limit = parseInt(req.query.limit, 10) || 20;
            const skip = (page - 1) * limit;
            const decisionFilter = (req.query.decision || 'ALL').toUpperCase();
            const rawSearch = req.query.search;
            const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim().toLowerCase() : '';
            // Fetch all candidate and approved user records (excluding superAdmin)
            const users = await prisma_1.prisma.user.findMany({
                where: {
                    isSuperAdmin: false,
                    ...(search ? {
                        OR: [
                            { fullName: { contains: search, mode: 'insensitive' } },
                            { email: { contains: search, mode: 'insensitive' } },
                            { department: { contains: search, mode: 'insensitive' } },
                            { jobTitle: { contains: search, mode: 'insensitive' } },
                            { managedUsers: { some: { fullName: { contains: search, mode: 'insensitive' } } } },
                            { managedUsers: { some: { email: { contains: search, mode: 'insensitive' } } } },
                        ],
                    } : {}),
                },
                include: {
                    admin: {
                        select: { id: true, fullName: true, email: true },
                    },
                    managedUsers: {
                        select: {
                            id: true,
                            fullName: true,
                            email: true,
                            phone: true,
                            department: true,
                            jobTitle: true,
                            role: true,
                            status: true,
                            isApproved: true,
                            createdAt: true,
                            approvedAt: true,
                            updatedAt: true,
                        },
                        orderBy: { createdAt: 'desc' },
                    },
                },
                orderBy: { createdAt: 'desc' },
            });
            // Audit logs for decisions
            const decisionAuditLogs = await prisma_1.prisma.auditLog.findMany({
                where: {
                    action: {
                        in: [
                            'USER_REGISTRATION_APPROVED_BY_MASTER',
                            'ADMIN_REQUEST_REJECTED_BY_MASTER',
                            'ADMIN_APPROVAL_GRANTED_VIA_TOKEN',
                        ],
                    },
                },
                include: {
                    actor: { select: { fullName: true, email: true } },
                },
                orderBy: { createdAt: 'desc' },
            });
            const auditByEntity = new Map();
            for (const log of decisionAuditLogs) {
                if (log.entityId && !auditByEntity.has(log.entityId)) {
                    auditByEntity.set(log.entityId, log);
                }
            }
            // Root items show only Administrators (and unassigned standalone user applicants if any)
            const rootUsers = users.filter((u) => u.role === client_1.Role.ADMIN || !u.adminId);
            const allItems = rootUsers.map((u) => {
                const audit = auditByEntity.get(u.id);
                let decision = 'PENDING';
                if (u.isApproved) {
                    decision = 'APPROVED';
                }
                else if (u.status === client_1.AccountStatus.SUSPENDED) {
                    decision = 'REJECTED';
                }
                else {
                    decision = 'PENDING';
                }
                const decidedBy = audit?.actor?.fullName ||
                    audit?.metadata?.approvedBy ||
                    audit?.metadata?.rejectedBy ||
                    (decision === 'APPROVED' ? 'Master Administrator' : decision === 'REJECTED' ? 'Master Administrator' : null);
                const managedUsers = (u.managedUsers || []).map((mu) => {
                    const muAudit = auditByEntity.get(mu.id);
                    let muDecision = 'PENDING';
                    if (mu.isApproved) {
                        muDecision = 'APPROVED';
                    }
                    else if (mu.status === client_1.AccountStatus.SUSPENDED) {
                        muDecision = 'REJECTED';
                    }
                    else {
                        muDecision = 'PENDING';
                    }
                    const muDecidedBy = muAudit?.actor?.fullName ||
                        muAudit?.metadata?.approvedBy ||
                        muAudit?.metadata?.rejectedBy ||
                        (muDecision === 'APPROVED' ? 'Master Administrator' : muDecision === 'REJECTED' ? 'Master Administrator' : null);
                    return {
                        id: mu.id,
                        fullName: mu.fullName,
                        email: mu.email,
                        phone: mu.phone,
                        department: mu.department || 'General Operations',
                        jobTitle: mu.jobTitle || 'Team Member',
                        role: mu.role,
                        status: mu.status,
                        isApproved: mu.isApproved,
                        decision: muDecision,
                        createdAt: mu.createdAt,
                        decidedAt: mu.approvedAt || muAudit?.createdAt || (muDecision !== 'PENDING' ? mu.updatedAt : null),
                        decidedBy: muDecidedBy,
                    };
                });
                return {
                    id: u.id,
                    fullName: u.fullName,
                    email: u.email,
                    phone: u.phone,
                    department: u.department || 'General Operations',
                    jobTitle: u.jobTitle || 'Team Member',
                    role: u.role,
                    status: u.status,
                    isApproved: u.isApproved,
                    decision,
                    createdAt: u.createdAt,
                    decidedAt: u.approvedAt || audit?.createdAt || (decision !== 'PENDING' ? u.updatedAt : null),
                    decidedBy,
                    assignedAdmin: u.admin ? { id: u.admin.id, fullName: u.admin.fullName, email: u.admin.email } : null,
                    managedUsers,
                };
            });
            // Filter by decision
            const filtered = decisionFilter && decisionFilter !== 'ALL'
                ? allItems.filter((i) => i.decision === decisionFilter)
                : allItems;
            const total = filtered.length;
            const paginated = filtered.slice(skip, skip + limit);
            const summary = {
                total: allItems.length,
                approved: allItems.filter((i) => i.decision === 'APPROVED').length,
                rejected: allItems.filter((i) => i.decision === 'REJECTED').length,
                pending: allItems.filter((i) => i.decision === 'PENDING').length,
            };
            res.json({
                success: true,
                data: {
                    history: paginated,
                    pagination: {
                        page,
                        limit,
                        total,
                        pages: Math.ceil(total / limit) || 1,
                    },
                    summary,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 4. Approve Registration Request (User or Admin)
    static async approveRequest(req, res, next) {
        try {
            const id = req.params.id;
            const { role, adminId } = req.body || {};
            const user = await prisma_1.prisma.user.findUnique({
                where: { id },
            });
            if (!user) {
                res.status(404).json({ success: false, error: { message: 'Applicant not found' } });
                return;
            }
            if (user.isApproved) {
                res.status(400).json({ success: false, error: { message: 'Account is already approved' } });
                return;
            }
            const assignedRole = role === 'ADMIN' ? client_1.Role.ADMIN : (role === 'USER' ? client_1.Role.USER : user.role);
            const updated = await prisma_1.prisma.user.update({
                where: { id },
                data: {
                    isApproved: true,
                    status: client_1.AccountStatus.ACTIVE,
                    role: assignedRole,
                    adminId: assignedRole === client_1.Role.USER && adminId ? adminId : (assignedRole === client_1.Role.ADMIN ? null : user.adminId),
                    approvedAt: new Date(),
                    approvalToken: null,
                },
            });
            // Send email notification to approved applicant
            await email_service_1.EmailService.sendAdminApprovalGranted({
                to: updated.email,
                userName: updated.fullName,
            });
            // Send real-time notification and push alert to user
            await notification_service_1.NotificationService.create({
                userId: updated.id,
                type: client_1.NotificationType.USER_APPROVED,
                title: 'Account Approved',
                message: 'Your registration request has been authorized by the Master Administrator. Welcome to HROS!',
                link: '/dashboard',
                priority: 'HIGH',
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'USER_REGISTRATION_APPROVED_BY_MASTER',
                entityType: 'USER',
                entityId: updated.id,
                metadata: { approvedEmail: updated.email, assignedRole: updated.role, approvedBy: req.user.email },
                req,
            });
            // Real-time WebSocket notifications
            socket_service_1.SocketService.notifyMasterAdmins('signup_request:resolved', { id: updated.id, action: 'approved', user: updated });
            socket_service_1.SocketService.notifyUser(updated.id, 'account:approved', { id: updated.id, email: updated.email });
            if (updated.adminId) {
                socket_service_1.SocketService.notifyCompany(updated.adminId, 'team:member_joined', updated);
            }
            res.json({
                success: true,
                data: { message: `Account approved for ${updated.fullName} (${updated.email}) as ${updated.role}`, user: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 5. Reject Admin Request
    static async rejectRequest(req, res, next) {
        try {
            const id = req.params.id;
            const user = await prisma_1.prisma.user.findUnique({
                where: { id },
            });
            if (!user) {
                res.status(404).json({ success: false, error: { message: 'Applicant not found' } });
                return;
            }
            await prisma_1.prisma.user.update({
                where: { id },
                data: {
                    isApproved: false,
                    status: client_1.AccountStatus.SUSPENDED,
                    approvalToken: null,
                },
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'ADMIN_REQUEST_REJECTED_BY_MASTER',
                entityType: 'USER',
                entityId: user.id,
                metadata: { rejectedEmail: user.email, rejectedBy: req.user.email },
                req,
            });
            // Real-time WebSocket emission
            socket_service_1.SocketService.notifyMasterAdmins('signup_request:resolved', { id: user.id, action: 'rejected' });
            socket_service_1.SocketService.notifyUser(user.id, 'account:rejected', { id: user.id });
            res.json({
                success: true,
                data: { message: `Admin request for ${user.fullName} has been rejected.` },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 6. Update Admin Status (Suspend / Reactivate)
    static async updateAdminStatus(req, res, next) {
        try {
            const id = req.params.id;
            const { status } = req.body;
            if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
                res.status(400).json({ success: false, error: { message: 'Invalid status. Use ACTIVE or SUSPENDED.' } });
                return;
            }
            const target = await prisma_1.prisma.user.findUnique({ where: { id } });
            if (!target) {
                res.status(404).json({ success: false, error: { message: 'Admin not found' } });
                return;
            }
            if (target.isSuperAdmin) {
                res.status(403).json({ success: false, error: { message: 'The Main Administrator account cannot be suspended.' } });
                return;
            }
            const updated = await prisma_1.prisma.user.update({
                where: { id },
                data: { status: status },
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: status === 'ACTIVE' ? 'ADMIN_REACTIVATED' : 'ADMIN_SUSPENDED',
                entityType: 'USER',
                entityId: id,
                metadata: { targetEmail: target.email, newStatus: status },
                req,
            });
            // Real-time WebSocket emission
            socket_service_1.SocketService.notifyMasterAdmins('admin:updated', { id, status });
            socket_service_1.SocketService.notifyUser(updated.id, 'account:status_updated', { id, status });
            res.json({
                success: true,
                data: { message: `Admin status updated to ${status}`, admin: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 7. Assign User to an Admin
    static async assignUserToAdmin(req, res, next) {
        try {
            const userId = req.params.userId;
            const { adminId } = req.body;
            if (adminId) {
                const admin = await prisma_1.prisma.user.findFirst({
                    where: { id: adminId, role: client_1.Role.ADMIN, isApproved: true },
                });
                if (!admin) {
                    res.status(400).json({ success: false, error: { message: 'Target Admin not found or not approved' } });
                    return;
                }
            }
            const updated = await prisma_1.prisma.user.update({
                where: { id: userId },
                data: { adminId: adminId || null },
                include: { admin: { select: { id: true, fullName: true, email: true } } },
            });
            // Real-time WebSocket emission
            socket_service_1.SocketService.notifyMasterAdmins('admin:updated', { userId, adminId });
            socket_service_1.SocketService.notifyUser(userId, 'account:assigned_admin', { adminId });
            if (adminId) {
                socket_service_1.SocketService.notifyCompany(adminId, 'team:member_joined', updated);
            }
            res.json({
                success: true,
                data: { message: 'User assignment updated successfully', user: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 8. Global System Activities
    static async getActivities(req, res, next) {
        try {
            const page = parseInt(req.query.page, 10) || 1;
            const limit = parseInt(req.query.limit, 10) || 25;
            const skip = (page - 1) * limit;
            const [total, activities] = await Promise.all([
                prisma_1.prisma.auditLog.count(),
                prisma_1.prisma.auditLog.findMany({
                    skip,
                    take: limit,
                    orderBy: { createdAt: 'desc' },
                    include: { actor: { select: { id: true, fullName: true, email: true, avatarUrl: true, role: true } } },
                }),
            ]);
            res.json({
                success: true,
                data: {
                    activities,
                    pagination: {
                        total,
                        page,
                        limit,
                        pages: Math.ceil(total / limit),
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 9. Dedicated Master Admin Portal Login
    static async masterLogin(req, res, next) {
        try {
            const { email, password } = req.body;
            if (!email || !password) {
                res.status(400).json({ success: false, error: { message: 'Email and password are required.' } });
                return;
            }
            const normalizedEmail = email.toLowerCase().trim();
            const user = await prisma_1.prisma.user.findUnique({
                where: { email: normalizedEmail },
            });
            if (!user) {
                res.status(401).json({ success: false, error: { message: 'Invalid credentials.' } });
                return;
            }
            const isMatch = await auth_service_1.AuthService.comparePassword(password, user.passwordHash);
            if (!isMatch) {
                res.status(401).json({ success: false, error: { message: 'Invalid credentials.' } });
                return;
            }
            // STRICT SOVEREIGN ENFORCEMENT: User MUST be the active Master Administrator
            if (!user.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: {
                        code: 'FORBIDDEN_NOT_MASTER_ADMIN',
                        message: 'Access Denied: This sovereign portal is reserved exclusively for the Master Administrator. Standard administrators must log in through the workspace portal.',
                    },
                });
                return;
            }
            if (user.status !== client_1.AccountStatus.ACTIVE) {
                res.status(403).json({
                    success: false,
                    error: { message: 'The Master Administrator account is inactive or suspended.' },
                });
                return;
            }
            const token = auth_service_1.AuthService.generateToken({
                userId: user.id,
                email: user.email,
                role: user.role,
                fullName: user.fullName,
                isSuperAdmin: true,
            });
            res.cookie('token', token, {
                httpOnly: true,
                secure: config_1.config.env === 'production',
                sameSite: 'lax',
                maxAge: 7 * 24 * 60 * 60 * 1000,
            });
            await audit_service_1.AuditService.log({
                actorId: user.id,
                action: 'MASTER_ADMIN_PORTAL_LOGIN',
                entityType: 'USER',
                entityId: user.id,
                metadata: { email: user.email },
                req,
            });
            res.json({
                success: true,
                data: {
                    token,
                    user: {
                        id: user.id,
                        fullName: user.fullName,
                        email: user.email,
                        role: user.role,
                        isSuperAdmin: true,
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 10. Check Master Admin Existence Status
    static async getMasterAdminStatus(req, res, next) {
        try {
            const masterAdmin = await prisma_1.prisma.user.findFirst({
                where: { isSuperAdmin: true },
                select: {
                    id: true,
                    email: true,
                    fullName: true,
                    createdAt: true,
                },
            });
            res.json({
                success: true,
                data: {
                    exists: !!masterAdmin,
                    masterAdminEmail: masterAdmin?.email || null,
                    masterAdminName: masterAdmin?.fullName || null,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 11. Initial Setup of Master Admin (Can ONLY be run once if no Master Admin exists)
    static async setupMasterAdmin(req, res, next) {
        try {
            const existingMaster = await prisma_1.prisma.user.findFirst({
                where: { isSuperAdmin: true },
            });
            if (existingMaster) {
                res.status(400).json({
                    success: false,
                    error: {
                        code: 'MASTER_ADMIN_ALREADY_EXISTS',
                        message: `A Master Administrator already exists in this workspace (${existingMaster.email}). To change who holds master authority, use the Transfer Ownership feature from within the Master Admin Panel.`,
                    },
                });
                return;
            }
            const { fullName, email, password, phone, department, jobTitle } = req.body;
            if (!fullName || !email || !password || password.length < 8) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Full name, email, and password (minimum 8 characters) are required.' },
                });
                return;
            }
            let cleanPhone = null;
            if (phone && phone.toString().trim()) {
                const digits = phone.toString().trim().replace(/\D/g, '');
                if (digits.length !== 10) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Phone number must be exactly 10 digits.' },
                    });
                    return;
                }
                cleanPhone = digits;
            }
            const normalizedEmail = email.toLowerCase().trim();
            const existingUser = await prisma_1.prisma.user.findFirst({
                where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
            });
            if (existingUser && !existingUser.isSuperAdmin) {
                res.status(400).json({
                    success: false,
                    error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
                });
                return;
            }
            const passwordHash = await auth_service_1.AuthService.hashPassword(password);
            let masterUser;
            if (existingUser) {
                masterUser = await prisma_1.prisma.user.update({
                    where: { id: existingUser.id },
                    data: {
                        role: client_1.Role.ADMIN,
                        isSuperAdmin: true,
                        isApproved: true,
                        status: client_1.AccountStatus.ACTIVE,
                        passwordHash,
                    },
                });
            }
            else {
                masterUser = await prisma_1.prisma.user.create({
                    data: {
                        fullName: fullName.trim(),
                        email: normalizedEmail,
                        passwordHash,
                        role: client_1.Role.ADMIN,
                        isSuperAdmin: true,
                        isApproved: true,
                        status: client_1.AccountStatus.ACTIVE,
                        userCode: null,
                        phone: cleanPhone,
                        department: department?.trim() || 'Executive Leadership',
                        jobTitle: jobTitle?.trim() || 'Master Workspace Administrator',
                    },
                });
            }
            const token = auth_service_1.AuthService.generateToken({
                userId: masterUser.id,
                email: masterUser.email,
                role: masterUser.role,
                fullName: masterUser.fullName,
                isSuperAdmin: true,
            });
            res.cookie('token', token, {
                httpOnly: true,
                secure: config_1.config.env === 'production',
                sameSite: 'lax',
                maxAge: 7 * 24 * 60 * 60 * 1000,
            });
            await audit_service_1.AuditService.log({
                actorId: masterUser.id,
                action: 'MASTER_ADMIN_INITIALIZED',
                entityType: 'USER',
                entityId: masterUser.id,
                metadata: { email: masterUser.email },
                req,
            });
            res.status(201).json({
                success: true,
                data: {
                    message: 'Master Administrator created successfully.',
                    token,
                    user: {
                        id: masterUser.id,
                        fullName: masterUser.fullName,
                        email: masterUser.email,
                        role: masterUser.role,
                        isSuperAdmin: true,
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 12. Transfer Master Admin Ownership
    static async transferOwnership(req, res, next) {
        try {
            const { targetAdminId, password } = req.body;
            const currentUserId = req.user.userId;
            if (!targetAdminId || !password) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Target Administrator ID and your current Master Admin password are required.' },
                });
                return;
            }
            if (targetAdminId === currentUserId) {
                res.status(400).json({
                    success: false,
                    error: { message: 'You already hold the Master Administrator role.' },
                });
                return;
            }
            // 1. Fetch and verify current Master Admin
            const currentUser = await prisma_1.prisma.user.findUnique({
                where: { id: currentUserId },
            });
            if (!currentUser || !currentUser.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only the active Master Administrator is authorized to transfer ownership.' },
                });
                return;
            }
            // 2. Validate current password for security verification
            const isPasswordValid = await auth_service_1.AuthService.comparePassword(password, currentUser.passwordHash);
            if (!isPasswordValid) {
                res.status(401).json({
                    success: false,
                    error: { message: 'Invalid current password. Master Admin transfer unauthorized.' },
                });
                return;
            }
            // 3. Verify target admin exists, has role ADMIN, is approved, and active
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id: targetAdminId },
            });
            if (!targetUser) {
                res.status(404).json({ success: false, error: { message: 'Target Administrator was not found.' } });
                return;
            }
            if (targetUser.role !== client_1.Role.ADMIN || !targetUser.isApproved) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Ownership can only be transferred to an approved Administrator.' },
                });
                return;
            }
            if (targetUser.status !== client_1.AccountStatus.ACTIVE) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Cannot transfer ownership to an inactive or suspended Administrator.' },
                });
                return;
            }
            // 4. Atomic Database Transaction: Demote current super admin -> Promote target admin
            const [demotedUser, promotedUser] = await prisma_1.prisma.$transaction([
                prisma_1.prisma.user.update({
                    where: { id: currentUserId },
                    data: { isSuperAdmin: false },
                }),
                prisma_1.prisma.user.update({
                    where: { id: targetAdminId },
                    data: { isSuperAdmin: true },
                }),
            ]);
            // 5. Send notification to the newly promoted Master Admin
            await notification_service_1.NotificationService.create({
                userId: targetAdminId,
                type: client_1.NotificationType.SYSTEM_ALERT,
                title: '👑 Sovereign Authority Granted',
                message: `You are now the Master Administrator of HROS. You can access the Master Admin Portal at /master-portal.`,
                link: '/master-portal',
                priority: 'URGENT',
            });
            // 6. Record in Audit Log
            await audit_service_1.AuditService.log({
                actorId: currentUserId,
                action: 'MASTER_ADMIN_OWNERSHIP_TRANSFERRED',
                entityType: 'USER',
                entityId: targetAdminId,
                metadata: {
                    transferredFrom: currentUser.email,
                    transferredTo: promotedUser.email,
                    timestamp: new Date().toISOString(),
                },
                req,
            });
            res.json({
                success: true,
                data: {
                    message: `Master Administrator role successfully transferred to ${promotedUser.fullName} (${promotedUser.email}). Your account is now a standard administrator.`,
                    previousMasterAdmin: {
                        id: demotedUser.id,
                        email: demotedUser.email,
                        isSuperAdmin: false,
                    },
                    newMasterAdmin: {
                        id: promotedUser.id,
                        fullName: promotedUser.fullName,
                        email: promotedUser.email,
                        isSuperAdmin: true,
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 12b. Create Another Master Administrator
    static async createMasterAdmin(req, res, next) {
        try {
            const { fullName, email, password, masterPassword, phone, department, jobTitle } = req.body;
            const currentUserId = req.user.userId;
            if (!fullName || !email || !password || !masterPassword) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Full name, email, new account password, and your current Master Admin password are required.' },
                });
                return;
            }
            if (password.length < 8) {
                res.status(400).json({
                    success: false,
                    error: { message: 'New Master Admin password must be at least 8 characters long.' },
                });
                return;
            }
            let cleanPhone = null;
            if (phone && phone.toString().trim()) {
                const digits = phone.toString().trim().replace(/\D/g, '');
                if (digits.length !== 10) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Phone number must be exactly 10 digits.' },
                    });
                    return;
                }
                cleanPhone = digits;
            }
            // Verify current Master Admin's identity and authority
            const currentUser = await prisma_1.prisma.user.findUnique({
                where: { id: currentUserId },
            });
            if (!currentUser || !currentUser.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only an active Master Administrator is authorized to create another Master Admin.' },
                });
                return;
            }
            const isPasswordValid = await auth_service_1.AuthService.comparePassword(masterPassword, currentUser.passwordHash);
            if (!isPasswordValid) {
                res.status(401).json({
                    success: false,
                    error: { message: 'Invalid current Master Admin password. Authorization denied.' },
                });
                return;
            }
            const normalizedEmail = email.toLowerCase().trim();
            const existingUser = await prisma_1.prisma.user.findFirst({
                where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
            });
            if (existingUser) {
                res.status(400).json({
                    success: false,
                    error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
                });
                return;
            }
            // Create brand new Master Admin user
            const passwordHash = await auth_service_1.AuthService.hashPassword(password);
            const newMaster = await prisma_1.prisma.user.create({
                data: {
                    fullName: fullName.trim(),
                    email: normalizedEmail,
                    passwordHash,
                    role: client_1.Role.ADMIN,
                    isSuperAdmin: true,
                    isApproved: true,
                    status: client_1.AccountStatus.ACTIVE,
                    userCode: null,
                    phone: cleanPhone,
                    department: department?.trim() || 'Executive Leadership',
                    jobTitle: jobTitle?.trim() || 'Master Platform Administrator',
                },
                select: {
                    id: true,
                    fullName: true,
                    userCode: true,
                    email: true,
                    role: true,
                    isSuperAdmin: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    createdAt: true,
                },
            });
            await audit_service_1.AuditService.log({
                actorId: currentUserId,
                action: 'MASTER_ADMIN_CREATED',
                entityType: 'USER',
                entityId: newMaster.id,
                metadata: { newMasterEmail: newMaster.email, createdBy: currentUser.email },
                req,
            });
            socket_service_1.SocketService.notifyMasterAdmins('admin:updated', { id: newMaster.id, isSuperAdmin: true });
            res.status(201).json({
                success: true,
                data: {
                    message: `New Master Administrator successfully created for ${newMaster.fullName} (${newMaster.email}).`,
                    masterAdmin: newMaster,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 12c. Promote Existing Company Admin to Master Admin
    static async promoteToMasterAdmin(req, res, next) {
        try {
            const { targetAdminId, masterPassword } = req.body;
            const currentUserId = req.user.userId;
            if (!targetAdminId || !masterPassword) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Target Administrator ID and your current Master Admin password are required.' },
                });
                return;
            }
            if (targetAdminId === currentUserId) {
                res.status(400).json({
                    success: false,
                    error: { message: 'You already hold the Master Administrator role.' },
                });
                return;
            }
            const currentUser = await prisma_1.prisma.user.findUnique({
                where: { id: currentUserId },
            });
            if (!currentUser || !currentUser.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Only an active Master Administrator is authorized to promote another administrator.' },
                });
                return;
            }
            const isPasswordValid = await auth_service_1.AuthService.comparePassword(masterPassword, currentUser.passwordHash);
            if (!isPasswordValid) {
                res.status(401).json({
                    success: false,
                    error: { message: 'Invalid current Master Admin password. Authorization denied.' },
                });
                return;
            }
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id: targetAdminId },
            });
            if (!targetUser) {
                res.status(404).json({ success: false, error: { message: 'Target Administrator was not found.' } });
                return;
            }
            if (targetUser.isSuperAdmin) {
                res.status(400).json({
                    success: false,
                    error: { message: `${targetUser.fullName} is already a Master Administrator.` },
                });
                return;
            }
            const promotedUser = await prisma_1.prisma.user.update({
                where: { id: targetAdminId },
                data: {
                    isSuperAdmin: true,
                    role: client_1.Role.ADMIN,
                    isApproved: true,
                    status: client_1.AccountStatus.ACTIVE,
                },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    role: true,
                    isSuperAdmin: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    createdAt: true,
                },
            });
            // Send notification and web push to newly promoted Master Admin
            await notification_service_1.NotificationService.create({
                userId: targetAdminId,
                type: client_1.NotificationType.SYSTEM_ALERT,
                title: '👑 Master Admin Privileges Granted!',
                message: `You have been elevated to Master Administrator of HROS by ${currentUser.fullName}. You now have full platform administrative access.`,
                link: '/master-admin',
                priority: 'URGENT',
            });
            await audit_service_1.AuditService.log({
                actorId: currentUserId,
                action: 'ADMIN_PROMOTED_TO_MASTER',
                entityType: 'USER',
                entityId: targetAdminId,
                metadata: {
                    promotedEmail: promotedUser.email,
                    promotedBy: currentUser.email,
                },
                req,
            });
            socket_service_1.SocketService.notifyMasterAdmins('admin:updated', { id: targetAdminId, isSuperAdmin: true });
            res.json({
                success: true,
                data: {
                    message: `${promotedUser.fullName} (${promotedUser.email}) has been elevated to Master Administrator.`,
                    masterAdmin: promotedUser,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 12d. List all current Master Administrators
    static async getMasterAdmins(req, res, next) {
        try {
            const masterAdmins = await prisma_1.prisma.user.findMany({
                where: { isSuperAdmin: true },
                select: {
                    id: true,
                    fullName: true,
                    userCode: true,
                    email: true,
                    phone: true,
                    department: true,
                    jobTitle: true,
                    avatarUrl: true,
                    status: true,
                    createdAt: true,
                },
                orderBy: { createdAt: 'asc' },
            });
            res.json({
                success: true,
                data: { masterAdmins },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 10. Live System Watch Deck (Read-only monitoring of all projects & tasks)
    static async getWatchDeck(req, res, next) {
        try {
            const [projects, tasks] = await Promise.all([
                prisma_1.prisma.project.findMany({
                    include: {
                        creator: {
                            select: { id: true, fullName: true, email: true, department: true },
                        },
                        _count: {
                            select: { tasks: true },
                        },
                    },
                    orderBy: { createdAt: 'desc' },
                }),
                prisma_1.prisma.task.findMany({
                    include: {
                        project: { select: { id: true, name: true } },
                        assignee: { select: { id: true, fullName: true, email: true, department: true } },
                        creator: { select: { id: true, fullName: true, email: true } },
                    },
                    orderBy: { createdAt: 'desc' },
                }),
            ]);
            res.json({
                success: true,
                data: {
                    projects: projects.map((p) => ({
                        id: p.id,
                        name: p.name,
                        description: p.description,
                        status: p.status,
                        startDate: p.startDate,
                        endDate: p.targetEndDate,
                        createdByName: p.creator?.fullName || 'Administrator',
                        createdByEmail: p.creator?.email,
                        tasksCount: p._count.tasks,
                        createdAt: p.createdAt,
                    })),
                    tasks: tasks.map((t) => ({
                        id: t.id,
                        title: t.title,
                        description: t.description,
                        status: t.status,
                        priority: t.priority,
                        dueDate: t.dueDate,
                        projectName: t.project?.name || 'General Workspace',
                        assigneeName: t.assignee?.fullName || 'Unassigned',
                        assigneeEmail: t.assignee?.email,
                        createdByName: t.creator?.fullName || 'Administrator',
                        createdAt: t.createdAt,
                    })),
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 11. All Users Platform Directory
    static async getAllUsers(req, res, next) {
        try {
            const page = parseInt(req.query.page, 10) || 1;
            const limit = parseInt(req.query.limit, 10) || 20;
            const search = (req.query.search || '').trim();
            const role = req.query.role;
            const status = req.query.status;
            const andConditions = [];
            if (search) {
                andConditions.push({
                    OR: [
                        { fullName: { contains: search, mode: 'insensitive' } },
                        { userCode: { contains: search, mode: 'insensitive' } },
                        { email: { contains: search, mode: 'insensitive' } },
                        { department: { contains: search, mode: 'insensitive' } },
                        { jobTitle: { contains: search, mode: 'insensitive' } },
                    ],
                });
            }
            if (role && Object.values(client_1.Role).includes(role)) {
                andConditions.push({ role: role });
            }
            if (status && Object.values(client_1.AccountStatus).includes(status)) {
                andConditions.push({ status: status });
            }
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const [total, users] = await Promise.all([
                prisma_1.prisma.user.count({ where }),
                prisma_1.prisma.user.findMany({
                    where,
                    select: {
                        id: true,
                        fullName: true,
                        userCode: true,
                        userCodePrefix: true,
                        email: true,
                        role: true,
                        status: true,
                        department: true,
                        jobTitle: true,
                        phone: true,
                        avatarUrl: true,
                        isSuperAdmin: true,
                        isApproved: true,
                        adminId: true,
                        createdAt: true,
                        admin: {
                            select: { id: true, fullName: true, email: true },
                        },
                        _count: {
                            select: {
                                assignedTasks: true,
                                projectMemberships: true,
                                managedUsers: true,
                            },
                        },
                    },
                    orderBy: [{ isSuperAdmin: 'desc' }, { createdAt: 'desc' }],
                    skip: (page - 1) * limit,
                    take: limit,
                }),
            ]);
            res.json({
                success: true,
                data: {
                    users,
                    pagination: {
                        page,
                        limit,
                        total,
                        pages: Math.ceil(total / limit),
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 12. Master Admin update any user status
    static async updateUserStatus(req, res, next) {
        try {
            const id = req.params.id;
            const { status } = req.body;
            if (!Object.values(client_1.AccountStatus).includes(status)) {
                res.status(400).json({ success: false, error: { message: 'Invalid status value' } });
                return;
            }
            const target = await prisma_1.prisma.user.findUnique({ where: { id } });
            if (!target) {
                res.status(404).json({ success: false, error: { message: 'User not found' } });
                return;
            }
            if (target.isSuperAdmin) {
                res.status(403).json({ success: false, error: { message: 'Master Administrator status cannot be changed' } });
                return;
            }
            const updated = await prisma_1.prisma.user.update({
                where: { id },
                data: { status: status },
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: `USER_STATUS_UPDATED_BY_MASTER_${status}`,
                entityType: 'USER',
                entityId: id,
                metadata: { targetEmail: target.email, newStatus: status },
                req,
            });
            res.json({
                success: true,
                data: { user: updated },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 13. Master Admin delete any user account
    static async deleteUser(req, res, next) {
        try {
            const id = req.params.id;
            const currentUserId = req.user.userId;
            if (id === currentUserId) {
                res.status(400).json({ success: false, error: { message: 'Cannot delete your own Master Admin account.' } });
                return;
            }
            const target = await prisma_1.prisma.user.findUnique({ where: { id } });
            if (!target) {
                res.status(404).json({ success: false, error: { message: 'User not found' } });
                return;
            }
            if (target.isSuperAdmin) {
                res.status(403).json({ success: false, error: { message: 'Cannot delete the Master Administrator account.' } });
                return;
            }
            await prisma_1.prisma.$transaction(async (tx) => {
                // 1. Unassign managed users if this was an admin so they are not deleted
                await tx.user.updateMany({
                    where: { adminId: id },
                    data: { adminId: null },
                });
                // 2. Clear task assignments
                await tx.task.updateMany({
                    where: { assigneeId: id },
                    data: { assigneeId: null },
                });
                await tx.task.updateMany({
                    where: { initialAssigneeId: id },
                    data: { initialAssigneeId: null },
                });
                // 3. Clear project ownership
                await tx.project.updateMany({
                    where: { ownerId: id },
                    data: { ownerId: null },
                });
                // 4. Reassign creator rights to Master Admin to safeguard platform assets
                await tx.project.updateMany({
                    where: { creatorId: id },
                    data: { creatorId: currentUserId },
                });
                await tx.task.updateMany({
                    where: { creatorId: id },
                    data: { creatorId: currentUserId },
                });
                // 5. Safeguard reports, announcements, attachments and messages against FK restrictions
                await tx.report.updateMany({
                    where: { submitterId: id },
                    data: { submitterId: currentUserId },
                });
                await tx.report.updateMany({
                    where: { reviewerId: id },
                    data: { reviewerId: null },
                });
                await tx.announcement.updateMany({
                    where: { authorId: id },
                    data: { authorId: currentUserId },
                });
                await tx.attachment.updateMany({
                    where: { uploaderId: id },
                    data: { uploaderId: currentUserId },
                });
                await tx.message.deleteMany({
                    where: { senderId: id },
                });
                // 6. Delete user account
                await tx.user.delete({ where: { id } });
            });
            await audit_service_1.AuditService.log({
                actorId: currentUserId,
                action: 'USER_DELETED_BY_MASTER',
                entityType: 'USER',
                entityId: id,
                metadata: { deletedEmail: target.email, deletedFullName: target.fullName },
                req,
            });
            // Real-time WebSocket emission
            socket_service_1.SocketService.notifyMasterAdmins('user:deleted', { id, email: target.email });
            socket_service_1.SocketService.notifyUser(id, 'account:deleted', { id });
            res.json({
                success: true,
                data: { message: `Account for ${target.fullName} (${target.email}) deleted successfully.` },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 14. Broadcast platform-wide announcement
    static async broadcastPlatformAnnouncement(req, res, next) {
        try {
            const { title, content, priority } = req.body;
            if (!title || !content) {
                res.status(400).json({ success: false, error: { message: 'Title and content are required' } });
                return;
            }
            const announcement = await prisma_1.prisma.announcement.create({
                data: {
                    title: title.trim(),
                    content: content.trim(),
                    priority: priority === 'URGENT' ? client_1.AnnouncementPriority.URGENT : client_1.AnnouncementPriority.NORMAL,
                    status: client_1.AnnouncementStatus.PUBLISHED,
                    publishedAt: new Date(),
                    authorId: req.user.userId,
                },
                include: {
                    author: { select: { id: true, fullName: true, avatarUrl: true } },
                },
            });
            // Master Admin announcements are delivered exclusively to active Company Admins (not regular users)
            const activeAdmins = await prisma_1.prisma.user.findMany({
                where: {
                    role: client_1.Role.ADMIN,
                    isSuperAdmin: false,
                    status: 'ACTIVE',
                    isApproved: true,
                },
                select: { id: true },
            });
            const recipientIds = activeAdmins.map((u) => u.id);
            for (const adminId of recipientIds) {
                socket_service_1.SocketService.notifyUser(adminId, 'new_announcement', announcement);
            }
            if (recipientIds.length > 0) {
                notification_service_1.NotificationService.notifyMany(recipientIds, {
                    title: `📢 Announcement: ${announcement.title}`,
                    message: announcement.content.slice(0, 150) + (announcement.content.length > 150 ? '...' : ''),
                    type: client_1.NotificationType.ANNOUNCEMENT,
                    link: '/announcements',
                    priority: announcement.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
                    metadata: { announcementId: announcement.id },
                }).catch((err) => {
                    console.warn('[Broadcast Announcement Notification Error]:', err.message);
                });
            }
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: 'PLATFORM_ANNOUNCEMENT_BROADCAST',
                entityType: 'ANNOUNCEMENT',
                entityId: announcement.id,
                metadata: { title: announcement.title },
                req,
            });
            res.status(201).json({
                success: true,
                data: { announcement },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // 15. List broadcast announcements created by Master Admins
    static async listBroadcastAnnouncements(req, res, next) {
        try {
            const announcements = await prisma_1.prisma.announcement.findMany({
                where: {
                    author: {
                        isSuperAdmin: true,
                    },
                },
                include: {
                    author: { select: { id: true, fullName: true, avatarUrl: true, email: true } },
                    _count: {
                        select: { reads: true },
                    },
                },
                orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
            });
            const formatted = announcements.map((a) => ({
                ...a,
                readCount: a._count.reads,
            }));
            res.json({
                success: true,
                data: { announcements: formatted },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.MasterAdminController = MasterAdminController;
