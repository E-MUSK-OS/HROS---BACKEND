import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { AuthService } from '../services/auth.service';
import { EmailService } from '../services/email.service';
import { AuditService } from '../services/audit.service';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { config, getAuthCookieOptions } from '../config';
import { UserCodeService } from '../services/userCode.service';
import { ensureAttendanceSchema, normalizeDeviceEmployeeId } from '../database/ensureAttendanceSchema';
import { getInvitationSupervisorMap, setInvitationSupervisor, setUserSupervisor } from '../database/ensureSupervisorSchema';
import { InvitationStatus, Role, AccountStatus, NotificationType } from '@prisma/client';
import { parseAndValidateExcelSheet, buildExcelBuffer } from '../utils/excel';

const INVITATION_EXCEL_HEADERS = [
  'User Code',
  'Employee Work Email',
  'Department',
  'Account Role',
  'Job Title',
  'Employee ID',
] as const;

export class InvitationController {
  // Helper: resolve the Company Admin ID for either an Admin or a Department Supervisor
  private static resolveWorkspaceAdminId(user?: { userId: string; role: Role; adminId?: string | null }): string {
    if (!user) return '';
    return user.role === Role.ADMIN ? user.userId : (user.adminId || user.userId);
  }

  // Admin / Supervisor: Get next sequential User Code preview (e.g. KAPIL-02)
  static async getNextCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const adminId = InvitationController.resolveWorkspaceAdminId(req.user);
      const prefix = await UserCodeService.resolveAdminPrefix(adminId);
      const userCode = await UserCodeService.getNextUserCodeForAdmin(adminId);
      res.json({
        success: true,
        data: { userCode, prefix },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin / Supervisor: Send employee invitation
  static async createInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureAttendanceSchema();
      const operator = req.user!;
      const isCallerSupervisor = operator.role !== Role.ADMIN && Boolean(operator.isSupervisor);
      const workspaceAdminId = InvitationController.resolveWorkspaceAdminId(operator);
      const { email, department, jobTitle, userCode: customUserCode, deviceEmployeeId: rawDeviceEmployeeId, isSupervisor: reqIsSupervisor } = req.body;
      const effectiveDepartment = isCallerSupervisor ? (operator.department?.trim() || '') : (department?.trim() || '');
      const effectiveIsSupervisor = isCallerSupervisor ? false : Boolean(reqIsSupervisor);
      const normalizedEmail = email.toLowerCase().trim();
      const normalizedDeviceEmployeeId = normalizeDeviceEmployeeId(rawDeviceEmployeeId);
      if (normalizedDeviceEmployeeId && normalizedDeviceEmployeeId.length > 50) {
        res.status(400).json({
          success: false,
          error: { message: 'Employee ID cannot exceed 50 characters.' },
        });
        return;
      }

      // Validate required fields
      if (!effectiveDepartment) {
        res.status(400).json({
          success: false,
          error: { message: isCallerSupervisor ? 'Your account is not assigned to a department.' : 'Department is required when sending an invitation.' },
        });
        return;
      }
      if (!jobTitle || !jobTitle.trim()) {
        res.status(400).json({
          success: false,
          error: { message: 'Job Title is required when sending an invitation.' },
        });
        return;
      }

      // Check if user already exists with this email (case-insensitive)
      const existingUser = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      });

      if (existingUser) {
        res.status(400).json({
          success: false,
          error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
        });
        return;
      }

      // Check if there is an active pending invitation
      const existingPending = await prisma.invitation.findFirst({
        where: {
          email: { equals: normalizedEmail, mode: 'insensitive' },
          status: InvitationStatus.PENDING,
          expiresAt: { gt: new Date() },
        },
      });

      if (existingPending) {
        res.status(400).json({
          success: false,
          error: { message: 'An active invitation is already pending for this email. You can choose to resend it.' },
        });
        return;
      }

      // Ensure company admin has configured their permanent Team User Code before inviting first member
      const adminId = req.user?.userId || '';
      const adminUser = await prisma.user.findUnique({
        where: { id: adminId },
        select: { userCodePrefix: true, userCode: true, role: true, isSuperAdmin: true },
      });

      if (adminUser?.role === Role.ADMIN && !adminUser.isSuperAdmin && (!adminUser.userCode || !adminUser.userCodePrefix)) {
        res.status(400).json({
          success: false,
          error: {
            message: 'Please configure your permanent Team User Code prefix before inviting your first team member.',
          },
        });
        return;
      }

