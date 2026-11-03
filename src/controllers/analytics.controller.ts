import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { TaskStatus, TaskPriority, ProjectStatus, ReportStatus, AccountStatus, Role } from '@prisma/client';

export class AnalyticsController {
  // Admin Dashboard summary metrics (scoped to the Company Admin's workspace)
  static async getAdminDashboard(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const isSuper = !!user.isSuperAdmin;
      const adminId = user.userId;

      const now = new Date();
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date();
      endOfDay.setHours(23, 59, 59, 999);

      // Scopes for company data isolation
      const userWhere: any = isSuper
        ? { status: AccountStatus.ACTIVE }
        : { status: AccountStatus.ACTIVE, adminId };
      const invitationWhere: any = isSuper
        ? { status: 'PENDING', expiresAt: { gt: now } }
        : { status: 'PENDING', invitedById: adminId, expiresAt: { gt: now } };
      const projectWhere: any = isSuper
        ? { status: ProjectStatus.ACTIVE }
        : { status: ProjectStatus.ACTIVE, OR: [{ creatorId: adminId }, { ownerId: adminId }] };

      const taskBaseCondition: any = isSuper
        ? {}
        : {
            OR: [
              { creatorId: adminId },
              { assignee: { adminId } },
              { project: { creatorId: adminId } },
              { project: { ownerId: adminId } },
            ],
          };

      const taskWhere = (extra: any = {}) => {
        if (isSuper) return extra;
        return {
          AND: [taskBaseCondition, extra],
        };
      };

      const reportWhere: any = isSuper
        ? { status: { in: [ReportStatus.SUBMITTED, ReportStatus.UNDER_REVIEW] } }
        : {
            status: { in: [ReportStatus.SUBMITTED, ReportStatus.UNDER_REVIEW] },
            OR: [
              { submitter: { adminId } },
              { task: { creatorId: adminId } },
              { task: { project: { creatorId: adminId } } },
            ],
          };

      const [
        totalActiveUsers,
        pendingInvitations,
        activeProjects,
        totalTasks,
        overdueTasks,
        tasksDueToday,
        pendingReports,
        statusDistributionRaw,
        priorityDistributionRaw,
        topMembers,
      ] = await Promise.all([
        prisma.user.count({ where: userWhere }),
        prisma.invitation.count({ where: invitationWhere }),
        prisma.project.count({ where: projectWhere }),
        prisma.task.count({ where: taskWhere() }),
        prisma.task.count({
          where: taskWhere({
            dueDate: { lt: now },
            status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          }),
        }),
        prisma.task.count({
          where: taskWhere({
            dueDate: { gte: startOfDay, lte: endOfDay },
            status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          }),
        }),
        prisma.report.count({ where: reportWhere }),
        prisma.task.groupBy({
          by: ['status'],
          _count: { status: true },
          where: taskWhere(),
        }),
        prisma.task.groupBy({
          by: ['priority'],
          _count: { priority: true },
          where: taskWhere(),
        }),
        prisma.user.findMany({
          where: isSuper
            ? { status: AccountStatus.ACTIVE, role: Role.USER }
            : { status: AccountStatus.ACTIVE, role: Role.USER, adminId },
          select: {
            id: true,
            fullName: true,
            jobTitle: true,
            avatarUrl: true,
            _count: {
              select: {
                assignedTasks: true,
              },
            },
          },
          orderBy: {
            assignedTasks: { _count: 'desc' },
          },
          take: 6,
        }),
      ]);

      // Map grouped task distributions
      const statusMap: Record<string, number> = {};
      statusDistributionRaw.forEach((item) => {
        statusMap[item.status] = item._count.status;
      });

      const priorityMap: Record<string, number> = {};
      priorityDistributionRaw.forEach((item) => {
        priorityMap[item.priority] = item._count.priority;
      });

      const completedTasks = statusMap[TaskStatus.COMPLETED] || 0;
      const inReviewTasks = statusMap[TaskStatus.IN_REVIEW] || 0;
      const todoCount = statusMap[TaskStatus.TODO] || 0;
      const inProgressCount = statusMap[TaskStatus.IN_PROGRESS] || 0;
      const blockedCount = statusMap[TaskStatus.BLOCKED] || 0;
      const cancelledCount = statusMap[TaskStatus.CANCELLED] || 0;

      const lowPriority = priorityMap[TaskPriority.LOW] || 0;
      const medPriority = priorityMap[TaskPriority.MEDIUM] || 0;
      const highPriority = priorityMap[TaskPriority.HIGH] || 0;
      const urgentPriority = priorityMap[TaskPriority.URGENT] || 0;

      res.json({
        success: true,
        data: {
          metrics: {
            totalActiveUsers,
            pendingInvitations,
            activeProjects,
            totalTasks,
            completedTasks,
            inReviewTasks,
            overdueTasks,
            tasksDueToday,
            pendingReports,
            overallCompletionRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0,
          },
          statusDistribution: {
            TODO: todoCount,
            IN_PROGRESS: inProgressCount,
            IN_REVIEW: inReviewTasks,
            COMPLETED: completedTasks,
            BLOCKED: blockedCount,
            CANCELLED: cancelledCount,
          },
          priorityDistribution: {
            LOW: lowPriority,
            MEDIUM: medPriority,
            HIGH: highPriority,
            URGENT: urgentPriority,
          },
          workload: topMembers.map((m) => ({
            id: m.id,
            name: m.fullName,
            title: m.jobTitle || 'Member',
            avatar: m.avatarUrl,
            taskCount: m._count.assignedTasks,
          })),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  // User Dashboard personal metrics
  static async getUserDashboard(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.userId;
      const now = new Date();
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const endOfDay = new Date();
      endOfDay.setHours(23, 59, 59, 999);

      const [
        assignedActiveTasks,
        completedTasks,
        overdueTasks,
        tasksDueToday,
        pendingReports,
        projectMemberships,
        recentAnnouncements,
        unreadNotifications,
        assignedTasksList,
      ] = await Promise.all([
        prisma.task.count({
          where: {
            assigneeId: userId,
            status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          },
        }),
        prisma.task.count({
          where: {
            assigneeId: userId,
            status: TaskStatus.COMPLETED,
          },
        }),
        prisma.task.count({
          where: {
            assigneeId: userId,
            dueDate: { lt: now },
            status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          },
        }),
        prisma.task.count({
          where: {
            assigneeId: userId,
            dueDate: { gte: startOfDay, lte: endOfDay },
            status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          },
        }),
        prisma.report.count({
          where: {
            submitterId: userId,
            status: { in: [ReportStatus.SUBMITTED, ReportStatus.UNDER_REVIEW] },
          },
        }),
        prisma.projectMembership.count({ where: { userId } }),
        prisma.announcement.findMany({
          where: { status: 'PUBLISHED' },
          take: 3,
          orderBy: { publishedAt: 'desc' },
        }),
        prisma.notification.count({ where: { userId, isRead: false } }),
        prisma.task.findMany({
          where: {
            assigneeId: userId,
            status: { notIn: [TaskStatus.COMPLETED, TaskStatus.CANCELLED] },
          },
          include: {
            project: { select: { id: true, name: true } },
          },
          orderBy: [{ priority: 'desc' }, { dueDate: 'asc' }],
          take: 5,
        }),
      ]);

      res.json({
        success: true,
        data: {
          metrics: {
            assignedActiveTasks,
            completedTasks,
            overdueTasks,
            tasksDueToday,
            pendingReports,
            projectMemberships,
            unreadNotifications,
          },
          upcomingTasks: assignedTasksList,
          recentAnnouncements,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
