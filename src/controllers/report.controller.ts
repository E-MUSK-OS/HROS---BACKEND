import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { AuditService } from '../services/audit.service';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { ReportStatus, TaskStatus, Role, NotificationType } from '@prisma/client';

export class ReportController {
  // List reports (Company Admin sees company reports; User sees reports they submitted)
  static async listReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const status = req.query.status as string | undefined;
      const taskId = req.query.taskId as string | undefined;

      const andConditions: any[] = [];

      // Multi-tenant Company Isolation
      if (!user.isSuperAdmin) {
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { submitter: { adminId: user.userId } },
              { task: { creatorId: user.userId } },
              { task: { project: { creatorId: user.userId } } },
            ],
          });
        } else {
          andConditions.push({ submitterId: user.userId });
        }
      }

      if (status && status !== 'undefined' && Object.values(ReportStatus).includes(status as ReportStatus)) {
        andConditions.push({ status: status as ReportStatus });
      }
      if (taskId && taskId !== 'undefined' && taskId.trim()) {
        andConditions.push({ taskId: taskId.trim() });
      }

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const reports = await prisma.report.findMany({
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
    } catch (error) {
      next(error);
    }
  }

  // Get report details
  static async getReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const user = req.user!;

      const report = await prisma.report.findUnique({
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
        if (user.role === Role.ADMIN) {
          const belongsToCompany =
            report.submitter?.adminId === user.userId ||
            report.task?.creatorId === user.userId ||
            report.task?.project?.creatorId === user.userId;

          if (!belongsToCompany) {
            res.status(403).json({
              success: false,
              error: { message: 'Access denied. This report does not belong to your company.' },
            });
            return;
          }
        } else if (report.submitterId !== user.userId) {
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
    } catch (error) {
      next(error);
    }
  }

  // User: Submit a new progress report / completion evidence
  static async submitReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { taskId, title, description, progressReported, evidence } = req.body;
      const user = req.user!;

      const task = await prisma.task.findUnique({
        where: { id: taskId },
      });

      if (!task) {
        res.status(404).json({ success: false, error: { message: 'Task not found' } });
        return;
      }

      // Check authorization: User must be assignee or Admin
      if (user.role !== Role.ADMIN && task.assigneeId !== user.userId) {
        res.status(403).json({
          success: false,
          error: { message: 'You can only submit reports for tasks assigned to you.' },
        });
        return;
      }

      // Check that all checklist items are completed before allowing report submission
      const uncompletedChecklists = await prisma.taskChecklistItem.count({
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
      const [report] = await prisma.$transaction([
        prisma.report.create({
          data: {
            title: title.trim(),
            description: description.trim(),
            taskId,
            submitterId: user.userId,
            status: ReportStatus.SUBMITTED,
            progressReported: parsedProgress,
            evidence: {
              create: (evidence || []).map((e: any) => ({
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
        prisma.task.update({
          where: { id: taskId },
          data: {
            status: TaskStatus.IN_REVIEW,
            progress: parsedProgress,
          },
        }),
      ]);

      // Notify Workspace Company Admin (if submitter is not the admin; NEVER notify Master Admin)
      const submitterUser = await prisma.user.findUnique({
        where: { id: user.userId },
        select: { adminId: true },
      });

      let targetAdminId = submitterUser?.adminId;

      if (!targetAdminId && task.creatorId) {
        const creator = await prisma.user.findUnique({
          where: { id: task.creatorId },
          select: { id: true, role: true, isSuperAdmin: true },
        });
        if (creator && creator.role === Role.ADMIN && !creator.isSuperAdmin) {
          targetAdminId = creator.id;
        }
      }

      if (!targetAdminId) {
        const workspaceAdmin = await prisma.user.findFirst({
          where: {
            role: Role.ADMIN,
            isSuperAdmin: false,
            isDeleted: false,
          },
        });
        targetAdminId = workspaceAdmin?.id;
      }

      if (targetAdminId && targetAdminId !== user.userId) {
        await NotificationService.create({
          userId: targetAdminId,
          actorId: user.userId,
          title: 'Report Submitted For Review',
          message: `${user.fullName} submitted report "${report.title}" for task "${task.title}".`,
          type: NotificationType.REPORT_SUBMITTED,
          link: `/reports`,
          priority: 'HIGH',
          metadata: { reportId: report.id, taskId: task.id },
        });
      }

      await AuditService.log({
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
    } catch (error) {
      next(error);
    }
  }

  // Admin: Review report (Approve / Request Changes / Reject)
  static async reviewReport(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = req.params.id as string;
      const { status, feedback } = req.body;
      const user = req.user!;

      // Enforce: User cannot approve their own report
      const report = await prisma.report.findUnique({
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
        const belongsToCompany =
          report.submitter?.adminId === user.userId ||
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

      if (![ReportStatus.APPROVED, ReportStatus.REJECTED, ReportStatus.CHANGES_REQUESTED].includes(status)) {
        res.status(400).json({
          success: false,
          error: { message: 'Invalid review status. Must be APPROVED, REJECTED, or CHANGES_REQUESTED.' },
        });
        return;
      }

      // Determine task status based on review decision
      let taskUpdate: any = {};
      if (status === ReportStatus.APPROVED) {
        const uncompletedChecklists = await prisma.taskChecklistItem.count({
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
          status: TaskStatus.COMPLETED,
          progress: 100,
          completedAt: new Date(),
        };
      } else if (status === ReportStatus.CHANGES_REQUESTED) {
        taskUpdate = {
          status: TaskStatus.IN_PROGRESS,
        };
      } else if (status === ReportStatus.REJECTED) {
        taskUpdate = {
          status: TaskStatus.IN_PROGRESS,
        };
      }

      // Update report and task transactionally
      const [updatedReport] = await prisma.$transaction([
        prisma.report.update({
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
        prisma.task.update({
          where: { id: report.taskId },
          data: taskUpdate,
        }),
      ]);

      // Notify report submitter
      const notifType =
        status === ReportStatus.APPROVED
          ? NotificationType.REPORT_APPROVED
          : status === ReportStatus.REJECTED
          ? NotificationType.REPORT_REJECTED
          : NotificationType.REPORT_CHANGES_REQUESTED;

      if (report.submitterId !== user.userId) {
        await NotificationService.create({
          userId: report.submitterId,
          actorId: user.userId,
          title: `Report ${status.replace('_', ' ')}`,
          message: `Your report "${report.title}" was ${status.toLowerCase().replace('_', ' ')} by the Admin. ${
            feedback ? `Feedback: "${feedback}"` : ''
          }`,
          type: notifType,
          link: `/tasks/${report.taskId}`,
          priority: status === ReportStatus.APPROVED ? 'NORMAL' : 'HIGH',
          metadata: { reportId: id, taskId: report.taskId },
        });
      }

      await AuditService.log({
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
    } catch (error) {
      next(error);
    }
  }
}