      // Generate cryptographically secure token & hash
      const rawToken = AuthService.generateSecureRandomToken();
      const tokenHash = AuthService.hashToken(rawToken);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

      // Determine and validate unique User Code (e.g. KAPIL-01, KAPIL-02, ...)
      let finalUserCode = customUserCode?.trim()?.toUpperCase();
      if (finalUserCode) {
        const isAvailable = await UserCodeService.isCodeAvailable(finalUserCode);
        if (!isAvailable) {
          res.status(400).json({
            success: false,
            error: { message: `User Code "${finalUserCode}" is already in use. Please enter a unique code or leave blank to auto-generate.` },
          });
          return;
        }
      } else {
        finalUserCode = await UserCodeService.getNextUserCodeForAdmin(workspaceAdminId);
      }

      // Validate company-scoped uniqueness of punching machine Employee ID
      if (normalizedDeviceEmployeeId) {
        const existingUserWithDeviceId = await prisma.$queryRawUnsafe<Array<{ id: string; fullName: string }>>(
          `SELECT "id", "fullName" FROM "User"
           WHERE COALESCE("adminId", "id") = $1
             AND "deviceEmployeeId" = $2
             AND "isDeleted" = false
           LIMIT 1`,
          workspaceAdminId,
          normalizedDeviceEmployeeId
        );
        if (existingUserWithDeviceId.length > 0) {
          res.status(400).json({
            success: false,
            error: {
              message: `Employee ID "${normalizedDeviceEmployeeId}" is already assigned to ${existingUserWithDeviceId[0].fullName} in your company.`,
            },
          });
          return;
        }

        const existingInviteWithDeviceId = await prisma.$queryRawUnsafe<Array<{ id: string; email: string }>>(
          `SELECT "id", "email" FROM "Invitation"
           WHERE "invitedById" = $1
             AND "deviceEmployeeId" = $2
             AND "status" = 'PENDING'
             AND "expiresAt" > NOW()
           LIMIT 1`,
          workspaceAdminId,
          normalizedDeviceEmployeeId
        );
        if (existingInviteWithDeviceId.length > 0) {
          res.status(400).json({
            success: false,
            error: {
              message: `Employee ID "${normalizedDeviceEmployeeId}" is already reserved by a pending invitation for ${existingInviteWithDeviceId[0].email}.`,
            },
          });
          return;
        }
      }

      const invitation = await prisma.invitation.create({
        data: {
          email: normalizedEmail,
          tokenHash,
          role: Role.USER, // Mandatory: invitations always create USER accounts
          department: effectiveDepartment || null,
          jobTitle: jobTitle?.trim() || null,
          userCode: finalUserCode,
          status: InvitationStatus.PENDING,
          expiresAt,
          invitedById: req.user!.userId,
        },
      });

      await setInvitationSupervisor(invitation.id, effectiveIsSupervisor);

