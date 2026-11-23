"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.UserController = void 0;
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const userCode_service_1 = require("../services/userCode.service");
const client_1 = require("@prisma/client");
class UserController {
    // Admin: List all team members with search, filters, pagination, and task counts
    // Scoped strictly to the Company Admin's company (or all if Master Admin)
    static async listMembers(req, res, next) {
        try {
            const user = req.user;
            const page = parseInt(req.query.page) || 1;
            const limit = parseInt(req.query.limit) || 20;
            const rawSearch = req.query.search;
            const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
            const status = req.query.status;
            const department = req.query.department;
            const andConditions = [];
            // Company isolation: Company Admin only manages employees in their company + self
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    andConditions.push({
                        OR: [
                            { adminId: user.userId },
                            { id: user.userId },
                        ],
                    });
                }
                else {
                    andConditions.push({
                        OR: [
                            { adminId: user.adminId || '__NONE__' },
                            { id: user.adminId || '__NONE__' },
                            { id: user.userId },
                        ],
                    });
                }
            }
            if (status && status !== 'undefined' && Object.values(client_1.AccountStatus).includes(status)) {
                andConditions.push({ status: status });
            }
            if (department && department !== 'undefined' && department !== 'ALL' && department.trim()) {
                andConditions.push({ department: department.trim() });
            }
            if (search) {
                andConditions.push({
                    OR: [
                        { fullName: { contains: search, mode: 'insensitive' } },
                        { userCode: { contains: search, mode: 'insensitive' } },
                        { email: { contains: search, mode: 'insensitive' } },
                        { jobTitle: { contains: search, mode: 'insensitive' } },
                        { department: { contains: search, mode: 'insensitive' } },
                    ],
                });
            }
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const [total, members] = await Promise.all([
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
                        createdAt: true,
                        _count: {
                            select: {
                                assignedTasks: true,
                                projectMemberships: true,
                            },
                        },
                    },
                    orderBy: { createdAt: 'desc' },
                    skip: (page - 1) * limit,
                    take: limit,
                }),
            ]);
            res.json({
                success: true,
                data: {
                    members,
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
    // Get specific team member profile
    static async getMember(req, res, next) {
        try {
            const id = req.params.id;
            const user = req.user;
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    userCodePrefix: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    phone: true,
                    avatarUrl: true,
                    timezone: true,
                    isSuperAdmin: true,
                    adminId: true,
                    createdAt: true,
                    projectMemberships: {
                        include: {
                            project: {
                                select: { id: true, name: true, status: true },
                            },
                        },
                    },
                    _count: {
                        select: {
                            assignedTasks: true,
                            submittedReports: true,
                        },
                    },
                },
            });
            if (!targetUser) {
                res.status(404).json({
                    success: false,
                    error: { message: 'User not found' },
                });
                return;
            }
            // Multi-tenant Company Authorization Check:
            if (!user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    // Company admin can only view themselves and members under their company
                    const belongsToCompany = targetUser.id === user.userId || targetUser.adminId === user.userId;
                    if (!belongsToCompany) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. This member does not belong to your company.' },
                        });
                        return;
                    }
                }
                else {
                    // Employee can only view themselves and members in the same company
                    const currentUserRecord = await prisma_1.prisma.user.findUnique({
                        where: { id: user.userId },
                        select: { adminId: true },
                    });
                    const belongsToCompany = targetUser.id === user.userId ||
                        (currentUserRecord?.adminId &&
                            (targetUser.adminId === currentUserRecord.adminId || targetUser.id === currentUserRecord.adminId));
                    if (!belongsToCompany) {
                        res.status(403).json({
                            success: false,
                            error: { message: 'Access denied. You can only view members within your company.' },
                        });
                        return;
                    }
                }
            }
            res.json({
                success: true,
                data: { user: targetUser },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Self: Update own profile
    static async updateOwnProfile(req, res, next) {
        try {
            const userId = req.user.userId;
            const { fullName, phone, department, jobTitle, timezone, avatarUrl, notificationPreferences, userCodePrefix, dateOfBirth, showBirthdayToTeam } = req.body;
            // Validate dateOfBirth if provided (only for regular employees; omitted for admins)
            let parsedDob = undefined;
            const isOperatorAdmin = req.user.role === client_1.Role.ADMIN || !!req.user.isSuperAdmin;
            if (!isOperatorAdmin && dateOfBirth !== undefined) {
                if (!dateOfBirth) {
                    parsedDob = null;
                }
                else {
                    const d = new Date(dateOfBirth);
                    if (isNaN(d.getTime())) {
                        res.status(400).json({ success: false, error: { message: 'Date of Birth must be a valid date.' } });
                        return;
                    }
                    if (d > new Date()) {
                        res.status(400).json({ success: false, error: { message: 'Date of Birth cannot be in the future.' } });
                        return;
                    }
                    parsedDob = d;
                }
            }
            // Clean and validate phone if provided
            let cleanPhone = undefined;
            if (phone !== undefined) {
                if (!phone || !phone.toString().trim()) {
                    cleanPhone = null;
                }
                else {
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
            }
            // Clean prefix if provided by an admin
            let cleanedPrefix = undefined;
            let newAdminUserCode = undefined;
            if (userCodePrefix !== undefined) {
                if (!userCodePrefix || !userCodePrefix.toString().trim()) {
                    cleanedPrefix = null;
                }
                else {
                    cleanedPrefix = userCode_service_1.UserCodeService.cleanPrefix(userCodePrefix.toString());
                }
            }
            // Check if userCodePrefix is already locked
            if (cleanedPrefix !== undefined) {
                const existingUser = await prisma_1.prisma.user.findUnique({
                    where: { id: userId },
                    select: { userCodePrefix: true, userCode: true, role: true, isSuperAdmin: true },
                });
                // If admin already has an assigned, locked userCode (e.g. PREFIX-001)
                if (existingUser?.userCode &&
                    existingUser.userCode.trim() !== '' &&
                    cleanedPrefix !== existingUser.userCodePrefix) {
                    res.status(400).json({
                        success: false,
                        error: {
                            message: `Team User Code prefix is permanently locked as "${existingUser.userCodePrefix}" (Code: ${existingUser.userCode}) and cannot be changed.`,
                        },
                    });
                    return;
                }
                // Validate prefix format: must be at least 2 alphanumeric characters
                if (cleanedPrefix) {
                    if (cleanedPrefix.length < 2 || cleanedPrefix.length > 10) {
                        res.status(400).json({
                            success: false,
                            error: {
                                message: 'Team User Code prefix must be between 2 and 10 characters (letters and numbers only).',
                            },
                        });
                        return;
                    }
                    // Check if another company admin is already using this prefix
                    const duplicate = await prisma_1.prisma.user.findFirst({
                        where: {
                            id: { not: userId },
                            OR: [
                                { userCodePrefix: cleanedPrefix },
                                { userCode: `${cleanedPrefix}-001` },
                            ],
                        },
                    });
                    if (duplicate) {
                        res.status(400).json({
                            success: false,
                            error: {
                                message: `The prefix "${cleanedPrefix}" is already in use by another workspace. Please choose a different prefix.`,
                            },
                        });
                        return;
                    }
                    // For Company Admin: assign {PREFIX}-001 exclusively to admin
                    if (req.user.role === client_1.Role.ADMIN && !req.user.isSuperAdmin) {
                        newAdminUserCode = `${cleanedPrefix}-001`;
                    }
                }
            }
            // Note: role and status are intentionally excluded from self-updates.
            // Regular employees cannot edit Department or Role/Title; only Sub Admin/Super Admin can.
            const updatedUser = await prisma_1.prisma.user.update({
                where: { id: userId },
                data: {
                    ...(fullName && { fullName: fullName.trim() }),
                    phone: cleanPhone !== undefined ? cleanPhone : undefined,
                    ...(isOperatorAdmin && department !== undefined && { department }),
                    ...(isOperatorAdmin && jobTitle !== undefined && { jobTitle }),
                    timezone: timezone !== undefined ? timezone : undefined,
                    avatarUrl: avatarUrl !== undefined ? avatarUrl : undefined,
                    notificationPreferences: notificationPreferences !== undefined ? notificationPreferences : undefined,
                    ...(cleanedPrefix !== undefined && { userCodePrefix: cleanedPrefix }),
                    ...(newAdminUserCode !== undefined && { userCode: newAdminUserCode }),
                    ...(parsedDob !== undefined && { dateOfBirth: parsedDob }),
                    ...(!isOperatorAdmin && showBirthdayToTeam !== undefined && { showBirthdayToTeam: Boolean(showBirthdayToTeam) }),
                },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    userCodePrefix: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    phone: true,
                    avatarUrl: true,
                    timezone: true,
                    dateOfBirth: true,
                    showBirthdayToTeam: true,
                    notificationPreferences: true,
                    updatedAt: true,
                },
            });
            // When Sub Admin changes prefix, cascade update managed team members and invitations
            if (cleanedPrefix && req.user.role === client_1.Role.ADMIN && !req.user.isSuperAdmin) {
                const managedUsers = await prisma_1.prisma.user.findMany({
                    where: { adminId: userId },
                    orderBy: { createdAt: 'asc' },
                    select: { id: true },
                });
                for (let i = 0; i < managedUsers.length; i++) {
                    const empCode = `${cleanedPrefix}-${String(i + 2).padStart(3, '0')}`;
                    await prisma_1.prisma.user.update({
                        where: { id: managedUsers[i].id },
                        data: { userCode: empCode },
                    });
                }
                const managedInvs = await prisma_1.prisma.invitation.findMany({
                    where: { invitedById: userId },
                    orderBy: { createdAt: 'asc' },
                    select: { id: true },
                });
                for (let i = 0; i < managedInvs.length; i++) {
                    const invCode = `${cleanedPrefix}-${String(i + 2).padStart(3, '0')}`;
                    await prisma_1.prisma.invitation.update({
                        where: { id: managedInvs[i].id },
                        data: { userCode: invCode },
                    });
                }
            }
            await audit_service_1.AuditService.log({
                actorId: userId,
                action: 'PROFILE_UPDATED',
                entityType: 'USER',
                entityId: userId,
                req,
            });
            res.json({
                success: true,
                data: { user: updatedUser },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Update user account status (Activate / Deactivate / Suspend)
    static async updateMemberStatus(req, res, next) {
        try {
            const id = req.params.id;
            const { status } = req.body;
            const operator = req.user;
            if (!Object.values(client_1.AccountStatus).includes(status)) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Invalid account status value' },
                });
                return;
            }
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id },
            });
            if (!targetUser) {
                res.status(404).json({
                    success: false,
                    error: { message: 'User not found' },
                });
                return;
            }
            // Safeguard: Master Admin cannot be modified from workspace endpoints
            if (targetUser.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Master Administrator account status cannot be altered here.' },
                });
                return;
            }
            // Multi-tenant check: Company Admin can only update status of employees belonging to their company
            if (!operator.isSuperAdmin) {
                if (targetUser.adminId !== operator.userId) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only manage employees belonging to your company.' },
                    });
                    return;
                }
            }
            // Safeguard: Never deactivate the only active Admin
            if (targetUser.role === client_1.Role.ADMIN && status !== client_1.AccountStatus.ACTIVE) {
                const activeAdminCount = await prisma_1.prisma.user.count({
                    where: { role: client_1.Role.ADMIN, status: client_1.AccountStatus.ACTIVE },
                });
                if (activeAdminCount <= 1) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'The primary workspace Admin cannot be deactivated.' },
                    });
                    return;
                }
            }
            const updated = await prisma_1.prisma.user.update({
                where: { id },
                data: { status },
                select: { id: true, fullName: true, email: true, status: true, role: true },
            });
            await audit_service_1.AuditService.log({
                actorId: req.user.userId,
                action: `USER_STATUS_CHANGED_${status}`,
                entityType: 'USER',
                entityId: id,
                metadata: { newStatus: status, userEmail: targetUser.email },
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
    // Admin / Sub Admin: Update managed member's role, department, and job title
    static async updateMember(req, res, next) {
        try {
            const id = req.params.id;
            const operator = req.user;
            const adminId = operator.userId;
            const { role, department, jobTitle } = req.body;
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id },
            });
            if (!targetUser) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Member not found.' },
                });
                return;
            }
            // Check workspace boundary: non-super-admins can only manage their own workspace members
            if (!operator.isSuperAdmin && targetUser.adminId !== adminId && targetUser.id !== adminId) {
                res.status(403).json({
                    success: false,
                    error: { message: 'You do not have permission to manage this user.' },
                });
                return;
            }
            if (targetUser.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Master Admin cannot be modified.' },
                });
                return;
            }
            // Safeguard: Do not demote the last active admin
            if (targetUser.role === client_1.Role.ADMIN && role === client_1.Role.USER) {
                const activeAdminCount = await prisma_1.prisma.user.count({
                    where: { role: client_1.Role.ADMIN, status: client_1.AccountStatus.ACTIVE },
                });
                if (activeAdminCount <= 1) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'The primary workspace Admin cannot be demoted to User.' },
                    });
                    return;
                }
            }
            const updated = await prisma_1.prisma.user.update({
                where: { id },
                data: {
                    ...(role && { role: role }),
                    ...(department !== undefined && { department: department ? department.trim() : null }),
                    ...(jobTitle !== undefined && { jobTitle: jobTitle ? jobTitle.trim() : null }),
                },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    role: true,
                    department: true,
                    jobTitle: true,
                    status: true,
                },
            });
            await audit_service_1.AuditService.log({
                actorId: adminId,
                action: 'MEMBER_UPDATED_BY_SUB_ADMIN',
                entityType: 'USER',
                entityId: id,
                metadata: { role, department, jobTitle, targetEmail: targetUser.email },
                req,
            });
            res.json({
                success: true,
                data: { user: updated },
                message: `Member ${updated.fullName} updated successfully.`,
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Permanently delete a team member
    static async deleteMember(req, res, next) {
        try {
            const id = req.params.id;
            const operator = req.user;
            const adminId = operator.userId;
            if (id === adminId) {
                res.status(400).json({
                    success: false,
                    error: { message: 'You cannot delete your own account.' },
                });
                return;
            }
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id },
            });
            if (!targetUser) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Member not found' },
                });
                return;
            }
            if (targetUser.isSuperAdmin) {
                res.status(403).json({
                    success: false,
                    error: { message: 'Master Administrator account cannot be deleted.' },
                });
                return;
            }
            // Multi-tenant check: Company Admin can only delete members belonging to their company
            if (!operator.isSuperAdmin) {
                if (targetUser.adminId !== adminId) {
                    res.status(403).json({
                        success: false,
                        error: { message: 'Access denied. You can only delete members belonging to your company.' },
                    });
                    return;
                }
            }
            // Safeguard: Do not delete the only active Admin
            if (targetUser.role === client_1.Role.ADMIN) {
                const activeAdminCount = await prisma_1.prisma.user.count({
                    where: { role: client_1.Role.ADMIN, status: client_1.AccountStatus.ACTIVE },
                });
                if (targetUser.status === client_1.AccountStatus.ACTIVE && activeAdminCount <= 1) {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Cannot delete the only active workspace Admin.' },
                    });
                    return;
                }
            }
            await prisma_1.prisma.$transaction(async (tx) => {
                // 1. Reassign projects created by this user to the operating admin
                await tx.project.updateMany({
                    where: { creatorId: id },
                    data: { creatorId: adminId },
                });
                // 2. Clear project ownership if user was assigned as owner
                await tx.project.updateMany({
                    where: { ownerId: id },
                    data: { ownerId: null },
                });
                // 3. Reassign tasks created by this user to the operating admin
                await tx.task.updateMany({
                    where: { creatorId: id },
                    data: { creatorId: adminId },
                });
                // 4. Unassign tasks assigned to this user
                await tx.task.updateMany({
                    where: { assigneeId: id },
                    data: { assigneeId: null },
                });
                // 5. Reassign announcements authored by this user
                await tx.announcement.updateMany({
                    where: { authorId: id },
                    data: { authorId: adminId },
                });
                // 6. Reassign uploaded attachments to operating admin
                await tx.attachment.updateMany({
                    where: { uploaderId: id },
                    data: { uploaderId: adminId },
                });
                // 7. Reassign submitted reports
                await tx.report.updateMany({
                    where: { submitterId: id },
                    data: { submitterId: adminId },
                });
                // 8. Clear reviewer on reports reviewed by this user
                await tx.report.updateMany({
                    where: { reviewerId: id },
                    data: { reviewerId: null },
                });
                // 9. Reassign invitations sent by this user
                await tx.invitation.updateMany({
                    where: { invitedById: id },
                    data: { invitedById: adminId },
                });
                // 10. Clean up direct conversations involving this user
                const userDirectMemberships = await tx.conversationMembership.findMany({
                    where: {
                        userId: id,
                        conversation: { type: client_1.ConversationType.DIRECT },
                    },
                    select: { conversationId: true },
                });
                if (userDirectMemberships.length > 0) {
                    const directConvIds = userDirectMemberships.map((m) => m.conversationId);
                    await tx.conversation.deleteMany({
                        where: { id: { in: directConvIds } },
                    });
                }
                // 11. Delete messages sent by this user
                await tx.message.deleteMany({
                    where: { senderId: id },
                });
                // 12. Clear audit log references
                await tx.auditLog.updateMany({
                    where: { actorId: id },
                    data: { actorId: null },
                });
                // 13. Clean up birthday notification logs
                if (tx.birthdayNotificationLog) {
                    await tx.birthdayNotificationLog.deleteMany({
                        where: { OR: [{ employeeId: id }, { recipientId: id }] },
                    });
                }
                // 14. Clean up any historical invitations for this member so their userCode is immediately liberated
                await tx.invitation.deleteMany({
                    where: {
                        OR: [
                            { email: targetUser.email },
                            ...(targetUser.userCode ? [{ userCode: targetUser.userCode }] : []),
                        ],
                    },
                });
                // 15. Finally delete the user record (cascading deletes will handle memberships, tokens, etc.)
                await tx.user.delete({
                    where: { id },
                });
            });
            await audit_service_1.AuditService.log({
                actorId: adminId,
                action: 'USER_DELETED',
                entityType: 'USER',
                entityId: id,
                metadata: {
                    deletedUserEmail: targetUser.email,
                    deletedUserName: targetUser.fullName,
                    deletedUserRole: targetUser.role,
                },
                req,
            });
            res.json({
                success: true,
                data: { message: `Member ${targetUser.fullName} has been successfully deleted.` },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // List all available users for selectors and chat (Company-scoped)
    static async listActiveMembersForSelect(req, res, next) {
        try {
            const user = req.user;
            const andConditions = [{ status: { not: client_1.AccountStatus.SUSPENDED } }];
            if (user && !user.isSuperAdmin) {
                if (user.role === client_1.Role.ADMIN) {
                    andConditions.push({
                        OR: [
                            { adminId: user.userId },
                            { id: user.userId },
                        ],
                    });
                }
                else {
                    // Employee: only teammate employees under the same admin, and their admin
                    let adminId = user.adminId;
                    if (adminId === undefined) {
                        const currentUserRecord = await prisma_1.prisma.user.findUnique({
                            where: { id: user.userId },
                            select: { adminId: true },
                        });
                        adminId = currentUserRecord?.adminId;
                    }
                    if (adminId) {
                        andConditions.push({
                            OR: [
                                { adminId: adminId },
                                { id: adminId },
                                { id: user.userId },
                            ],
                        });
                    }
                    else {
                        andConditions.push({ id: user.userId });
                    }
                }
            }
            const users = await prisma_1.prisma.user.findMany({
                where: { AND: andConditions },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    userCodePrefix: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    avatarUrl: true,
                },
                orderBy: { fullName: 'asc' },
            });
            res.json({
                success: true,
                data: { users },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.UserController = UserController;
