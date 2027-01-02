import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { AuditService } from '../services/audit.service';
import { SocketService } from '../services/socket.service';
import { NotificationService } from '../services/notification.service';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';
import { ReportStatus, TaskStatus, TaskPriority, Role, NotificationType, AccountStatus } from '@prisma/client';
import { getUserSupervisorMap } from '../database/ensureSupervisorSchema';

export class ReportController {
  // List reports (Company Admin sees company reports; User sees reports they submitted)
  static async listReports(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const status = req.query.status as string | undefined;
      const taskId = req.query.taskId as string | undefined;

      const andConditions: any[] = [];

      // Visibility Isolation:
      // - Company Admin sees all reports in their company
      // - Department Supervisor sees reports for tasks they provided, their department members' tasks, or their own
      // - Regular user sees their own submitted reports or reports for tasks they assigned
      if (!user.isSuperAdmin) {
        const canViewAllReports = Boolean(user.permissions?.includes('view_all_reports')) && Boolean(user.adminId);
        if (user.role === Role.ADMIN) {
          andConditions.push({
            OR: [
              { submitter: { adminId: user.userId } },
              { task: { creatorId: user.userId } },
              { task: { project: { creatorId: user.userId } } },
            ],
          });
        } else if (canViewAllReports) {
          andConditions.push({
            OR: [
              { submitter: { adminId: user.adminId } },
              { submitterId: user.userId },
              { task: { creatorId: user.userId } },
            ],
          });
        } else if (user.isSupervisor && user.department && user.adminId) {
          andConditions.push({
            OR: [
              { task: { creatorId: user.userId } },
              { submitterId: user.userId },
              {
                submitter: {
                  adminId: user.adminId,
                  department: { equals: user.department.trim(), mode: 'insensitive' },
                },
              },
            ],
          });
        } else {
          andConditions.push({
            OR: [
              { submitterId: user.userId },
              { task: { creatorId: user.userId } },
            ],
          });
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

      // Visibility Authorization Check:
      if (!user.isSuperAdmin) {
        const canViewAllReports = Boolean(user.permissions?.includes('view_all_reports')) && Boolean(user.adminId);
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
        } else if (canViewAllReports) {
          const belongsToCompany =
            report.submitter?.adminId === user.adminId ||
            report.submitterId === user.userId ||
            report.task?.creatorId === user.userId;
          if (!belongsToCompany) {
            res.status(403).json({
              success: false,
              error: { message: 'Access denied. This report does not belong to your company.' },
            });
            return;
          }
        } else if (user.isSupervisor && user.department && user.adminId) {
          const isAllowed =
            report.task?.creatorId === user.userId ||
            report.submitterId === user.userId ||
            (report.submitter?.adminId === user.adminId &&
              (report.submitter?.department || '').trim().toLowerCase() === user.department.trim().toLowerCase());
          if (!isAllowed) {
            res.status(403).json({
              success: false,
              error: { message: 'Access denied. You do not have permission to view this report.' },
            });
            return;
          }
        } else if (report.submitterId !== user.userId && report.task?.creatorId !== user.userId) {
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

      if (task.status === TaskStatus.TODO && !task.startedAt) {
        res.status(400).json({
          success: false,
          error: { message: 'Task must be started before submitting a progress report.' },
        });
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

      const isAssignee = task.assigneeId === user.userId;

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

      // Notify respective task provider (Admin if Admin created task, Supervisor if Supervisor created task)
      let targetProviderId = task.creatorId || null;
      if (!targetProviderId) {
        const submitterUser = await prisma.user.findUnique({
          where: { id: user.userId },
          select: { adminId: true },
        });
        targetProviderId = submitterUser?.adminId || null;
      }

      if (targetProviderId && targetProviderId !== user.userId) {
        await NotificationService.create({
          userId: targetProviderId,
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

      // Task Provider or authorized reviewer check
      const canReviewReports =
        Boolean(user.permissions?.includes('review_reports')) &&
        report.submitter?.adminId === (user.role === Role.ADMIN ? user.userId : user.adminId);
      if (!user.isSuperAdmin && report.task?.creatorId !== user.userId && !canReviewReports) {
        res.status(403).json({
          success: false,
          error: { message: 'Access denied. Only the task provider or an authorized reviewer can review reports for this task.' },
        });
        return;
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

      // Determine task status based on review decision (approving a report does NOT auto-complete the task)
      let taskUpdate: any = null;
      if (status === ReportStatus.CHANGES_REQUESTED || status === ReportStatus.REJECTED) {
        taskUpdate = {
          status: TaskStatus.IN_PROGRESS,
        };
      }

      // Update report (and task status if changes requested or rejected) transactionally
      const txOps: any[] = [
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
      ];
      if (taskUpdate) {
        txOps.push(
          prisma.task.update({
            where: { id: report.taskId },
            data: taskUpdate,
          })
        );
      }
      const [updatedReport] = await prisma.$transaction(txOps);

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

  // List users with task summary counts for the Reports directory
  static async getUserSummaries(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const rawSearch = req.query.search as string | undefined;
      const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
      const department = req.query.department as string | undefined;

      await ensureTaskBoardSchema();
      const callerAssignedTbRows = !user.isSuperAdmin
        ? await prisma.$queryRawUnsafe<any[]>(
            `SELECT DISTINCT i."assigneeId"
             FROM "TaskBoardItem" i
             JOIN "TaskBoardTask" t ON t."id" = i."taskId"
             WHERE t."assignerId" = $1 AND i."assigneeId" IS NOT NULL`,
            user.userId
          )
        : [];
      const tbAssigneeIdsForCaller = callerAssignedTbRows.map((r: any) => r.assigneeId).filter(Boolean);

      const andConditions: any[] = [
        { status: { not: AccountStatus.SUSPENDED } },
        tbAssigneeIdsForCaller.length > 0
          ? { OR: [{ role: Role.USER }, { id: { in: tbAssigneeIdsForCaller } }] }
          : { role: Role.USER },
      ];

      if (!user.isSuperAdmin) {
        const canViewAllReports = Boolean(user.permissions?.includes('view_all_reports')) && Boolean(user.adminId);
        if (user.role === Role.ADMIN) {
          andConditions.push(
            tbAssigneeIdsForCaller.length > 0
              ? { OR: [{ adminId: user.userId }, { id: { in: tbAssigneeIdsForCaller } }] }
              : { adminId: user.userId }
          );
        } else if (canViewAllReports) {
          andConditions.push(
            tbAssigneeIdsForCaller.length > 0
              ? { OR: [{ adminId: user.adminId }, { id: { in: tbAssigneeIdsForCaller } }] }
              : { adminId: user.adminId }
          );
        } else if (user.isSupervisor && user.department && user.adminId) {
          andConditions.push({
            OR: [
              { id: user.userId },
              ...(tbAssigneeIdsForCaller.length > 0 ? [{ id: { in: tbAssigneeIdsForCaller } }] : []),
              {
                adminId: user.adminId,
                department: { equals: user.department.trim(), mode: 'insensitive' },
              },
            ],
          });
        } else {
          andConditions.push(
            tbAssigneeIdsForCaller.length > 0
              ? { OR: [{ id: user.userId }, { id: { in: tbAssigneeIdsForCaller } }] }
              : { id: user.userId }
          );
        }
      } else {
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

      const isCallerSupervisor = !user.isSuperAdmin && user.role !== Role.ADMIN && Boolean(user.isSupervisor);
      const rawUsers = await prisma.user.findMany({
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
              creatorId: true,
              status: true,
              dueDate: true,
              completedAt: true,
              updatedAt: true,
            },
          },
          submittedReports: {
            where: {
              status: { in: [ReportStatus.SUBMITTED, ReportStatus.UNDER_REVIEW] },
              ...(isCallerSupervisor ? { task: { creatorId: user.userId } } : {}),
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

      const userSupMap = await getUserSupervisorMap(rawUsers.map((u) => u.id));
      const userIdsList = rawUsers.map((u) => u.id);
      await ensureTaskBoardSchema();
      const tbItemRows = userIdsList.length
        ? await prisma.$queryRawUnsafe<any[]>(
            `SELECT i."id", i."taskId", i."assigneeId", i."status"::text AS "status", i."isCompleted", i."approvedAt", i."completedAt", i."updatedAt", i."allottedMinutes", t."dueAt", t."assignerId"
             FROM "TaskBoardItem" i
             JOIN "TaskBoardTask" t ON t."id" = i."taskId"
             WHERE i."assigneeId" = ANY($1::text[])`,
            userIdsList
          )
        : [];

      const tbGroupedByUserTask = new Map<string, Map<string, { taskId: string; dueAt: any; items: any[] }>>();
      for (const row of tbItemRows) {
        if (!row.assigneeId) continue;
        if (isCallerSupervisor && row.assigneeId !== user.userId && row.assignerId !== user.userId) {
          continue;
        }
        let userTaskMap = tbGroupedByUserTask.get(row.assigneeId);
        if (!userTaskMap) {
          userTaskMap = new Map();
          tbGroupedByUserTask.set(row.assigneeId, userTaskMap);
        }
        let entry = userTaskMap.get(row.taskId);
        if (!entry) {
          entry = { taskId: row.taskId, dueAt: row.dueAt, items: [] };
          userTaskMap.set(row.taskId, entry);
        }
        entry.items.push(row);
      }

      const [tbReportCounts, tbTimerRows] = userIdsList.length
        ? await Promise.all([
            prisma.$queryRawUnsafe<any[]>(
              `SELECT r."submitterId", COUNT(*)::int AS "cnt"
               FROM "TaskBoardReport" r
               WHERE r."submitterId" = ANY($1::text[])
               GROUP BY r."submitterId"`,
              userIdsList
            ),
            prisma.$queryRawUnsafe<any[]>(
              `SELECT "taskId", "userId", "startedAt", "endedAt", "accumulatedSeconds"
               FROM "TaskBoardUserTimer"
               WHERE "userId" = ANY($1::text[])`,
              userIdsList
            ),
          ])
        : [[], []];
      const tbReportCountMap = new Map(tbReportCounts.map((r: any) => [r.submitterId, Number(r.cnt || 0)]));
      const tbTimerMap = new Map<string, any>(
        tbTimerRows.map((r: any) => [`${r.userId}:${r.taskId}`, r])
      );

      const now = new Date();
      const todayDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const toDayMs = (d: Date | string) => {
        const dt = new Date(d);
        return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
      };
      const users = rawUsers.map((u) => {
        const rawUserTasks = u.assignedTasks || [];
        const tasks =
          isCallerSupervisor && u.id !== user.userId
            ? rawUserTasks.filter((t: any) => t.creatorId === user.userId)
            : rawUserTasks;
        const tbTaskEntries = Array.from(tbGroupedByUserTask.get(u.id)?.values() || []);
        const total = tasks.length + tbTaskEntries.length;
        let completed = 0;
        let inProgress = 0;
        let todo = 0;
        let inReview = 0;
        let blocked = 0;
        let overdue = 0;
        let due = 0;

        for (const t of tasks) {
          if (t.status === TaskStatus.COMPLETED) {
            completed++;
          } else if (t.status === TaskStatus.IN_PROGRESS) {
            inProgress++;
          } else if (t.status === TaskStatus.TODO) {
            todo++;
          } else if (t.status === TaskStatus.IN_REVIEW) {
            inReview++;
          } else if (t.status === TaskStatus.BLOCKED) {
            blocked++;
          }

          if (t.status !== TaskStatus.COMPLETED && t.status !== TaskStatus.CANCELLED && t.dueDate) {
            if (toDayMs(t.dueDate) < todayDay) {
              overdue++;
            } else {
              due++;
            }
          } else if (t.status === TaskStatus.COMPLETED && t.dueDate) {
            const doneAt = t.completedAt || t.updatedAt;
            if (doneAt && toDayMs(doneAt) > toDayMs(t.dueDate)) {
              overdue++;
            }
          }
        }

        for (const entry of tbTaskEntries) {
          const itemStatuses = entry.items.map((it: any) => {
            const raw = it.status || (it.isCompleted ? 'COMPLETED' : 'TO_DO');
            return raw === 'COMPLETED' && !it.approvedAt ? 'REVIEW' : raw;
          });
          let st = 'TO_DO';
          if (itemStatuses.every((s: string) => s === 'COMPLETED')) st = 'COMPLETED';
          else if (itemStatuses.every((s: string) => s === 'REVIEW' || s === 'COMPLETED')) st = 'REVIEW';
          else if (itemStatuses.every((s: string) => s === 'TO_DO')) st = 'TO_DO';
          else st = 'IN_PROGRESS';

          if (st === 'COMPLETED') {
            completed++;
          } else if (st === 'IN_PROGRESS') {
            inProgress++;
          } else if (st === 'REVIEW') {
            inReview++;
          } else {
            todo++;
          }

          const totalAllottedMinutes = entry.items.reduce(
            (sum: number, it: any) => sum + (Number(it.allottedMinutes) || 0),
            0
          );
          const timer = tbTimerMap.get(`${u.id}:${entry.taskId}`);
          const baseSeconds = Number(timer?.accumulatedSeconds || 0);
          const isFinishedGroup = st === 'COMPLETED' || st === 'REVIEW';
          const latestDone = entry.items
            .map((it: any) => it.completedAt || it.updatedAt)
            .filter(Boolean)
            .sort((a: any, b: any) => new Date(b).getTime() - new Date(a).getTime())[0];
          const runningSeconds =
            timer?.startedAt && !timer?.endedAt
              ? !isFinishedGroup
                ? Math.max(0, Math.floor((Date.now() - new Date(timer.startedAt).getTime()) / 1000))
                : Math.max(
                    0,
                    Math.floor(
                      (new Date(latestDone || Date.now()).getTime() - new Date(timer.startedAt).getTime()) / 1000
                    )
                  )
              : 0;
          const durationSeconds = baseSeconds + runningSeconds;
          const exceededAllotted = totalAllottedMinutes > 0 && durationSeconds > totalAllottedMinutes * 60;

          if (st !== 'COMPLETED') {
            if (exceededAllotted || (entry.dueAt && toDayMs(entry.dueAt) < todayDay)) {
              overdue++;
            } else if (entry.dueAt) {
              due++;
            }
          } else {
            const completedAfterDue =
              Boolean(entry.dueAt && latestDone) && toDayMs(latestDone) > toDayMs(entry.dueAt);
            if (exceededAllotted || completedAfterDue) {
              overdue++;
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
          isSupervisor: userSupMap.get(u.id) ?? false,
          status: u.status,
          department: u.department,
          jobTitle: u.jobTitle,
          avatarUrl: u.avatarUrl,
          createdAt: u.createdAt,
          reportCount: u._count.submittedReports + (tbReportCountMap.get(u.id) || 0),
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

      const departments = Array.from(
        new Set(users.map((u) => u.department?.trim()).filter((d): d is string => Boolean(d)))
      ).sort();

      res.json({
        success: true,
        data: { users, departments },
      });
    } catch (error) {
      next(error);
    }
  }

  // Detailed task & performance report for a specific user
  static async getUserReportDetail(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const userId = req.params.userId as string;
      const rawDate = req.query.date as string | undefined;
      const selectedDate =
        rawDate && rawDate !== 'undefined' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())
          ? rawDate.trim()
          : '';

      const targetUser = await prisma.user.findUnique({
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

      // Company & Supervisor department authorization check (also allow if caller assigned a Task Board item to targetUser)
      if (!user.isSuperAdmin) {
        await ensureTaskBoardSchema();
        const assignedTbToTarget = await prisma.$queryRawUnsafe<any[]>(
          `SELECT 1 FROM "TaskBoardItem" i
           JOIN "TaskBoardTask" t ON t."id" = i."taskId"
           WHERE t."assignerId" = $1 AND i."assigneeId" = $2
           LIMIT 1`,
          user.userId,
          targetUser.id
        );
        const hasAssignedTbItem = assignedTbToTarget.length > 0;
        const canViewAllReports = Boolean(user.permissions?.includes('view_all_reports')) && Boolean(user.adminId);
        if (user.role === Role.ADMIN) {
          const belongs = targetUser.id === user.userId || targetUser.adminId === user.userId || hasAssignedTbItem;
          if (!belongs) {
            res.status(403).json({ success: false, error: { message: 'Access denied.' } });
            return;
          }
        } else if (canViewAllReports) {
          const belongs = targetUser.id === user.userId || targetUser.adminId === user.adminId || hasAssignedTbItem;
          if (!belongs) {
            res.status(403).json({ success: false, error: { message: 'Access denied.' } });
            return;
          }
        } else if (user.isSupervisor && user.department && user.adminId) {
          const isSameDept =
            targetUser.id === user.userId ||
            hasAssignedTbItem ||
            (targetUser.adminId === user.adminId &&
              (targetUser.department || '').trim().toLowerCase() === user.department.trim().toLowerCase());
          if (!isSameDept) {
            res.status(403).json({ success: false, error: { message: 'Access denied.' } });
            return;
          }
        } else if (targetUser.id !== user.userId && !hasAssignedTbItem) {
          res.status(403).json({ success: false, error: { message: 'Access denied.' } });
          return;
        }
      }

      const isSupervisorViewingOther =
        !user.isSuperAdmin && user.role !== Role.ADMIN && Boolean(user.isSupervisor) && targetUser.id !== user.userId;

      const [rawTasks, reports] = await Promise.all([
        prisma.task.findMany({
          where: {
            assigneeId: userId,
            ...(isSupervisorViewingOther ? { creatorId: user.userId } : {}),
          },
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
            creatorId: true,
            creator: {
              select: { id: true, fullName: true, role: true },
            },
            forwardHistory: true,
            initialAssignee: {
              select: { id: true, fullName: true },
            },
            assignee: {
              select: { id: true, fullName: true },
            },
            project: {
              select: { id: true, name: true },
            },
            attachments: true,
          },
          orderBy: { updatedAt: 'desc' },
        }),
        prisma.report.findMany({
          where: {
            submitterId: userId,
          },
          include: {
            submitter: {
              select: { id: true, fullName: true, userCode: true },
            },
            task: {
              select: {
                id: true,
                title: true,
                creatorId: true,
                creator: { select: { id: true, fullName: true, role: true } },
                project: { select: { id: true, name: true } },
              },
            },
            reviewer: {
              select: { id: true, fullName: true },
            },
            evidence: true,
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);

      await ensureTaskBoardSchema();
      const tbDetailRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT i."id" AS "itemId", i."text" AS "itemText", i."remark", i."description", i."status"::text AS "itemStatus",
                i."reassignNote", i."isCompleted", i."approvedAt", i."completedAt", i."updatedAt" AS "itemUpdatedAt", i."allottedMinutes",
                t."id" AS "taskBoardId", t."title" AS "taskTitle", t."priority"::text AS "priority",
                t."dueAt", t."createdAt", t."assignerId", t."reassignCount"
         FROM "TaskBoardItem" i
         JOIN "TaskBoardTask" t ON t."id" = i."taskId"
         WHERE i."assigneeId" = $1
         ${isSupervisorViewingOther ? 'AND t."assignerId" = $2' : ''}
         ORDER BY i."updatedAt" DESC`,
        ...(isSupervisorViewingOther ? [userId, user.userId] : [userId])
      );

      const tbTimers = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "taskId", "startedAt", "endedAt", "accumulatedSeconds"
         FROM "TaskBoardUserTimer"
         WHERE "userId" = $1`,
        userId
      );
      const tbTimerMap = new Map(tbTimers.map((tm) => [tm.taskId, tm]));

      const creatorIds = Array.from(
        new Set([...rawTasks.map((t) => t.creatorId), ...tbDetailRows.map((r) => r.assignerId)].filter(Boolean))
      );
      const [creatorSupMap, tbCreators] = await Promise.all([
        getUserSupervisorMap(creatorIds),
        creatorIds.length
          ? prisma.user.findMany({
              where: { id: { in: creatorIds } },
              select: { id: true, fullName: true, role: true },
            })
          : Promise.resolve([]),
      ]);
      const tbCreatorMap = new Map(tbCreators.map((c) => [c.id, c]));

      const tbDetailGrouped = new Map<string, any[]>();
      for (const r of tbDetailRows) {
        const arr = tbDetailGrouped.get(r.taskBoardId) || [];
        arr.push(r);
        tbDetailGrouped.set(r.taskBoardId, arr);
      }

      const tbDisplayTitleMap = new Map<string, string>();
      const mappedTbTasks = Array.from(tbDetailGrouped.values()).map((groupItems) => {
        const first = groupItems[0];
        const validItemTexts = groupItems.map((it) => String(it.itemText || '').trim()).filter(Boolean);
        const displayTitle =
          (first.taskTitle || '').trim() ||
          (validItemTexts.length > 1
            ? `${validItemTexts[0]} +${validItemTexts.length - 1} more`
            : validItemTexts[0]) ||
          'Untitled Task';
        tbDisplayTitleMap.set(first.taskBoardId, displayTitle);
        const c = tbCreatorMap.get(first.assignerId) || null;
        const itemStatuses = groupItems.map((it) => {
          const raw = it.itemStatus || (it.isCompleted ? 'COMPLETED' : 'TO_DO');
          return raw === 'COMPLETED' && !it.approvedAt ? 'REVIEW' : raw;
        });
        let groupStatus: TaskStatus = TaskStatus.TODO;
        if (itemStatuses.every((s) => s === 'COMPLETED')) groupStatus = TaskStatus.COMPLETED;
        else if (itemStatuses.every((s) => s === 'REVIEW' || s === 'COMPLETED')) groupStatus = TaskStatus.IN_REVIEW;
        else if (itemStatuses.every((s) => s === 'TO_DO')) groupStatus = TaskStatus.TODO;
        else groupStatus = TaskStatus.IN_PROGRESS;

        const completedCount = groupItems.filter((it) => it.isCompleted || it.itemStatus === 'COMPLETED').length;
        const latestCompletedAt =
          groupStatus === TaskStatus.COMPLETED
            ? groupItems
                .map((it) => it.completedAt)
                .filter(Boolean)
                .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] || null
            : null;
        const latestUpdatedAt =
          groupItems
            .map((it) => it.itemUpdatedAt || it.createdAt)
            .filter(Boolean)
            .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0] || first.createdAt;

        const totalAllottedMinutes = groupItems.reduce((sum, it) => sum + (Number(it.allottedMinutes) || 0), 0);
        const timer = tbTimerMap.get(first.taskBoardId);
        const baseSeconds = Number(timer?.accumulatedSeconds || 0);
        const isFinishedGroup = groupStatus === TaskStatus.COMPLETED || groupStatus === TaskStatus.IN_REVIEW;
        const runningSeconds =
          timer?.startedAt && !timer?.endedAt
            ? !isFinishedGroup
              ? Math.max(0, Math.floor((Date.now() - new Date(timer.startedAt).getTime()) / 1000))
              : Math.max(
                  0,
                  Math.floor(
                    (new Date(latestCompletedAt || latestUpdatedAt).getTime() -
                      new Date(timer.startedAt).getTime()) /
                      1000
                  )
                )
            : 0;
        const durationSeconds = baseSeconds + runningSeconds;

        let timelinessOverride: 'BEFORE_DUE' | 'DUE' | 'OVERDUE' | null = null;
        if (totalAllottedMinutes > 0) {
          const allottedSeconds = totalAllottedMinutes * 60;
          if (groupStatus === TaskStatus.COMPLETED) {
            const completedAfterDue =
              Boolean(first.dueAt && latestCompletedAt) &&
              new Date(latestCompletedAt).getTime() > new Date(first.dueAt).getTime();
            if (completedAfterDue || durationSeconds > allottedSeconds) {
              timelinessOverride = 'OVERDUE';
            } else if (allottedSeconds - durationSeconds <= 15 * 60) {
              timelinessOverride = 'DUE';
            } else {
              timelinessOverride = 'BEFORE_DUE';
            }
          } else if (durationSeconds > allottedSeconds) {
            timelinessOverride = 'OVERDUE';
          }
        }

        return {
          id: first.taskBoardId,
          taskBoardId: first.taskBoardId,
          isTaskBoard: true,
          timelinessOverride,
          durationSeconds,
          allottedMinutes: totalAllottedMinutes,
          title: displayTitle,
          description: groupItems.map((it) => it.itemText).filter(Boolean).join(', ') || null,
          status: groupStatus,
          priority: first.priority,
          progress: groupItems.length > 0 ? Math.round((completedCount / groupItems.length) * 100) : 0,
          startDate: first.createdAt,
          dueDate: first.dueAt,
          completedAt: latestCompletedAt,
          createdAt: first.createdAt,
          updatedAt: latestUpdatedAt,
          creatorId: first.assignerId,
          creator: c ? { ...c, isSupervisor: creatorSupMap.get(c.id) ?? false } : null,
          forwardHistory: null,
          initialAssignee: null,
          assignee: { id: targetUser.id, fullName: targetUser.fullName },
          project: null,
          attachments: [],
        };
      });

      const allTasks = [
        ...rawTasks.map((t) => ({
          ...t,
          creator: t.creator
            ? { ...t.creator, isSupervisor: creatorSupMap.get(t.creator.id) ?? false }
            : null,
        })),
        ...mappedTbTasks,
      ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      // Collect unique available dates (YYYY-MM-DD) for the Date dropdown filter
      const toDateKey = (val: Date | string | null | undefined): string | null => {
        if (!val) return null;
        const d = new Date(val);
        if (isNaN(d.getTime())) return null;
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
      };

      const availableDatesSet = new Set<string>();
      for (const t of allTasks) {
        const cKey = toDateKey(t.createdAt);
        const dKey = toDateKey(t.dueDate);
        const doneKey = toDateKey(t.completedAt);
        if (cKey) availableDatesSet.add(cKey);
        if (dKey) availableDatesSet.add(dKey);
        if (doneKey) availableDatesSet.add(doneKey);
      }
      const availableDates = Array.from(availableDatesSet).sort((a, b) => b.localeCompare(a));

      const tasks = selectedDate
        ? allTasks.filter(
            (t) =>
              toDateKey(t.createdAt) === selectedDate ||
              toDateKey(t.dueDate) === selectedDate ||
              toDateKey(t.completedAt) === selectedDate
          )
        : allTasks;

      const tbReportRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT r."id", r."taskId" AS "taskBoardId", r."submitterId", r."summary", r."attachments", r."createdAt",
                t."title" AS "taskTitle", t."assignerId"
         FROM "TaskBoardReport" r
         JOIN "TaskBoardTask" t ON t."id" = r."taskId"
         WHERE r."submitterId" = $1
         ORDER BY r."createdAt" DESC`,
        userId
      );

      const mappedTbReports = tbReportRows.map((r: any) => {
        const c = tbCreatorMap.get(r.assignerId) || null;
        const rawAtts = Array.isArray(r.attachments) ? r.attachments : [];
        const resolvedTitle = (r.taskTitle || '').trim() || tbDisplayTitleMap.get(r.taskBoardId) || 'Task Board Item';
        return {
          id: r.id,
          isTaskBoardReport: true,
          title: `Task Board Report: ${resolvedTitle}`,
          content: r.summary,
          status: ReportStatus.SUBMITTED,
          createdAt: r.createdAt,
          updatedAt: r.createdAt,
          submitterId: targetUser.id,
          submitter: { id: targetUser.id, fullName: targetUser.fullName, userCode: targetUser.userCode },
          taskId: r.taskBoardId,
          task: {
            id: r.taskBoardId,
            title: resolvedTitle,
            creatorId: r.assignerId,
            creator: c,
            project: null,
          },
          reviewer: null,
          evidence: rawAtts.map((a: any, idx: number) => ({
            id: `${r.id}-att-${idx}`,
            fileUrl: a.fileUrl,
            fileName: a.fileName || 'Attachment',
            fileSize: a.fileSize || 0,
            mimeType: a.mimeType || 'application/octet-stream',
          })),
        };
      });

      const allCombinedReports = [...reports, ...mappedTbReports];

      const filteredReports = selectedDate
        ? allCombinedReports.filter((r) => toDateKey(r.createdAt) === selectedDate)
        : allCombinedReports;

      const taskIdsForReassign = tasks.filter((t: any) => !t.isTaskBoard).map((t) => t.id);
      const legacyReassigned =
        taskIdsForReassign.length > 0
          ? await prisma.taskActivity.count({
              where: {
                action: 'TASK_REASSIGNED',
                taskId: { in: taskIdsForReassign },
              },
            })
          : 0;
      const tbReassignedItems = tbDetailRows.filter(
        (r) => r.itemStatus === 'REASSIGNED' || Boolean(r.reassignNote)
      ).length;
      const tbReassignedFallbackTasks =
        tbReassignedItems > 0
          ? 0
          : Array.from(tbDetailGrouped.values()).reduce(
              (sum, groupItems) => sum + Number(groupItems[0]?.reassignCount || 0),
              0
            );
      const reassignedTasks = legacyReassigned + tbReassignedItems + tbReassignedFallbackTasks;

      // Fetch all reports across every task this user is assigned to or contributed to (visible to both Admin & Supervisor; review button stays restricted to task assignor)
      const relatedTaskIds = Array.from(
        new Set([
          ...tasks.filter((t: any) => !t.isTaskBoard).map((t) => t.id),
          ...reports.map((r) => r.taskId).filter(Boolean),
        ])
      );
      const legacyTaskReports =
        relatedTaskIds.length > 0
          ? await prisma.report.findMany({
              where: {
                taskId: { in: relatedTaskIds },
              },
              include: {
                submitter: {
                  select: { id: true, fullName: true, userCode: true },
                },
                task: {
                  select: {
                    id: true,
                    title: true,
                    creatorId: true,
                    status: true,
                    forwardHistory: true,
                    initialAssignee: { select: { id: true, fullName: true } },
                    assignee: { select: { id: true, fullName: true } },
                    project: { select: { id: true, name: true } },
                  },
                },
                reviewer: {
                  select: { id: true, fullName: true },
                },
                evidence: true,
              },
              orderBy: { createdAt: 'asc' },
            })
          : [];

      const allTaskReports = [...legacyTaskReports, ...mappedTbReports].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );

      const now = new Date();
      const startOfDay = new Date(now);
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date(now);
      endOfDay.setHours(23, 59, 59, 999);

      const statusDistribution: Record<string, number> = {
        TODO: 0,
        IN_PROGRESS: 0,
        IN_REVIEW: 0,
        BLOCKED: 0,
        COMPLETED: 0,
        CANCELLED: 0,
      };

      const priorityDistribution: Record<string, number> = {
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

        const timelinessOverride = (t as any).timelinessOverride as 'BEFORE_DUE' | 'DUE' | 'OVERDUE' | null | undefined;
        const isActive = t.status !== TaskStatus.COMPLETED && t.status !== TaskStatus.CANCELLED;
        if (isActive) {
          if (timelinessOverride === 'OVERDUE') {
            overdueTasks++;
          } else if (t.dueDate) {
            const due = new Date(t.dueDate);
            if (due < now) {
              overdueTasks++;
            } else {
              dueTasks++;
              if (due >= startOfDay && due <= endOfDay) {
                dueTodayTasks++;
              }
            }
          }
        }

        if (t.status === TaskStatus.COMPLETED) {
          if (timelinessOverride === 'OVERDUE') {
            overdueTasks++;
          } else if (
            timelinessOverride === 'BEFORE_DUE' ||
            timelinessOverride === 'DUE' ||
            !t.dueDate ||
            (t.completedAt && new Date(t.completedAt) <= new Date(t.dueDate))
          ) {
            onTimeCompleted++;
          }
        }
      }

      const totalTasks = tasks.length;
      const completedTasks = statusDistribution.COMPLETED;
      const completionRate = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;
      const onTimeRate = completedTasks > 0 ? Math.round((onTimeCompleted / completedTasks) * 100) : 0;

      // Build last 6 months trend
      const monthlyTrend: Array<{
        key: string;
        label: string;
        assigned: number;
        completed: number;
        overdue: number;
      }> = [];

      for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
        monthlyTrend.push({ key, label, assigned: 0, completed: 0, overdue: 0 });
      }

      const trendMap = new Map(monthlyTrend.map((m) => [m.key, m]));
      for (const t of tasks) {
        const createdKey = `${new Date(t.createdAt).getFullYear()}-${String(new Date(t.createdAt).getMonth() + 1).padStart(2, '0')}`;
        const bucket = trendMap.get(createdKey);
        if (!bucket) continue;

        bucket.assigned++;

        const todayDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const timelinessOverrideTrend = (t as any).timelinessOverride as 'BEFORE_DUE' | 'DUE' | 'OVERDUE' | null | undefined;
        const isActiveOverdue = (() => {
          if (t.status === TaskStatus.COMPLETED || t.status === TaskStatus.CANCELLED) {
            return false;
          }
          if (timelinessOverrideTrend === 'OVERDUE') return true;
          if (!t.dueDate) return false;
          const due = new Date(t.dueDate);
          const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
          return dueDay < todayDay;
        })();

        const isCompletedOverdue = (() => {
          if (t.status !== TaskStatus.COMPLETED) return false;
          if (timelinessOverrideTrend === 'OVERDUE') return true;
          if (timelinessOverrideTrend === 'BEFORE_DUE' || timelinessOverrideTrend === 'DUE') return false;
          if (!t.dueDate) return false;
          const done = new Date(t.completedAt || t.updatedAt);
          const due = new Date(t.dueDate);
          const doneDay = new Date(done.getFullYear(), done.getMonth(), done.getDate()).getTime();
          const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
          return doneDay > dueDay;
        })();

        if (isActiveOverdue || isCompletedOverdue) {
          bucket.overdue++;
        } else if (t.status === TaskStatus.COMPLETED) {
          bucket.completed++;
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
            reassignedTasks,
            completionRate,
            onTimeRate,
            totalReports: filteredReports.length,
          },
          availableDates,
          statusDistribution,
          priorityDistribution,
          monthlyTrend,
          tasks,
          reports: filteredReports,
          allTaskReports,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