      if (normalizedDeviceEmployeeId) {
        await prisma.$executeRawUnsafe(
          `UPDATE "Invitation" SET "deviceEmployeeId" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
          normalizedDeviceEmployeeId,
          invitation.id
        );
      }

      // Send email
      const emailResult = await EmailService.sendWorkspaceInvitation({
        to: normalizedEmail,
        inviterName: req.user!.fullName,
        token: rawToken,
        department: invitation.department,
        jobTitle: invitation.jobTitle,
        userCode: invitation.userCode,
        expiresAt,
      });

      await AuditService.log({
        actorId: req.user!.userId,
        action: 'INVITATION_SENT',
        entityType: 'INVITATION',
        entityId: invitation.id,
        metadata: {
          recipientEmail: normalizedEmail,
          userCode: invitation.userCode,
          department: invitation.department,
          emailDeliveryStatus: emailResult.accepted ? 'ACCEPTED' : 'FAILED',
        },
        req,
      });

      res.status(201).json({
        success: true,
        data: {
          invitation: {
            id: invitation.id,
            email: invitation.email,
            userCode: invitation.userCode,
            deviceEmployeeId: normalizedDeviceEmployeeId,
            department: invitation.department,
            jobTitle: invitation.jobTitle,
            isSupervisor: effectiveIsSupervisor,
            status: invitation.status,
            expiresAt: invitation.expiresAt,
            createdAt: invitation.createdAt,
            inviteUrl: `${config.frontendUrl}/join-workspace?token=${rawToken}`,
          },
          emailDelivery: {
            accepted: emailResult.accepted,
            messageId: emailResult.messageId,
            error: emailResult.error,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: List all invitations with search, status filter, and pagination
  static async listInvitations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureAttendanceSchema();
      const user = req.user!;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 20;
      const status = req.query.status as string | undefined;
      const rawSearch = req.query.search as string | undefined;
      const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';

      const andConditions: any[] = [];

      // Multi-tenant Company Isolation
      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { invitedById: user.userId },
              { invitedBy: { adminId: user.userId } },
            ],
          });
        } else {
          andConditions.push({ invitedById: user.userId });
        }
      }

      if (status && status !== 'undefined' && Object.values(InvitationStatus).includes(status as InvitationStatus)) {
        andConditions.push({ status: status as InvitationStatus });
      }
      if (search) {
        andConditions.push({
          OR: [
            { email: { contains: search, mode: 'insensitive' } },
            { userCode: { contains: search, mode: 'insensitive' } },
            { department: { contains: search, mode: 'insensitive' } },
            { jobTitle: { contains: search, mode: 'insensitive' } },
          ],
        });
      }

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const [total, invitations] = await Promise.all([
        prisma.invitation.count({ where }),
        prisma.invitation.findMany({
          where,
          select: {
            id: true,
            email: true,
            userCode: true,
            department: true,
            jobTitle: true,
            status: true,
            expiresAt: true,
            acceptedAt: true,
            createdAt: true,
            invitedBy: {
              select: { id: true, fullName: true, email: true },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);

      const invIds = invitations.map((i) => i.id);
      const deviceRows =
        invIds.length > 0
          ? await prisma.$queryRawUnsafe<Array<{ id: string; deviceEmployeeId: string | null }>>(
              `SELECT "id", "deviceEmployeeId" FROM "Invitation" WHERE "id" = ANY($1::text[])`,
              invIds
            )
          : [];
      const deviceMap = new Map(deviceRows.map((r) => [r.id, r.deviceEmployeeId]));
      const invSupMap = await getInvitationSupervisorMap(invIds);
      const enrichedInvitations = invitations.map((inv) => ({
        ...inv,
        deviceEmployeeId: deviceMap.get(inv.id) ?? null,
        isSupervisor: invSupMap.get(inv.id) ?? false,
      }));

      res.json({
        success: true,
        data: {
          invitations: enrichedInvitations,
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

  // Admin: Resend invitation (generates new token & invalidates prior one)
  static async resendInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;

      const invitation = await prisma.invitation.findUnique({
        where: { id },
        include: { invitedBy: { select: { adminId: true } } },
      });

      if (!invitation) {
        res.status(404).json({
          success: false,
          error: { message: 'Invitation not found' },
        });
        return;
      }

      // Multi-tenant verification
      const isCompanyAdminOfInviter = operator.role === Role.ADMIN && invitation.invitedBy?.adminId === operator.userId;
      if (!operator.isSuperAdmin && invitation.invitedById !== operator.userId && !isCompanyAdminOfInviter) {
        res.status(403).json({
          success: false,
          error: { message: 'Access denied. You can only resend invitations sent by your company.' },
        });
        return;
      }

      if (invitation.status === InvitationStatus.ACCEPTED) {
        res.status(400).json({
          success: false,
          error: { message: 'Cannot resend an invitation that has already been accepted.' },
        });
        return;
      }

      // Generate fresh token
      const rawToken = AuthService.generateSecureRandomToken();
      const tokenHash = AuthService.hashToken(rawToken);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      const updated = await prisma.invitation.update({
        where: { id },
        data: {
          tokenHash,
          status: InvitationStatus.PENDING,
          expiresAt,
        },
      });

      const emailResult = await EmailService.sendWorkspaceInvitation({
        to: updated.email,
        inviterName: req.user!.fullName,
        token: rawToken,
        department: updated.department,
        jobTitle: updated.jobTitle,
        userCode: updated.userCode,
        expiresAt,
      });

      await AuditService.log({
        actorId: req.user!.userId,
        action: 'INVITATION_RESENT',
        entityType: 'INVITATION',
        entityId: updated.id,
        metadata: { email: updated.email },
        req,
      });

      res.json({
        success: true,
        data: {
          message: 'Invitation resent successfully.',
          invitation: {
            id: updated.id,
            email: updated.email,
            status: updated.status,
            expiresAt: updated.expiresAt,
            inviteUrl: `${config.frontendUrl}/join-workspace?token=${rawToken}`,
          },
          emailDelivery: {
            accepted: emailResult.accepted,
            messageId: emailResult.messageId,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Cancel invitation
  static async cancelInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;

      const invitation = await prisma.invitation.findUnique({
        where: { id },
        include: { invitedBy: { select: { adminId: true } } },
      });

      if (!invitation) {
        res.status(404).json({
          success: false,
          error: { message: 'Invitation not found' },
        });
        return;
      }

      // Multi-tenant verification
      const isCompanyAdminOfInviter = operator.role === Role.ADMIN && invitation.invitedBy?.adminId === operator.userId;
      if (!operator.isSuperAdmin && invitation.invitedById !== operator.userId && !isCompanyAdminOfInviter) {
        res.status(403).json({
          success: false,
          error: { message: 'Access denied. You can only cancel invitations sent by your company.' },
        });
        return;
      }

      if (invitation.status === InvitationStatus.ACCEPTED) {
        res.status(400).json({
          success: false,
          error: { message: 'Cannot cancel an accepted invitation.' },
        });
        return;
      }

      const cancelled = await prisma.invitation.update({
        where: { id },
        data: { status: InvitationStatus.CANCELLED },
      });

      await AuditService.log({
        actorId: req.user!.userId,
        action: 'INVITATION_CANCELLED',
        entityType: 'INVITATION',
        entityId: id,
        metadata: { email: invitation.email },
        req,
      });

      res.json({
        success: true,
        data: { message: 'Invitation has been cancelled.', invitation: cancelled },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin: Delete invitation permanently
  static async deleteInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const operator = req.user!;

      const invitation = await prisma.invitation.findUnique({
        where: { id },
        include: { invitedBy: { select: { adminId: true } } },
      });

      if (!invitation) {
        res.status(404).json({
          success: false,
          error: { message: 'Invitation not found' },
        });
        return;
      }

      // Multi-tenant verification
      const isCompanyAdminOfInviter = operator.role === Role.ADMIN && invitation.invitedBy?.adminId === operator.userId;
      if (!operator.isSuperAdmin && invitation.invitedById !== operator.userId && !isCompanyAdminOfInviter) {
        res.status(403).json({
          success: false,
          error: { message: 'Access denied. You can only delete invitations sent by your company.' },
        });
        return;
      }

      await prisma.invitation.delete({
        where: { id },
      });

      await AuditService.log({
        actorId: req.user!.userId,
        action: 'INVITATION_DELETED',
        entityType: 'INVITATION',
        entityId: id,
        metadata: { email: invitation.email, userCode: invitation.userCode },
        req,
      });

      res.json({
        success: true,
        data: { message: 'Invitation deleted successfully.' },
      });
    } catch (error) {
      next(error);
    }
  }

  // Public: Validate invitation token when user clicks link
  static async validateInvitationToken(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { token } = req.body;
      if (!token) {
        res.status(400).json({
          success: false,
          error: { message: 'Token is required' },
        });
        return;
      }

      const tokenHash = AuthService.hashToken(token);

      const invitation = await prisma.invitation.findUnique({
        where: { tokenHash },
        include: {
          invitedBy: {
            select: { fullName: true },
          },
        },
      });

      if (!invitation) {
        res.status(404).json({
          success: false,
          error: { message: 'Invalid invitation link.' },
        });
        return;
      }

      if (invitation.status === InvitationStatus.ACCEPTED) {
        res.status(400).json({
          success: false,
          error: { message: 'This invitation has already been used and accepted.' },
        });
        return;
      }

      if (invitation.status === InvitationStatus.CANCELLED) {
        res.status(400).json({
          success: false,
          error: { message: 'This invitation has been cancelled by the workspace administrator.' },
        });
        return;
      }

      if (invitation.expiresAt < new Date()) {
        res.status(400).json({
          success: false,
          error: { message: 'This invitation link has expired. Please ask your administrator to resend it.' },
        });
        return;
      }

      const existingUserWithEmail = await prisma.user.findFirst({
        where: { email: { equals: invitation.email.toLowerCase().trim(), mode: 'insensitive' } },
        select: { dateOfBirth: true },
      });

      // Safe return - does not expose token hashes
      res.json({
        success: true,
        data: {
          email: invitation.email,
          userCode: invitation.userCode,
          department: invitation.department,
          jobTitle: invitation.jobTitle,
          inviterName: invitation.invitedBy?.fullName || 'Workspace Admin',
          workspaceName: 'HROS',
          existingDateOfBirth: existingUserWithEmail?.dateOfBirth
            ? existingUserWithEmail.dateOfBirth.toISOString().split('T')[0]
            : null,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Public: Complete registration and accept invitation
  static async acceptInvitation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureAttendanceSchema();
      const { token, fullName, password, phone, department, jobTitle, timezone, dateOfBirth } = req.body;

      if (!token || !fullName || !password) {
        res.status(400).json({
          success: false,
          error: { message: 'Full name, password, and invitation token are required.' },
        });
        return;
      }

      const tokenHash = AuthService.hashToken(token);

      const invitation = await prisma.invitation.findUnique({
        where: { tokenHash },
      });

      if (!invitation || invitation.status !== InvitationStatus.PENDING) {
        res.status(400).json({
          success: false,
          error: { message: 'Invitation is invalid, cancelled, or already accepted.' },
        });
        return;
      }

      if (invitation.expiresAt < new Date()) {
        res.status(400).json({
          success: false,
          error: { message: 'Invitation has expired.' },
        });
        return;
      }

      let effectiveDob = dateOfBirth;
      if (!effectiveDob) {
        const existingUserWithEmail = await prisma.user.findFirst({
          where: { email: { equals: invitation.email.toLowerCase().trim(), mode: 'insensitive' } },
          select: { dateOfBirth: true },
        });
        if (existingUserWithEmail?.dateOfBirth) {
          effectiveDob = existingUserWithEmail.dateOfBirth.toISOString().split('T')[0];
        }
      }

      if (!effectiveDob) {
        res.status(400).json({
          success: false,
          error: { message: 'Date of Birth is required before completing onboarding.' },
        });
        return;
      }

      const parsedDob = new Date(effectiveDob);
      if (isNaN(parsedDob.getTime())) {
        res.status(400).json({
          success: false,
          error: { message: 'Date of Birth must be a valid date.' },
        });
        return;
      }

      if (parsedDob > new Date()) {
        res.status(400).json({
          success: false,
          error: { message: 'Date of Birth cannot be in the future.' },
        });
        return;
      }

      // Prevent duplicate account (strictly one account per email)
      const normalizedEmail = invitation.email.toLowerCase().trim();
      const existingUser = await prisma.user.findFirst({
        where: { email: { equals: normalizedEmail, mode: 'insensitive' } },
      });

      if (existingUser) {
        res.status(400).json({
          success: false,
          error: { message: 'An account with this email address already exists. Only one account can be created per email address.' },
        });
        return;
      }

      const passwordHash = await AuthService.hashPassword(password);

      if (!phone || !phone.toString().trim()) {
        res.status(400).json({
          success: false,
          error: { message: 'Phone number is required.' },
        });
        return;
      }

      const digits = phone.toString().trim().replace(/\D/g, '');
      if (digits.length !== 10) {
        res.status(400).json({
          success: false,
          error: { message: 'Phone number must be exactly 10 digits.' },
        });
        return;
      }
      const cleanPhone = digits;

      // Determine userCode: prefer invitation.userCode, or generate next sequential code
      const userCodeToAssign = invitation.userCode || (await UserCodeService.getNextUserCode());

      const invDeviceRows = await prisma.$queryRawUnsafe<Array<{ deviceEmployeeId: string | null }>>(
        `SELECT "deviceEmployeeId" FROM "Invitation" WHERE "id" = $1 LIMIT 1`,
        invitation.id
      );
      const deviceEmployeeIdToAssign = normalizeDeviceEmployeeId(invDeviceRows[0]?.deviceEmployeeId);

      const inviter = await prisma.user.findUnique({
        where: { id: invitation.invitedById },
        select: { id: true, role: true, adminId: true },
      });
      const workspaceAdminId = inviter?.role === Role.ADMIN ? inviter.id : (inviter?.adminId || invitation.invitedById);

      // Transactional: Create User with USER role, mark invitation ACCEPTED
      const invSupervisorMap = await getInvitationSupervisorMap([invitation.id]);
      const invitedAsSupervisor = invSupervisorMap.get(invitation.id) ?? false;

      const [newUser] = await prisma.$transaction([
        prisma.user.create({
          data: {
            email: invitation.email, // Bound strictly to invitation email
            fullName: fullName.trim(),
            passwordHash,
            role: Role.USER, // Mandatory USER role
            status: AccountStatus.ACTIVE,
            userCode: userCodeToAssign,
            phone: cleanPhone,
            department: department || invitation.department || null,
            jobTitle: jobTitle || invitation.jobTitle || null,
            timezone: timezone || 'UTC',
            dateOfBirth: parsedDob,
            showBirthdayToTeam: true,
            adminId: workspaceAdminId,
          },
        }),
        prisma.invitation.update({
          where: { id: invitation.id },
          data: {
            status: InvitationStatus.ACCEPTED,
            acceptedAt: new Date(),
            userCode: userCodeToAssign,
          },
        }),
      ]);

      if (deviceEmployeeIdToAssign) {
        await prisma.$executeRawUnsafe(
          `UPDATE "User" SET "deviceEmployeeId" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
          deviceEmployeeIdToAssign,
          newUser.id
        );
      }

