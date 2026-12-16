import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { TaskStatus, TaskPriority, ProjectStatus, ReportStatus, AccountStatus, Role, LeaveStatus } from '@prisma/client';

export class AnalyticsController {
  private static async countOverdueTasks(whereBase: any, now: Date): Promise<number> {
    const candidateTasks = await prisma.task.findMany({
      where: {
        ...whereBase,
        dueDate: { not: null },
        status: { not: TaskStatus.CANCELLED },
      },
      select: {
        status: true,
        dueDate: true,
        completedAt: true,
        updatedAt: true,
      },
    });

    return candidateTasks.filter((t) => {
      if (!t.dueDate) return false;
      if (t.status !== TaskStatus.COMPLETED) {
        return new Date(t.dueDate) < now;
      }
      const done = new Date(t.completedAt || t.updatedAt);
      const due = new Date(t.dueDate);
      const doneDay = new Date(done.getFullYear(), done.getMonth(), done.getDate()).getTime();
      const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
      return doneDay > dueDay;
    }).length;
  }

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
      const twoDaysFromNowEnd = new Date(now);
      twoDaysFromNowEnd.setDate(twoDaysFromNowEnd.getDate() + 2);
      twoDaysFromNowEnd.setHours(23, 59, 59, 999);
      // 12-hour timezone buffer so local-midnight ISO dates (e.g. IST +05:30 -> 18:30Z) are not missed on UTC servers
      const leaveWindowStart = new Date(startOfDay.getTime() - 12 * 60 * 60 * 1000);
      const leaveWindowEnd = new Date(twoDaysFromNowEnd.getTime() + 12 * 60 * 60 * 1000);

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
        birthdays,
        upcomingHolidays,
      ] = await Promise.all([
        prisma.user.count({ where: userWhere }),
        prisma.invitation.count({ where: invitationWhere }),
        prisma.project.count({ where: projectWhere }),
        prisma.task.count({ where: taskWhere() }),
        AnalyticsController.countOverdueTasks(taskWhere(), now),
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
        AnalyticsController.getWorkspaceBirthdays({
          adminId: isSuper ? undefined : adminId,
          isSuperAdmin: isSuper,
          currentUserId: user.userId,
          isCurrentUserAdmin: true,
        }),
        prisma.leaveRequest.findMany({
          where: {
            status: { in: [LeaveStatus.APPROVED, LeaveStatus.PENDING] },
            startDate: { lte: leaveWindowEnd },
            endDate: { gte: leaveWindowStart },
            ...(isSuper ? {} : { user: { adminId } }),
          },
          select: {
            id: true,
            userId: true,
            applicantName: true,
            leaveType: true,
            status: true,
            startDate: true,
            endDate: true,
            user: {
              select: {
                id: true,
                fullName: true,
                avatarUrl: true,
                department: true,
                jobTitle: true,
              },
            },
          },
          orderBy: { startDate: 'asc' },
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
          birthdays,
          upcomingHolidays,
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
        AnalyticsController.countOverdueTasks({ assigneeId: userId }, now),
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
        (async () => {
          const userRec = await prisma.user.findUnique({
            where: { id: userId },
            select: { adminId: true },
          });
          if (!userRec?.adminId) return [];
          return prisma.announcement.findMany({
            where: {
              status: 'PUBLISHED',
              OR: [
                { authorId: userRec.adminId },
                { author: { adminId: userRec.adminId } },
              ],
            },
            take: 3,
            orderBy: { publishedAt: 'desc' },
          });
        })(),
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

      // Birthday celebrations are restricted to Sub Admin panel only
      const birthdays = {
        today: [],
        upcoming: [],
      };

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
          birthdays,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Workspace Birthday Query and Categorization Helper
   * - Enforces strict multi-tenant workspace isolation
   * - Respects privacy setting `showBirthdayToTeam`
   * - Masks birth year completely (only day and month formatted)
   */
  static async getWorkspaceBirthdays(scope: {
    adminId?: string | null;
    isSuperAdmin?: boolean;
    currentUserId: string;
    isCurrentUserAdmin: boolean;
  }) {
    const { adminId, isSuperAdmin, currentUserId, isCurrentUserAdmin } = scope;

    let whereFilter: any = {
      status: AccountStatus.ACTIVE,
      isDeleted: false,
      dateOfBirth: { not: null },
    };

    if (!isSuperAdmin) {
      if (adminId) {
        // Scope strictly to this workspace company
        whereFilter.OR = [{ adminId }, { id: adminId }];
      } else {
        whereFilter.id = currentUserId;
      }
    }

    const candidateUsers = await prisma.user.findMany({
      where: whereFilter,
      select: {
        id: true,
        fullName: true,
        avatarUrl: true,
        department: true,
        jobTitle: true,
        dateOfBirth: true,
        showBirthdayToTeam: true,
        timezone: true,
      },
    });

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();
    const currentDay = now.getDate();
    const todayMidnight = new Date(currentYear, currentMonth, currentDay).getTime();

    const todayBirthdays: Array<{
      id: string;
      fullName: string;
      avatarUrl: string | null;
      department: string | null;
      jobTitle: string | null;
      birthdayFormatted: string;
      isToday: boolean;
    }> = [];

    const upcomingBirthdays: Array<{
      id: string;
      fullName: string;
      avatarUrl: string | null;
      department: string | null;
      jobTitle: string | null;
      birthdayFormatted: string;
      daysRemaining: number;
      relativeLabel: string;
    }> = [];

    for (const u of candidateUsers) {
      if (!u.dateOfBirth) continue;

      // Privacy check: If user opted out of showing birthday to team,
      // only company admins or the user themselves may view it.
      if (!u.showBirthdayToTeam && !isCurrentUserAdmin && !isSuperAdmin && u.id !== currentUserId) {
        continue;
      }

      const dob = new Date(u.dateOfBirth);
      const bMonth = dob.getUTCMonth();
      const bDay = dob.getUTCDate();

      // Formatted date without year (e.g. "Nov 5")
      const birthdayFormatted = new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
      }).format(new Date(2000, bMonth, bDay));

      // Calculate next birthday occurrence in local calendar
      let targetBirthdayThisYear = new Date(currentYear, bMonth, bDay);
      if (targetBirthdayThisYear.getTime() < todayMidnight) {
        targetBirthdayThisYear = new Date(currentYear + 1, bMonth, bDay);
      }

      const diffMs = targetBirthdayThisYear.getTime() - todayMidnight;
      const daysRemaining = Math.round(diffMs / (1000 * 60 * 60 * 24));

      if (daysRemaining === 0) {
        todayBirthdays.push({
          id: u.id,
          fullName: u.fullName,
          avatarUrl: u.avatarUrl,
          department: u.department,
          jobTitle: u.jobTitle,
          birthdayFormatted,
          isToday: true,
        });
      } else if (daysRemaining >= 1 && daysRemaining <= 7) {
        upcomingBirthdays.push({
          id: u.id,
          fullName: u.fullName,
          avatarUrl: u.avatarUrl,
          department: u.department,
          jobTitle: u.jobTitle,
          birthdayFormatted,
          daysRemaining,
          relativeLabel: daysRemaining === 1 ? 'Tomorrow' : `In ${daysRemaining} days`,
        });
      }
    }

    // Sort upcoming by days remaining ascending
    upcomingBirthdays.sort((a, b) => a.daysRemaining - b.daysRemaining);

    return {
      today: todayBirthdays,
      upcoming: upcomingBirthdays,
    };
  }
}
