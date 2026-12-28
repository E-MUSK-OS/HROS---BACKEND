import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { AuditService } from '../services/audit.service';
import { UserCodeService } from '../services/userCode.service';
import { getUserSupervisorMap, setUserSupervisor } from '../database/ensureSupervisorSchema';
import { invalidateUserAuthCache } from '../middlewares/auth.middleware';
import { AccountStatus, Role, ConversationType } from '@prisma/client';
import { TokenPayload } from '../services/auth.service';
import { ensureAttendanceSchema, normalizeDeviceEmployeeId } from '../database/ensureAttendanceSchema';
import { parseAndValidateExcelSheet, buildExcelBuffer } from '../utils/excel';
import {
  PERMISSION_CATALOG,
  VALID_PERMISSION_KEYS,
  getUserPermissionsMap,
  setUserPermissions,
} from '../database/ensurePermissionsSchema';
import { NotificationService } from '../services/notification.service';
import { SocketService } from '../services/socket.service';
import { NotificationType } from '@prisma/client';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';

const TEAM_EDIT_EXCEL_HEADERS = [
  'User Name',
  'System Role',
  'Department',
  'Job Title / Designation',
  'Employee ID (Punching Machine)',
  'Basic Salary (Monthly)',
  'Hours / Day',
] as const;

export interface AuthenticatedRequest extends Request {
  user?: TokenPayload;
}