      if (invitedAsSupervisor) {
        await setUserSupervisor(newUser.id, true);
      }

      const authToken = AuthService.generateToken({
        userId: newUser.id,
        email: newUser.email,
        role: newUser.role,
        fullName: newUser.fullName,
        isSupervisor: invitedAsSupervisor,
        department: newUser.department,
        adminId: newUser.adminId,
      });

      res.cookie('token', authToken, getAuthCookieOptions());

      await AuditService.log({
        actorId: newUser.id,
        action: 'INVITATION_ACCEPTED',
        entityType: 'USER',
        entityId: newUser.id,
        metadata: { email: newUser.email },
        req,
      });

      // Real-time WebSocket emission to company workspace & Master Admin
      SocketService.notifyCompany(workspaceAdminId, 'team:member_joined', newUser);

      // In-App Notification and Web Push to inviting user (and company admin if invited by supervisor)
      NotificationService.create({
        userId: invitation.invitedById,
        actorId: newUser.id,
        title: 'Team Member Joined',
        message: `${newUser.fullName} accepted their invitation and joined your workspace (${newUser.userCode}).`,
        type: NotificationType.USER_REGISTRATION,
        link: '/team',
      }).catch((notifErr) => {
        console.warn('[Invitation] Failed to dispatch admin notification:', notifErr);
      });

