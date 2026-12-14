"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DepartmentController = void 0;
const prisma_1 = require("../database/prisma");
const ensureSupervisorSchema_1 = require("../database/ensureSupervisorSchema");
class DepartmentController {
    // Admin: List all departments for current workspace with assigned users & pending invited members
    static async listDepartments(req, res, next) {
        try {
            const user = req.user;
            const adminId = user.userId || user.id;
            // 1. Fetch configured departments
            let configuredDepartments = await prisma_1.prisma.department.findMany({
                where: user.isSuperAdmin ? {} : { adminId },
                orderBy: { createdAt: 'asc' },
            });
            // 2. Fetch all registered active users under this admin (or all if super admin)
            const workspaceUsers = await prisma_1.prisma.user.findMany({
                where: {
                    ...(user.isSuperAdmin
                        ? {}
                        : {
                            OR: [
                                { adminId },
                                { id: adminId }, // Include admin if they have a department
                            ],
                        }),
                    isDeleted: false,
                },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    jobTitle: true,
                    department: true,
                    status: true,
                    avatarUrl: true,
                    role: true,
                },
                orderBy: { fullName: 'asc' },
            });
            // 3. Fetch all pending invitations with an assigned department
            const pendingInvitations = await prisma_1.prisma.invitation.findMany({
                where: {
                    ...(user.isSuperAdmin ? {} : { invitedById: adminId }),
                    status: 'PENDING',
                },
                select: {
                    id: true,
                    email: true,
                    department: true,
                    jobTitle: true,
                    userCode: true,
                    status: true,
                    createdAt: true,
                },
                orderBy: { createdAt: 'desc' },
            });
            // 4. Combine registered users + pending invited members
            const [userSupMap, invSupMap] = await Promise.all([
                (0, ensureSupervisorSchema_1.getUserSupervisorMap)(workspaceUsers.map((u) => u.id)),
                (0, ensureSupervisorSchema_1.getInvitationSupervisorMap)(pendingInvitations.map((inv) => inv.id)),
            ]);
            const allMembers = [
                ...workspaceUsers.map((u) => ({
                    ...u,
                    isSupervisor: userSupMap.get(u.id) ?? false,
                    isPendingInvite: false,
                })),
                ...pendingInvitations
                    .filter((inv) => inv.department && inv.department.trim())
                    .map((inv) => ({
                    id: inv.id,
                    fullName: inv.email.split('@')[0],
                    email: inv.email,
                    userCode: inv.userCode,
                    jobTitle: inv.jobTitle || 'Invited Member',
                    department: inv.department,
                    status: 'PENDING',
                    avatarUrl: null,
                    role: 'USER',
                    isSupervisor: invSupMap.get(inv.id) ?? false,
                    isPendingInvite: true,
                })),
            ];
            // 5. Auto-sync: If any user or pending invite has a department not yet in the table, register it automatically
            const existingNames = new Set(configuredDepartments.map((d) => d.name.trim().toLowerCase()));
            for (const m of allMembers) {
                if (m.department && m.department.trim()) {
                    const deptKey = m.department.trim().toLowerCase();
                    if (!existingNames.has(deptKey)) {
                        try {
                            const newDept = await prisma_1.prisma.department.create({
                                data: {
                                    name: m.department.trim(),
                                    status: 'ACTIVE',
                                    adminId,
                                },
                            });
                            configuredDepartments.push(newDept);
                            existingNames.add(deptKey);
                        }
                        catch {
                            // Ignore duplicate race conditions
                        }
                    }
                }
            }
            // 6. Map departments with assigned users (both registered and pending invited)
            const result = configuredDepartments.map((dept) => {
                const usersInDept = allMembers.filter((m) => m.department && m.department.trim().toLowerCase() === dept.name.trim().toLowerCase());
                return {
                    id: dept.id,
                    name: dept.name,
                    status: dept.status || 'ACTIVE',
                    userCount: usersInDept.length,
                    users: usersInDept,
                    createdAt: dept.createdAt,
                    updatedAt: dept.updatedAt,
                };
            });
            res.status(200).json({
                success: true,
                data: {
                    departments: result,
                    total: result.length,
                },
            });
        }
        catch (err) {
            next(err);
        }
    }
    // Admin: Create a new department
    static async createDepartment(req, res, next) {
        try {
            const user = req.user;
            const adminId = user.userId || user.id;
            const { name, status } = req.body;
            if (!name || !name.trim()) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Department name is required.' },
                });
                return;
            }
            const trimmedName = name.trim();
            // Check if already exists for this admin
            const existing = await prisma_1.prisma.department.findFirst({
                where: {
                    adminId,
                    name: { equals: trimmedName, mode: 'insensitive' },
                },
            });
            if (existing) {
                res.status(400).json({
                    success: false,
                    error: { message: `Department "${trimmedName}" already exists.` },
                });
                return;
            }
            const newDept = await prisma_1.prisma.department.create({
                data: {
                    name: trimmedName,
                    status: status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
                    adminId,
                },
            });
            res.status(201).json({
                success: true,
                data: {
                    department: {
                        ...newDept,
                        userCount: 0,
                        users: [],
                    },
                },
                message: `Department "${trimmedName}" created successfully.`,
            });
        }
        catch (err) {
            next(err);
        }
    }
    // Admin: Toggle department active/inactive status
    static async updateStatus(req, res, next) {
        try {
            const user = req.user;
            const adminId = user.userId || user.id;
            const { id } = req.params;
            const { status } = req.body;
            const dept = await prisma_1.prisma.department.findUnique({
                where: { id },
            });
            if (!dept || (!user.isSuperAdmin && dept.adminId !== adminId)) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Department not found.' },
                });
                return;
            }
            let newStatus;
            if (status && (status === 'ACTIVE' || status === 'INACTIVE')) {
                newStatus = status;
            }
            else {
                newStatus = dept.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
            }
            const updated = await prisma_1.prisma.department.update({
                where: { id },
                data: { status: newStatus },
            });
            res.status(200).json({
                success: true,
                data: { department: updated },
                message: `Department "${dept.name}" status changed to ${newStatus}.`,
            });
        }
        catch (err) {
            next(err);
        }
    }
    // Admin: Delete a department
    static async deleteDepartment(req, res, next) {
        try {
            const user = req.user;
            const adminId = user.userId || user.id;
            const { id } = req.params;
            const dept = await prisma_1.prisma.department.findUnique({
                where: { id },
            });
            if (!dept || (!user.isSuperAdmin && dept.adminId !== adminId)) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Department not found.' },
                });
                return;
            }
            // Unassign this department from members and pending invitations
            const unassignAdminFilter = user.isSuperAdmin ? {} : { adminId };
            await prisma_1.prisma.user.updateMany({
                where: {
                    ...unassignAdminFilter,
                    department: dept.name,
                },
                data: { department: null },
            });
            await prisma_1.prisma.invitation.updateMany({
                where: {
                    ...(user.isSuperAdmin ? {} : { invitedById: adminId }),
                    department: dept.name,
                },
                data: { department: null },
            });
            await prisma_1.prisma.department.delete({
                where: { id },
            });
            res.status(200).json({
                success: true,
                message: `Department "${dept.name}" has been permanently deleted.`,
            });
        }
        catch (err) {
            next(err);
        }
    }
}
exports.DepartmentController = DepartmentController;
