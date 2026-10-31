import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { AuditService } from '../services/audit.service';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { LeaveStatus, Role, NotificationType } from '@prisma/client';

export class LeaveController {
  // Create / Apply for leave
  static async createLeave(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const { applicantName, leaveType, startDate, endDate, reason } = req.body;

      if (!startDate) {
        res.status(400).json({ success: false, error: { message: 'Start date is required' } });
        return;
      }
      if (!reason || !reason.trim()) {
        res.status(400).json({ success: false, error: { message: 'Reason for leave is required' } });
        return;
      }

      const cleanedLeaveType = (leaveType && typeof leaveType === 'string' && leaveType.trim())
        ? leaveType.trim()
        : 'Holiday';

      const parsedStart = new Date(startDate);
      const parsedEnd = endDate ? new Date(endDate) : new Date(startDate);

      const leave = await prisma.leaveRequest.create({
        data: {
          userId: user.userId,
          applicantName: (applicantName && applicantName.trim()) || user.fullName,
          leaveType: cleanedLeaveType,
          startDate: parsedStart,
          endDate: parsedEnd,
          reason: reason.trim(),
          status: LeaveStatus.PENDING,
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              department: true,
              role: true,
            },
          },
        },
      });

      // Find company admins to notify (Master Admin is excluded from leave & holiday notifications)
      const admins = await prisma.user.findMany({
        where: {
          isSuperAdmin: false,
          status: 'ACTIVE',
          OR: [
            { id: user.adminId || undefined },
            { role: Role.ADMIN },
          ],
        },
        select: { id: true },
      });

      const formattedStart = parsedStart.toLocaleDateString();
      const formattedEnd = parsedEnd.toLocaleDateString();
      const dateLabel = formattedStart === formattedEnd ? formattedStart : `${formattedStart} - ${formattedEnd}`;

      // Notify admins
      for (const admin of admins) {
        if (admin.id !== user.userId) {
          await NotificationService.create({
            userId: admin.id,
            actorId: user.userId,
            title: `🏖️ Leave Request: ${leave.applicantName}`,
            message: `${leave.applicantName} requested leave for ${dateLabel}. Reason: "${reason.trim()}"`,
            type: NotificationType.LEAVE_REQUEST,
            link: '/leaves',
            priority: 'HIGH',
            metadata: { leaveId: leave.id, applicantId: user.userId },
          }).catch(() => {});
        }
      }

      // Real-time broadcast
      SocketService.broadcastToAll('leave_status_updated', {
        leaveId: leave.id,
        status: LeaveStatus.PENDING,
      });

      await AuditService.log({
        actorId: user.userId,
        action: 'LEAVE_REQUEST_CREATED',
        entityType: 'LEAVE_REQUEST',
        entityId: leave.id,
        metadata: { leaveType: cleanedLeaveType, startDate, endDate, reason },
      }).catch(() => {});

      res.status(201).json({
        success: true,
        data: { leave },
      });
    } catch (error) {
      next(error);
    }
  }

  // List leaves
  static async listLeaves(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const status = req.query.status as string | undefined;
      const myOnly = req.query.myOnly === 'true';

      const andConditions: any[] = [];

      // Access control
      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN && !myOnly) {
          andConditions.push({
            OR: [
              { user: { adminId: user.userId } },
              { userId: user.userId },
            ],
          });
        } else {
          andConditions.push({ userId: user.userId });
        }
      } else if (myOnly) {
        andConditions.push({ userId: user.userId });
      }

      if (status && status !== 'ALL' && Object.values(LeaveStatus).includes(status as LeaveStatus)) {
        andConditions.push({ status: status as LeaveStatus });
      }

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const leaves = await prisma.leaveRequest.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              department: true,
              role: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      });

      res.json({
        success: true,
        data: { leaves },
      });
    } catch (error) {
      next(error);
    }
  }

  // Approve leave
  static async approveLeave(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const user = req.user!;

      if (user.role !== Role.ADMIN && !user.isSuperAdmin) {
        res.status(403).json({ success: false, error: { message: 'Only administrators can approve leave requests.' } });
        return;
      }

      const leave = await prisma.leaveRequest.findUnique({
        where: { id },
        include: { user: true },
      });

      if (!leave) {
        res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
        return;
      }

      if (leave.status !== LeaveStatus.PENDING) {
        res.status(400).json({ success: false, error: { message: `Leave request has already been ${leave.status.toLowerCase()}.` } });
        return;
      }

      const updated = await prisma.leaveRequest.update({
        where: { id },
        data: {
          status: LeaveStatus.APPROVED,
          reviewedBy: user.fullName,
          reviewedAt: new Date(),
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              department: true,
              role: true,
            },
          },
        },
      });

      const formattedDate = new Date(updated.startDate).toLocaleDateString();

      // Notify the applicant
      await NotificationService.create({
        userId: updated.userId,
        actorId: user.userId,
        title: `✅ Leave Request Approved`,
        message: `Your leave request for ${formattedDate} has been approved by ${user.fullName}.`,
        type: NotificationType.LEAVE_APPROVED,
        link: '/leaves',
        priority: 'HIGH',
        metadata: { leaveId: id, status: LeaveStatus.APPROVED },
      }).catch(() => {});

      SocketService.notifyUser(updated.userId, 'leave_status_updated', {
        leaveId: id,
        status: LeaveStatus.APPROVED,
      });
      SocketService.broadcastToAll('leave_status_updated', {
        leaveId: id,
        status: LeaveStatus.APPROVED,
      });

      await AuditService.log({
        actorId: user.userId,
        action: 'LEAVE_REQUEST_APPROVED',
        entityType: 'LEAVE_REQUEST',
        entityId: id,
        metadata: { applicantId: updated.userId },
      }).catch(() => {});

      res.json({
        success: true,
        data: { leave: updated },
      });
    } catch (error) {
      next(error);
    }
  }

  // Reject leave (Compulsory rejection reason required)
  static async rejectLeave(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const user = req.user!;
      const { rejectionReason } = req.body;

      if (user.role !== Role.ADMIN && !user.isSuperAdmin) {
        res.status(403).json({ success: false, error: { message: 'Only administrators can reject leave requests.' } });
        return;
      }

      if (!rejectionReason || !rejectionReason.trim()) {
        res.status(400).json({
          success: false,
          error: { message: 'A reason for rejecting the leave is compulsory.' },
        });
        return;
      }

      const leave = await prisma.leaveRequest.findUnique({
        where: { id },
        include: { user: true },
      });

      if (!leave) {
        res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
        return;
      }

      if (leave.status !== LeaveStatus.PENDING) {
        res.status(400).json({ success: false, error: { message: `Leave request has already been ${leave.status.toLowerCase()}.` } });
        return;
      }

      const updated = await prisma.leaveRequest.update({
        where: { id },
        data: {
          status: LeaveStatus.REJECTED,
          rejectionReason: rejectionReason.trim(),
          reviewedBy: user.fullName,
          reviewedAt: new Date(),
        },
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              avatarUrl: true,
              department: true,
              role: true,
            },
          },
        },
      });

      const formattedDate = new Date(updated.startDate).toLocaleDateString();

      // Notify applicant with compulsory reason
      await NotificationService.create({
        userId: updated.userId,
        actorId: user.userId,
        title: `❌ Leave Request Rejected`,
        message: `Your leave request for ${formattedDate} was rejected by ${user.fullName}. Reason: "${rejectionReason.trim()}"`,
        type: NotificationType.LEAVE_REJECTED,
        link: '/leaves',
        priority: 'HIGH',
        metadata: {
          leaveId: id,
          status: LeaveStatus.REJECTED,
          rejectionReason: rejectionReason.trim(),
        },
      }).catch(() => {});

      SocketService.notifyUser(updated.userId, 'leave_status_updated', {
        leaveId: id,
        status: LeaveStatus.REJECTED,
        rejectionReason: rejectionReason.trim(),
      });
      SocketService.broadcastToAll('leave_status_updated', {
        leaveId: id,
        status: LeaveStatus.REJECTED,
      });

      await AuditService.log({
        actorId: user.userId,
        action: 'LEAVE_REQUEST_REJECTED',
        entityType: 'LEAVE_REQUEST',
        entityId: id,
        metadata: { applicantId: updated.userId, rejectionReason: rejectionReason.trim() },
      }).catch(() => {});

      res.json({
        success: true,
        data: { leave: updated },
      });
    } catch (error) {
      next(error);
    }
  }

  // Delete / cancel leave
  static async deleteLeave(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const user = req.user!;

      const leave = await prisma.leaveRequest.findUnique({
        where: { id },
      });

      if (!leave) {
        res.status(404).json({ success: false, error: { message: 'Leave request not found.' } });
        return;
      }

      if (leave.userId !== user.userId && user.role !== Role.ADMIN && !user.isSuperAdmin) {
        res.status(403).json({ success: false, error: { message: 'Unauthorized to delete this leave request.' } });
        return;
      }

      await prisma.leaveRequest.delete({
        where: { id },
      });

      SocketService.broadcastToAll('leave_status_updated', {
        leaveId: id,
        deleted: true,
      });

      res.json({ success: true, message: 'Leave request cancelled / deleted.' });
    } catch (error) {
      next(error);
    }
  }
}