      res.status(201).json({
        success: true,
        data: {
          user: {
            id: newUser.id,
            email: newUser.email,
            fullName: newUser.fullName,
            userCode: newUser.userCode,
            role: newUser.role,
            isSupervisor: invitedAsSupervisor,
            department: newUser.department,
            jobTitle: newUser.jobTitle,
          },
          token: authToken,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // Admin / Supervisor: Download sample Excel for bulk invitations
  static async downloadSampleExcel(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const workspaceAdminId = InvitationController.resolveWorkspaceAdminId(req.user);
      let sampleUserCode = 'EMP-002';
      try {
        if (workspaceAdminId) {
          sampleUserCode = await UserCodeService.getNextUserCodeForAdmin(workspaceAdminId);
        }
      } catch {
        // Fallback if prefix not set yet
      }

      const sampleRows = [
        {
          'User Code': sampleUserCode,
          'Employee Work Email': 'member1@company.com',
          Department: 'Software Developer',
          'Account Role': 'USER',
          'Job Title': 'Backend Developer',
          'Employee ID': '101',
        },
      ];
      const buffer = buildExcelBuffer('Invitations', INVITATION_EXCEL_HEADERS, sampleRows);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', 'attachment; filename="invitation-sample.xlsx"');
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  }

  // Admin / Supervisor: Bulk upload invitations from Excel (.xls / .xlsx)
  static async bulkUploadInvitations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureAttendanceSchema();
      if (!req.file || !req.file.buffer) {
        res.status(400).json({
          success: false,
          error: { message: 'Please select an Excel (.xls or .xlsx) file to upload.' },
        });
        return;
      }

      const operator = req.user!;
      const isCallerSupervisor = operator.role !== Role.ADMIN && Boolean(operator.isSupervisor);
      const workspaceAdminId = InvitationController.resolveWorkspaceAdminId(operator);

      // Ensure company admin has configured their permanent Team User Code before inviting
      const adminUser = await prisma.user.findUnique({
        where: { id: operator.userId },
        select: { userCodePrefix: true, userCode: true, role: true, isSuperAdmin: true, fullName: true },
      });

      if (adminUser?.role === Role.ADMIN && !adminUser.isSuperAdmin && (!adminUser.userCode || !adminUser.userCodePrefix)) {
        res.status(400).json({
          success: false,
          error: {
            message: 'Please configure your permanent Team User Code prefix before uploading invitations.',
          },
        });
        return;
      }

      let parsed;
      try {
        parsed = parseAndValidateExcelSheet(req.file.buffer, INVITATION_EXCEL_HEADERS);
      } catch (err: any) {
        res.status(400).json({
          success: false,
          error: { message: err.message || 'Invalid Excel sheet format.' },
        });
        return;
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      const seenEmails = new Set<string>();
      const seenUserCodes = new Set<string>();
      const seenDeviceIds = new Set<string>();
      const rowErrors: string[] = [];
      const validatedRows: Array<{
        userCode: string | null;
        email: string;
        department: string;
        isSupervisor: boolean;
        jobTitle: string;
        deviceEmployeeId: string | null;
      }> = [];

      for (const { rowNumber, values } of parsed.rows) {
        const rawUserCode = (values['User Code'] || '').trim().toUpperCase();
        const email = (values['Employee Work Email'] || '').toLowerCase().trim();
        const department = isCallerSupervisor
          ? (operator.department?.trim() || '')
          : (values['Department'] || '').trim();
        const rawRole = (values['Account Role'] || '').trim().toUpperCase();
        const jobTitle = (values['Job Title'] || '').trim();
        const normalizedDeviceId = normalizeDeviceEmployeeId(values['Employee ID'] || '') || null;

        if (rawUserCode) {
          if (seenUserCodes.has(rawUserCode)) {
            rowErrors.push(`Row ${rowNumber}: Duplicate User Code "${rawUserCode}" in sheet.`);
            continue;
          }
          seenUserCodes.add(rawUserCode);
        }

        if (!email || !emailRegex.test(email)) {
          rowErrors.push(`Row ${rowNumber}: Invalid or missing Employee Work Email "${values['Employee Work Email'] || ''}".`);
          continue;
        }
        if (seenEmails.has(email)) {
          rowErrors.push(`Row ${rowNumber}: Duplicate Employee Work Email "${email}" in sheet.`);
          continue;
        }
        seenEmails.add(email);

        if (!department) {
          rowErrors.push(`Row ${rowNumber}: Department is required.`);
          continue;
        }
        if (!jobTitle) {
          rowErrors.push(`Row ${rowNumber}: Job Title is required.`);
          continue;
        }

        let isSupervisor = false;
        if (rawRole !== '') {
          if (rawRole === 'SUPERVISOR') {
            isSupervisor = !isCallerSupervisor;
          } else if (rawRole === 'USER') {
            isSupervisor = false;
          } else {
            rowErrors.push(`Row ${rowNumber}: "Account Role" must be USER or SUPERVISOR (found "${values['Account Role']}").`);
            continue;
          }
        }

        if (normalizedDeviceId) {
          if (normalizedDeviceId.length > 50) {
            rowErrors.push(`Row ${rowNumber}: Employee ID cannot exceed 50 characters.`);
            continue;
          }
          if (seenDeviceIds.has(normalizedDeviceId)) {
            rowErrors.push(`Row ${rowNumber}: Duplicate Employee ID "${normalizedDeviceId}" in sheet.`);
            continue;
          }
          seenDeviceIds.add(normalizedDeviceId);
        }

        validatedRows.push({
          userCode: rawUserCode || null,
          email,
          department,
          isSupervisor,
          jobTitle,
          deviceEmployeeId: normalizedDeviceId,
        });
      }

      if (rowErrors.length > 0) {
        res.status(400).json({
          success: false,
          error: { message: rowErrors.slice(0, 5).join(' ') },
        });
        return;
      }

      // Check database conflicts before creating any invitation
      const allEmails = validatedRows.map((r) => r.email);
      const [existingUsers, existingPendingInvites] = await Promise.all([
        prisma.user.findMany({
          where: { email: { in: allEmails, mode: 'insensitive' } },
          select: { email: true },
        }),
        prisma.invitation.findMany({
          where: {
            email: { in: allEmails, mode: 'insensitive' },
            status: InvitationStatus.PENDING,
            expiresAt: { gt: new Date() },
          },
          select: { email: true },
        }),
      ]);

      if (existingUsers.length > 0) {
        res.status(400).json({
          success: false,
          error: {
            message: `Account(s) already exist for: ${existingUsers.map((u) => u.email).join(', ')}.`,
          },
        });
        return;
      }

      if (existingPendingInvites.length > 0) {
        res.status(400).json({
          success: false,
          error: {
            message: `Active pending invitation(s) already exist for: ${existingPendingInvites.map((i) => i.email).join(', ')}.`,
          },
        });
        return;
      }

      // Check custom User Code availability
      for (const row of validatedRows) {
        if (row.userCode) {
          const isAvailable = await UserCodeService.isCodeAvailable(row.userCode);
          if (!isAvailable) {
            res.status(400).json({
              success: false,
              error: {
                message: `User Code "${row.userCode}" is already in use. Leave User Code blank to auto-assign or use a unique code.`,
              },
            });
            return;
          }
        }
        if (row.deviceEmployeeId) {
          const existingUserWithDeviceId = await prisma.$queryRawUnsafe<Array<{ id: string; fullName: string }>>(
            `SELECT "id", "fullName" FROM "User"
             WHERE COALESCE("adminId", "id") = $1
               AND "deviceEmployeeId" = $2
               AND "isDeleted" = false
             LIMIT 1`,
            workspaceAdminId,
            row.deviceEmployeeId
          );
          if (existingUserWithDeviceId.length > 0) {
            res.status(400).json({
              success: false,
              error: {
                message: `Employee ID "${row.deviceEmployeeId}" is already assigned to ${existingUserWithDeviceId[0].fullName} in your company.`,
              },
            });
            return;
          }

          const existingInviteWithDeviceId = await prisma.$queryRawUnsafe<Array<{ id: string; email: string }>>(
            `SELECT "id", "email" FROM "Invitation"
             WHERE "invitedById" = $1
               AND "deviceEmployeeId" = $2
               AND "status" = 'PENDING'
               AND "expiresAt" > NOW()
             LIMIT 1`,
            workspaceAdminId,
            row.deviceEmployeeId
          );
          if (existingInviteWithDeviceId.length > 0) {
            res.status(400).json({
              success: false,
              error: {
                message: `Employee ID "${row.deviceEmployeeId}" is already reserved by a pending invitation for ${existingInviteWithDeviceId[0].email}.`,
              },
            });
            return;
          }
        }
      }

      const createdInvitations: any[] = [];
      for (const row of validatedRows) {
        const rawToken = AuthService.generateSecureRandomToken();
        const tokenHash = AuthService.hashToken(rawToken);
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        const finalUserCode = row.userCode || (await UserCodeService.getNextUserCodeForAdmin(workspaceAdminId));

        const invitation = await prisma.invitation.create({
          data: {
            email: row.email,
            tokenHash,
            role: Role.USER,
            department: row.department,
            jobTitle: row.jobTitle,
            userCode: finalUserCode,
            status: InvitationStatus.PENDING,
            expiresAt,
            invitedById: operator.userId,
          },
        });

        await setInvitationSupervisor(invitation.id, row.isSupervisor);

        if (row.deviceEmployeeId) {
          await prisma.$executeRawUnsafe(
            `UPDATE "Invitation" SET "deviceEmployeeId" = $1, "updatedAt" = NOW() WHERE "id" = $2`,
            row.deviceEmployeeId,
            invitation.id
          );
        }

        EmailService.sendWorkspaceInvitation({
          to: row.email,
          inviterName: operator.fullName || adminUser?.fullName || 'Admin',
          token: rawToken,
          department: row.department,
          jobTitle: row.jobTitle,
          userCode: finalUserCode,
          expiresAt,
        }).catch(() => {});

        createdInvitations.push(invitation);
      }

      await AuditService.log({
        actorId: operator.userId,
        action: 'INVITATIONS_BULK_UPLOADED',
        entityType: 'INVITATION',
        entityId: operator.userId,
        metadata: { count: createdInvitations.length },
        req,
      });

      res.status(201).json({
        success: true,
        data: {
          createdCount: createdInvitations.length,
          invitations: createdInvitations,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
