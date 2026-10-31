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

      const auditWhere: any = isSuper
        ? {}
        : {
            OR: [
              { actorId: adminId },
              { actor: { adminId } },
            ],
          };

      const [
        totalActiveUsers,
        pendingInvitations,
        activeProjects,
        totalTasks,
        completedTasks,
        inReviewTasks,
        overdueTasks,
        tasksDueToday,
        pendingReports,
        recentActivity,
      ] = await Promise.all([
        prisma.user.count({ where: userWhere }),
        prisma.invitation.count({ where: invitationWhere }),
        prisma.project.count({ where: projectWhere }),
        prisma.task.count({ where: taskWhere() }),
        prisma.task.count({ where: taskWhere({ status: TaskStatus.COMPLETED }) }),
        prisma.task.count({ where: taskWhere({ status: TaskStatus.IN_REVIEW }) }),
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
        prisma.auditLog.findMany({
          where: auditWhere,
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: {
            actor: { select: { fullName: true, avatarUrl: true, email: true } },
          },
        }),
      ]);

      // Calculate task status distribution
      const [todoCount, inProgressCount, blockedCount, cancelledCount] = await Promise.all([
        prisma.task.count({ where: taskWhere({ status: TaskStatus.TODO }) }),
        prisma.task.count({ where: taskWhere({ status: TaskStatus.IN_PROGRESS }) }),
        prisma.task.count({ where: taskWhere({ status: TaskStatus.BLOCKED }) }),
        prisma.task.count({ where: taskWhere({ status: TaskStatus.CANCELLED }) }),
      ]);

      // Calculate task priority distribution
      const [lowPriority, medPriority, highPriority, urgentPriority] = await Promise.all([
        prisma.task.count({ where: taskWhere({ priority: TaskPriority.LOW }) }),
        prisma.task.count({ where: taskWhere({ priority: TaskPriority.MEDIUM }) }),
        prisma.task.count({ where: taskWhere({ priority: TaskPriority.HIGH }) }),
        prisma.task.count({ where: taskWhere({ priority: TaskPriority.URGENT }) }),
      ]);

      // Workload by employee (top active members of this company with assigned tasks)
      const topMembers = await prisma.user.findMany({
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
      });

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
          recentActivity,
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