let userSalaryColsReady = false;
async function ensureUserSalaryColumns(): Promise<void> {
  if (userSalaryColsReady) return;
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "basicSalary" DOUBLE PRECISION NOT NULL DEFAULT 0;
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "dailyHours" DOUBLE PRECISION NOT NULL DEFAULT 8;
  `);
  userSalaryColsReady = true;
}

export class UserController {
  // Admin: List all team members with search, filters, pagination, and task counts
  // Scoped strictly to the Company Admin's company (or all if Master Admin)
  static async listMembers(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureUserSalaryColumns();
      await ensureAttendanceSchema();
      await ensureTaskBoardSchema();
      const user = req.user!;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const rawSearch = req.query.search as string | undefined;
      const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
      const status = req.query.status as string | undefined;
      const department = req.query.department as string | undefined;

      const andConditions: any[] = [];

      // Company isolation: Company Admin only manages employees in their company + self
      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { adminId: user.userId },
              { id: user.userId },
            ],
          });
        } else {
          andConditions.push({
            OR: [
              { adminId: user.adminId || '__NONE__' },
              { id: user.adminId || '__NONE__' },
              { id: user.userId },
            ],
          });
        }
      }

      if (status && status !== 'undefined' && Object.values(AccountStatus).includes(status as AccountStatus)) {
        andConditions.push({ status: status as AccountStatus });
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

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const [total, members] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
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

      const memberIds = members.map((m) => m.id);
      const [salaryRows, tbTaskRows, supervisorMap, permissionsMap] = await Promise.all([
        memberIds.length > 0
          ? prisma.$queryRawUnsafe<Array<{ id: string; basicSalary: number; dailyHours: number; deviceEmployeeId: string | null }>>(
              `SELECT "id", "basicSalary", "dailyHours", "deviceEmployeeId" FROM "User" WHERE "id" = ANY($1::text[])`,
              memberIds
            )
          : Promise.resolve([]),
        memberIds.length > 0
          ? prisma.$queryRawUnsafe<Array<{ assigneeId: string; cnt: number }>>(
              `SELECT i."assigneeId", COUNT(DISTINCT i."taskId")::int AS "cnt"
               FROM "TaskBoardItem" i
               WHERE i."assigneeId" = ANY($1::text[])
               GROUP BY i."assigneeId"`,
              memberIds
            )
          : Promise.resolve([]),
        getUserSupervisorMap(memberIds),
        getUserPermissionsMap(memberIds),
      ]);
      const salaryMap = new Map(salaryRows.map((r) => [r.id, r]));
      const tbTaskCountMap = new Map(tbTaskRows.map((r) => [r.assigneeId, Number(r.cnt || 0)]));
      const enrichedMembers = members.map((m) => {
        const s = salaryMap.get(m.id);
        const tbCount = tbTaskCountMap.get(m.id) || 0;
        return {
          ...m,
          _count: {
            ...m._count,
            assignedTasks: (m._count?.assignedTasks || 0) + tbCount,
          },
          isSupervisor: supervisorMap.get(m.id) ?? false,
          permissions: permissionsMap.get(m.id) ?? [],
          basicSalary: s ? Number(s.basicSalary) || 0 : 0,
          dailyHours: s ? Number(s.dailyHours) || 8 : 8,
          deviceEmployeeId: s?.deviceEmployeeId ?? null,
        };
      });

      res.json({
        success: true,
        data: {
          members: enrichedMembers,
          pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Get specific team member profile
  static async getMember(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureAttendanceSchema();
      const id = req.params.id as string;
      const user = req.user!;

      const targetUser = await prisma.user.findUnique({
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
        if (user.role === Role.ADMIN) {
          // Company admin can only view themselves and members under their company
          const belongsToCompany = targetUser.id === user.userId || targetUser.adminId === user.userId;
          if (!belongsToCompany) {
            res.status(403).json({
              success: false,
              error: { message: 'Access denied. This member does not belong to your company.' },
            });
            return;
          }
        } else {
          // Employee can only view themselves and members in the same company
          const currentUserRecord = await prisma.user.findUnique({
            where: { id: user.userId },
            select: { adminId: true },
          });
          const belongsToCompany =
            targetUser.id === user.userId ||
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

      const extraRows = await prisma.$queryRawUnsafe<Array<{ deviceEmployeeId: string | null }>>(
        `SELECT "deviceEmployeeId" FROM "User" WHERE "id" = $1 LIMIT 1`,
        targetUser.id
      );

      res.json({
        success: true,
        data: {
          user: {
            ...targetUser,
            deviceEmployeeId: extraRows[0]?.deviceEmployeeId ?? null,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Self: Update own profile
  static async updateOwnProfile(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const { fullName, phone, department, jobTitle, timezone, avatarUrl, notificationPreferences, userCodePrefix, dateOfBirth, showBirthdayToTeam } = req.body;

      // Validate dateOfBirth if provided (only for regular employees; omitted for admins)
      let parsedDob: Date | null | undefined = undefined;
      const isOperatorAdmin = req.user!.role === Role.ADMIN || !!req.user!.isSuperAdmin;

      if (!isOperatorAdmin && dateOfBirth !== undefined) {
        if (!dateOfBirth) {
          parsedDob = null;
        } else {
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
      let cleanPhone: string | null | undefined = undefined;
      if (phone !== undefined) {
        if (!phone || !phone.toString().trim()) {
          cleanPhone = null;
        } else {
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
      let cleanedPrefix: string | null | undefined = undefined;
      let newAdminUserCode: string | undefined = undefined;

      if (userCodePrefix !== undefined) {
        if (!userCodePrefix || !userCodePrefix.toString().trim()) {
          cleanedPrefix = null;
        } else {
          cleanedPrefix = UserCodeService.cleanPrefix(userCodePrefix.toString());
        }
      }

      // Check if userCodePrefix is already locked
      if (cleanedPrefix !== undefined) {
        const existingUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { userCodePrefix: true, userCode: true, role: true, isSuperAdmin: true },
        });

        // If admin already has an assigned, locked userCode (e.g. PREFIX-001)
        if (
          existingUser?.userCode &&
          existingUser.userCode.trim() !== '' &&
          cleanedPrefix !== existingUser.userCodePrefix
        ) {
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
          const duplicate = await prisma.user.findFirst({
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
          if (req.user!.role === Role.ADMIN && !req.user!.isSuperAdmin) {
            newAdminUserCode = `${cleanedPrefix}-001`;
          }
        }
      }

      // Note: role and status are intentionally excluded from self-updates.
      // Regular employees cannot edit Department or Role/Title; only Sub Admin/Super Admin can.
      const updatedUser = await prisma.user.update({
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
        } as any,
      });

      // When Sub Admin changes prefix, cascade update managed team members and invitations
      if (cleanedPrefix && req.user!.role === Role.ADMIN && !req.user!.isSuperAdmin) {
        const managedUsers = await prisma.user.findMany({
          where: { adminId: userId },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });

        for (let i = 0; i < managedUsers.length; i++) {
          const empCode = `${cleanedPrefix}-${String(i + 2).padStart(3, '0')}`;
          await prisma.user.update({
            where: { id: managedUsers[i].id },
            data: { userCode: empCode },
          });
        }

        const managedInvs = await prisma.invitation.findMany({
          where: { invitedById: userId },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });

        for (let i = 0; i < managedInvs.length; i++) {
          const invCode = `${cleanedPrefix}-${String(i + 2).padStart(3, '0')}`;
          await prisma.invitation.update({
            where: { id: managedInvs[i].id },
            data: { userCode: invCode },
          });
        }
      }

      await AuditService.log({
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
    } catch (error) {
      next(error);
    }
  }

  // Admin: Update user account status (Activate / Deactivate / Suspend)
  static async updateMemberStatus(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const { status } = req.body;
      const operator = req.user!;

      if (!Object.values(AccountStatus).includes(status)) {
        res.status(400).json({
          success: false,
          error: { message: 'Invalid account status value' },
        });
        return;
      }

      const targetUser = await prisma.user.findUnique({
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
      if (targetUser.role === Role.ADMIN && status !== AccountStatus.ACTIVE) {
        const activeAdminCount = await prisma.user.count({
          where: { role: Role.ADMIN, status: AccountStatus.ACTIVE },
        });
        if (activeAdminCount <= 1) {
          res.status(400).json({
            success: false,
            error: { message: 'The primary workspace Admin cannot be deactivated.' },
          });
          return;
        }
      }

      const updated = await prisma.user.update({
        where: { id },
        data: { status },
        select: { id: true, fullName: true, email: true, status: true, role: true },
      });

      await AuditService.log({
        actorId: req.user!.userId,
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
    } catch (error) {
      next(error);
    }
  }

  // Admin / Sub Admin: Update managed member's role, department, and job title
  static async updateMember(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureUserSalaryColumns();
      await ensureAttendanceSchema();
      await ensureTaskBoardSchema();
      const id = req.params.id as string;
      const operator = req.user!;
      const adminId = operator.userId;
      const { role, isSupervisor, department, jobTitle, basicSalary, dailyHours, deviceEmployeeId } = req.body;

      const targetUser = await prisma.user.findUnique({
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
      if (targetUser.role === Role.ADMIN && role === Role.USER) {
        const activeAdminCount = await prisma.user.count({
          where: { role: Role.ADMIN, status: AccountStatus.ACTIVE },
        });
        if (activeAdminCount <= 1) {
          res.status(400).json({
            success: false,
            error: { message: 'The primary workspace Admin cannot be demoted to User.' },
          });
          return;
        }
      }

      // Validate company-scoped uniqueness of punching machine Employee ID if provided
      const hasDeviceIdField = deviceEmployeeId !== undefined;
      const normalizedDeviceEmployeeId = hasDeviceIdField ? normalizeDeviceEmployeeId(deviceEmployeeId) : undefined;
      const companyAdminId = targetUser.adminId || targetUser.id;

      if (hasDeviceIdField && normalizedDeviceEmployeeId) {
        if (normalizedDeviceEmployeeId.length > 50) {
          res.status(400).json({
            success: false,
            error: { message: 'Employee ID cannot exceed 50 characters.' },
          });
          return;
        }

        const duplicateUsers = await prisma.$queryRawUnsafe<Array<{ id: string; fullName: string }>>(
          `SELECT "id", "fullName" FROM "User"
           WHERE COALESCE("adminId", "id") = $1
             AND "id" <> $2
             AND "deviceEmployeeId" = $3
             AND "isDeleted" = false
           LIMIT 1`,
          companyAdminId,
          id,
          normalizedDeviceEmployeeId
        );
        if (duplicateUsers.length > 0) {
          res.status(400).json({
            success: false,
            error: {
              message: `Employee ID "${normalizedDeviceEmployeeId}" is already assigned to ${duplicateUsers[0].fullName} in your company.`,
            },
          });
          return;
        }

        const duplicateInvites = await prisma.$queryRawUnsafe<Array<{ id: string; email: string }>>(
          `SELECT "id", "email" FROM "Invitation"
           WHERE "invitedById" = $1
             AND "deviceEmployeeId" = $2
             AND "status" = 'PENDING'
             AND "expiresAt" > NOW()
           LIMIT 1`,
          companyAdminId,
          normalizedDeviceEmployeeId
        );
        if (duplicateInvites.length > 0) {
          res.status(400).json({
            success: false,
            error: {
              message: `Employee ID "${normalizedDeviceEmployeeId}" is already reserved by a pending invitation for ${duplicateInvites[0].email}.`,
            },
          });
          return;
        }
      }

      const updated = await prisma.user.update({
        where: { id },
        data: {
          ...(role && { role: role as Role }),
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

      if (isSupervisor !== undefined) {
        const nextSupervisor = role === Role.ADMIN ? false : Boolean(isSupervisor);
        await setUserSupervisor(id, nextSupervisor);
      }
      invalidateUserAuthCache(id);

      if (basicSalary !== undefined || dailyHours !== undefined) {
        const currentSalRows = await prisma.$queryRawUnsafe<Array<{ basicSalary: number; dailyHours: number }>>(
          `SELECT "basicSalary", "dailyHours" FROM "User" WHERE "id" = $1`,
          id
        );
        const nextBasic =
          basicSalary !== undefined ? Math.max(0, Number(basicSalary) || 0) : Number(currentSalRows[0]?.basicSalary) || 0;
        const nextDaily =
          dailyHours !== undefined ? Math.max(0.5, Number(dailyHours) || 8) : Number(currentSalRows[0]?.dailyHours) || 8;

        await prisma.$executeRawUnsafe(
          `UPDATE "User" SET "basicSalary" = $1, "dailyHours" = $2, "updatedAt" = NOW() WHERE "id" = $3`,
          nextBasic,
          nextDaily,
          id
        );
      }

      if (hasDeviceIdField) {
        await prisma.$executeRawUnsafe(
          `UPDATE "User" SET "deviceEmployeeId" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
          normalizedDeviceEmployeeId ?? null,
          id
        );
      }

      await AuditService.log({
        actorId: adminId,
        action: 'MEMBER_UPDATED_BY_SUB_ADMIN',
        entityType: 'USER',
        entityId: id,
        metadata: {
          role,
          department,
          jobTitle,
          ...(hasDeviceIdField ? { deviceEmployeeId: normalizedDeviceEmployeeId ?? null } : {}),
          targetEmail: targetUser.email,
        },
        req,
      });

      res.json({
        success: true,
        data: {
          user: {
            ...updated,
            ...(hasDeviceIdField ? { deviceEmployeeId: normalizedDeviceEmployeeId ?? null } : {}),
          },
        },
        message: `Member ${updated.fullName} updated successfully.`,
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Permanently delete a team member
  static async deleteMember(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;
      const adminId = operator.userId;

      if (id === adminId) {
        res.status(400).json({
          success: false,
          error: { message: 'You cannot delete your own account.' },
        });
        return;
      }

      const targetUser = await prisma.user.findUnique({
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
      if (targetUser.role === Role.ADMIN) {
        const activeAdminCount = await prisma.user.count({
          where: { role: Role.ADMIN, status: AccountStatus.ACTIVE },
        });
        if (targetUser.status === AccountStatus.ACTIVE && activeAdminCount <= 1) {
          res.status(400).json({
            success: false,
            error: { message: 'Cannot delete the only active workspace Admin.' },
          });
          return;
        }
      }

      await prisma.$transaction(async (tx) => {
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
            conversation: { type: ConversationType.DIRECT },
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
        if ((tx as any).birthdayNotificationLog) {
          await (tx as any).birthdayNotificationLog.deleteMany({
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

      await AuditService.log({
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
    } catch (error) {
      next(error);
    }
  }

  // List all available users for selectors and chat (Company-scoped)
  static async listActiveMembersForSelect(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user;
      const andConditions: any[] = [{ status: { not: AccountStatus.SUSPENDED } }];

      if (user && !user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { adminId: user.userId },
              { id: user.userId },
            ],
          });
        } else {
          // Employee: only teammate employees under the same admin, and their admin
          let adminId = user.adminId;
          if (adminId === undefined) {
            const currentUserRecord = await prisma.user.findUnique({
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
          } else {
            andConditions.push({ id: user.userId });
          }
        }
      }

      const users = await prisma.user.findMany({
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

      const supMap = await getUserSupervisorMap(users.map((u) => u.id));
      const enrichedUsers = users.map((u) => ({
        ...u,
        isSupervisor: supMap.get(u.id) ?? false,
      }));

      res.json({
        success: true,
        data: { users: enrichedUsers },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Export selected team members' edit details to Excel (.xlsx)
  static async exportMembersExcel(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureUserSalaryColumns();
      await ensureAttendanceSchema();
      await ensureTaskBoardSchema();
      const operator = req.user!;
      const userIds: string[] = Array.isArray(req.body?.userIds)
        ? req.body.userIds.map((id: any) => String(id).trim()).filter(Boolean)
        : [];

      if (userIds.length === 0) {
        res.status(400).json({
          success: false,
          error: { message: 'Please select at least one team member to download.' },
        });
        return;
      }

      const whereClause: any = {
        id: { in: userIds },
        isDeleted: false,
        isSuperAdmin: false,
      };
      if (!operator.isSuperAdmin) {
        whereClause.adminId = operator.userId;
      }

      const members = await prisma.user.findMany({
        where: whereClause,
        select: {
          id: true,
          fullName: true,
          email: true,
          userCode: true,
          role: true,
          department: true,
          jobTitle: true,
        },
        orderBy: { userCode: 'asc' },
      });

      if (members.length === 0) {
        res.status(404).json({
          success: false,
          error: { message: 'No eligible team members found for export.' },
        });
        return;
      }

      const memberIds = members.map((m) => m.id);
      const [supMap, extraRows] = await Promise.all([
        getUserSupervisorMap(memberIds),
        prisma.$queryRawUnsafe<
          Array<{ id: string; basicSalary: number; dailyHours: number; deviceEmployeeId: string | null }>
        >(
          `SELECT "id", COALESCE("basicSalary", 0) AS "basicSalary", COALESCE("dailyHours", 8) AS "dailyHours", "deviceEmployeeId"
           FROM "User" WHERE "id" = ANY($1::text[])`,
          memberIds
        ),
      ]);
      const extraMap = new Map(extraRows.map((r) => [r.id, r]));

      const exportRows = members.map((m) => {
        const isSup = supMap.get(m.id) ?? false;
        const extra = extraMap.get(m.id);
        const systemRole = m.role === Role.ADMIN ? 'ADMIN' : isSup ? 'SUPERVISOR' : 'USER';
        return {
          'User Name': m.fullName || '',
          'System Role': systemRole,
          Department: m.department || '',
          'Job Title / Designation': m.jobTitle || '',
          'Employee ID (Punching Machine)': extra?.deviceEmployeeId || '',
          'Basic Salary (Monthly)': Number(extra?.basicSalary ?? 0),
          'Hours / Day': Number(extra?.dailyHours ?? 8),
        };
      });

      const buffer = buildExcelBuffer('Team Members', TEAM_EDIT_EXCEL_HEADERS, exportRows);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', 'attachment; filename="team-members-edit.xlsx"');
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  }

  // Admin: Bulk import & update team members' edit details from Excel (.xls / .xlsx)
  static async importMembersExcel(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureUserSalaryColumns();
      await ensureAttendanceSchema();
      await ensureTaskBoardSchema();
      const operator = req.user!;

      if (!req.file || !req.file.buffer) {
        res.status(400).json({
          success: false,
          error: { message: 'Please select an Excel (.xls or .xlsx) file to upload.' },
        });
        return;
      }

      let parsed;
      try {
        parsed = parseAndValidateExcelSheet(req.file.buffer, TEAM_EDIT_EXCEL_HEADERS);
      } catch (err: any) {
        res.status(400).json({
          success: false,
          error: { message: err.message || 'Invalid Excel sheet format.' },
        });
        return;
      }

      // Load all editable members in this admin's workspace
      const workspaceMembers = await prisma.user.findMany({
        where: {
          isDeleted: false,
          isSuperAdmin: false,
          ...(operator.isSuperAdmin ? {} : { adminId: operator.userId }),
        },
        select: {
          id: true,
          email: true,
          userCode: true,
          fullName: true,
          role: true,
        },
        orderBy: { userCode: 'asc' },
      });

      const deviceIdRows =
        workspaceMembers.length > 0
          ? await prisma.$queryRawUnsafe<Array<{ id: string; deviceEmployeeId: string | null }>>(
              `SELECT "id", "deviceEmployeeId" FROM "User" WHERE "id" = ANY($1::text[])`,
              workspaceMembers.map((m) => m.id)
            )
          : [];
      const memberById = new Map(workspaceMembers.map((m) => [m.id, m]));
      const memberByDeviceId = new Map<string, (typeof workspaceMembers)[0]>();
      for (const r of deviceIdRows) {
        const norm = normalizeDeviceEmployeeId(r.deviceEmployeeId);
        const m = memberById.get(r.id);
        if (norm && m) memberByDeviceId.set(norm, m);
      }

      // Optional selected userIds passed from frontend (in export order) as fallback when Employee ID is blank/changed
      let selectedUserIds: string[] = [];
      if (typeof req.body?.userIds === 'string' && req.body.userIds.trim()) {
        try {
          const parsedIds = JSON.parse(req.body.userIds);
          if (Array.isArray(parsedIds)) {
            selectedUserIds = parsedIds.map((x: any) => String(x).trim()).filter(Boolean);
          }
        } catch {
          // ignore malformed userIds
        }
      }

      const rowErrors: string[] = [];
      const seenUserIds = new Set<string>();
      const seenDeviceIds = new Map<string, number>();
      const updates: Array<{
        userId: string;
        fullName: string;
        role: Role;
        isSupervisor: boolean;
        department: string | null;
        jobTitle: string | null;
        basicSalary: number;
        dailyHours: number;
        deviceEmployeeId: string | null;
      }> = [];

      for (let idx = 0; idx < parsed.rows.length; idx++) {
        const { rowNumber, values } = parsed.rows[idx];
        const normalizedDeviceId = normalizeDeviceEmployeeId(values['Employee ID (Punching Machine)'] || '');
        if (normalizedDeviceId && normalizedDeviceId.length > 50) {
          rowErrors.push(`Row ${rowNumber}: Employee ID (Punching Machine) cannot exceed 50 characters.`);
          continue;
        }
        if (normalizedDeviceId) {
          const prevRow = seenDeviceIds.get(normalizedDeviceId);
          if (prevRow !== undefined) {
            rowErrors.push(
              `Row ${rowNumber}: Duplicate Employee ID (Punching Machine) "${normalizedDeviceId}" (also on Row ${prevRow}).`
            );
            continue;
          }
          seenDeviceIds.set(normalizedDeviceId, rowNumber);
        }

        let targetMember = normalizedDeviceId ? memberByDeviceId.get(normalizedDeviceId) : undefined;
        if (!targetMember && selectedUserIds.length === parsed.rows.length) {
          targetMember = memberById.get(selectedUserIds[idx]);
        }

        if (!targetMember) {
          rowErrors.push(
            `Row ${rowNumber}: Could not match team member. Ensure "Employee ID (Punching Machine)" matches an existing member or select the same rows before uploading.`
          );
          continue;
        }
        if (targetMember.id === operator.userId) {
          rowErrors.push(`Row ${rowNumber}: You cannot bulk-edit your own admin account.`);
          continue;
        }
        if (seenUserIds.has(targetMember.id)) {
          rowErrors.push(`Row ${rowNumber}: Duplicate member "${targetMember.fullName}" in sheet.`);
          continue;
        }
        seenUserIds.add(targetMember.id);

        const rawRole = (values['System Role'] || '').trim().toUpperCase();
        if (!['USER', 'SUPERVISOR', 'ADMIN'].includes(rawRole)) {
          rowErrors.push(
            `Row ${rowNumber}: System Role must be USER, SUPERVISOR, or ADMIN (found "${values['System Role'] || ''}").`
          );
          continue;
        }

        const rawSalary = (values['Basic Salary (Monthly)'] || '').trim();
        const basicSalary = rawSalary === '' ? 0 : Number(rawSalary);
        if (isNaN(basicSalary) || basicSalary < 0) {
          rowErrors.push(`Row ${rowNumber}: Basic Salary (Monthly) must be a non-negative number.`);
          continue;
        }

        const rawHours = (values['Hours / Day'] || '').trim();
        const dailyHours = rawHours === '' ? 8 : Number(rawHours);
        if (isNaN(dailyHours) || dailyHours < 0.5 || dailyHours > 24) {
          rowErrors.push(`Row ${rowNumber}: Hours / Day must be between 0.5 and 24.`);
          continue;
        }

        updates.push({
          userId: targetMember.id,
          fullName: targetMember.fullName,
          role: rawRole === 'ADMIN' ? Role.ADMIN : Role.USER,
          isSupervisor: rawRole === 'SUPERVISOR',
          department: (values['Department'] || '').trim() || null,
          jobTitle: (values['Job Title / Designation'] || '').trim() || null,
          basicSalary,
          dailyHours,
          deviceEmployeeId: normalizedDeviceId || null,
        });
      }

      if (rowErrors.length > 0) {
        res.status(400).json({
          success: false,
          error: { message: rowErrors.slice(0, 5).join(' ') },
        });
        return;
      }

      // Check Device Emp ID conflicts against non-updated users in the same company
      const workspaceAdminId = operator.userId;
      for (const upd of updates) {
        if (upd.deviceEmployeeId) {
          const conflict = await prisma.$queryRawUnsafe<Array<{ id: string; fullName: string }>>(
            `SELECT "id", "fullName" FROM "User"
             WHERE COALESCE("adminId", "id") = $1
               AND "deviceEmployeeId" = $2
               AND "id" != ALL($3::text[])
               AND "isDeleted" = false
             LIMIT 1`,
            workspaceAdminId,
            upd.deviceEmployeeId,
            updates.map((u) => u.userId)
          );
          if (conflict.length > 0) {
            res.status(400).json({
              success: false,
              error: {
                message: `Device Emp ID "${upd.deviceEmployeeId}" is already assigned to ${conflict[0].fullName}.`,
              },
            });
            return;
          }
        }
      }

      for (const upd of updates) {
        await prisma.user.update({
          where: { id: upd.userId },
          data: {
            role: upd.role,
            department: upd.department,
            jobTitle: upd.jobTitle,
          },
        });
        await setUserSupervisor(upd.userId, upd.isSupervisor);
        await prisma.$executeRawUnsafe(
          `UPDATE "User"
           SET "basicSalary" = $1, "dailyHours" = $2, "deviceEmployeeId" = $3, "updatedAt" = NOW()
           WHERE "id" = $4`,
          upd.basicSalary,
          upd.dailyHours,
          upd.deviceEmployeeId,
          upd.userId
        );
        invalidateUserAuthCache(upd.userId);
      }

      await AuditService.log({
        actorId: operator.userId,
        action: 'MEMBERS_BULK_UPDATED',
        entityType: 'USER',
        entityId: operator.userId,
        metadata: { count: updates.length },
        req,
      });

      res.json({
        success: true,
        data: { updatedCount: updates.length },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Get a team member's granted permissions & available permission catalog
  static async getMemberPermissions(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;

      const member = await prisma.user.findUnique({
        where: { id },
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
          adminId: true,
          isSuperAdmin: true,
          isDeleted: true,
        },
      });

      if (!member || member.isDeleted || member.isSuperAdmin) {
        res.status(404).json({
          success: false,
          error: { message: 'Team member not found' },
        });
        return;
      }

      if (!operator.isSuperAdmin && member.adminId !== operator.userId) {
        res.status(403).json({
          success: false,
          error: { message: 'Access denied. This user is not under your administration.' },
        });
        return;
      }

      const [supMap, permMap] = await Promise.all([
        getUserSupervisorMap([member.id]),
        getUserPermissionsMap([member.id]),
      ]);

      res.json({
        success: true,
        data: {
          member: {
            ...member,
            isSupervisor: supMap.get(member.id) ?? false,
            permissions: permMap.get(member.id) ?? [],
          },
          catalog: PERMISSION_CATALOG,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Update a team member's granted permissions and notify them
  static async updateMemberPermissions(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;
      const rawPermissions: unknown = req.body?.permissions;

      if (!Array.isArray(rawPermissions)) {
        res.status(400).json({
          success: false,
          error: { message: 'permissions must be an array of permission keys.' },
        });
        return;
      }

      const member = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          fullName: true,
          email: true,
          userCode: true,
          role: true,
          adminId: true,
          isSuperAdmin: true,
          isDeleted: true,
        },
      });

      if (!member || member.isDeleted || member.isSuperAdmin) {
        res.status(404).json({
          success: false,
          error: { message: 'Team member not found' },
        });
        return;
      }

      if (!operator.isSuperAdmin && member.adminId !== operator.userId) {
        res.status(403).json({
          success: false,
          error: { message: 'Access denied. This user is not under your administration.' },
        });
        return;
      }

      const prevMap = await getUserPermissionsMap([member.id]);
      const prevPerms = new Set(prevMap.get(member.id) ?? []);
      const cleanPerms = Array.from(
        new Set(
          rawPermissions
            .map((p) => String(p).trim())
            .filter((p) => VALID_PERMISSION_KEYS.has(p))
        )
      );

      const savedPerms = await setUserPermissions(member.id, cleanPerms);
      invalidateUserAuthCache(member.id);

      const newlyGranted = savedPerms.filter((p) => !prevPerms.has(p));
      const revoked = Array.from(prevPerms).filter((p) => !savedPerms.includes(p));

      const labelMap = new Map(PERMISSION_CATALOG.map((c) => [c.key, c.label]));
      const grantedLabels = newlyGranted.map((k) => labelMap.get(k) || k);
      const revokedLabels = revoked.map((k) => labelMap.get(k) || k);

      if (newlyGranted.length > 0 || revoked.length > 0) {
        const parts: string[] = [];
        if (grantedLabels.length > 0) {
          parts.push(`Granted access: ${grantedLabels.join(', ')}`);
        }
        if (revokedLabels.length > 0) {
          parts.push(`Removed access: ${revokedLabels.join(', ')}`);
        }
        const message = `${operator.fullName} updated your workspace access. ${parts.join('. ')}.`;

        NotificationService.create({
          userId: member.id,
          actorId: operator.userId,
          title: 'Workspace Access Updated',
          message,
          type: NotificationType.SYSTEM_ALERT,
          link: '/dashboard',
        }).catch(() => {});

        SocketService.notifyUser(member.id, 'permissions_updated', {
          permissions: savedPerms,
          granted: grantedLabels,
          revoked: revokedLabels,
        });
      }

      await AuditService.log({
        actorId: operator.userId,
        action: 'USER_PERMISSIONS_UPDATED',
        entityType: 'USER',
        entityId: member.id,
        metadata: {
          permissions: savedPerms,
          newlyGranted,
          revoked,
        },
        req,
      });

      res.json({
        success: true,
        data: {
          permissions: savedPerms,
          newlyGranted: grantedLabels,
          revoked: revokedLabels,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
