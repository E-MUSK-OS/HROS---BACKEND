import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';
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

  private static async getTaskBoardCardStats(opts: {
    workspaceId?: string;
    assigneeId?: string;
    now: Date;
    startOfDay: Date;
    endOfDay: Date;
  }) {
    await ensureTaskBoardSchema();
    const { workspaceId, assigneeId, now, startOfDay, endOfDay } = opts;
    const conditions: string[] = ['1=1'];
    const params: any[] = [];
    let idx = 1;
    if (workspaceId) {
      conditions.push(`t."workspaceId" = $${idx++}`);
      params.push(workspaceId);
    }
    if (assigneeId) {
      conditions.push(`COALESCE(i."assigneeId", t."assigneeId") = $${idx++}`);
      params.push(assigneeId);
    }

    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT t."id" AS "taskId", t."title", t."priority"::text AS "priority", t."dueAt", t."assignerId",
              COALESCE(i."assigneeId", t."assigneeId") AS "cardAssigneeId",
              i."status"::text AS "itemStatus", i."isCompleted", i."approvedAt", i."completedAt", i."updatedAt"
       FROM "TaskBoardItem" i
       JOIN "TaskBoardTask" t ON t."id" = i."taskId"
       WHERE ${conditions.join(' AND ')}`,
      ...params
    );

    const groups = new Map<string, any[]>();
    for (const r of rows) {
      const key = `${r.taskId}:${r.cardAssigneeId || 'unassigned'}`;
      const arr = groups.get(key) || [];
      arr.push(r);
      groups.set(key, arr);
    }

    const statusCounts = { TODO: 0, IN_PROGRESS: 0, IN_REVIEW: 0, COMPLETED: 0 };
    const priorityCounts = { LOW: 0, MEDIUM: 0, HIGH: 0, URGENT: 0 };
    const perUserCount = new Map<string, number>();
    let total = 0;
    let overdue = 0;
    let dueToday = 0;
    let pendingApprovals = 0;
    const activeCards: any[] = [];

    for (const groupItems of groups.values()) {
      const first = groupItems[0];
      for (const it of groupItems) {
        const raw = it.itemStatus || (it.isCompleted ? 'COMPLETED' : 'TO_DO');
        if ((raw === 'REVIEW' || raw === 'COMPLETED') && !it.approvedAt) {
          pendingApprovals++;
        }
      }
      const itemStatuses = groupItems.map((it) => {
        const raw = it.itemStatus || (it.isCompleted ? 'COMPLETED' : 'TO_DO');
        if (raw === 'COMPLETED' && !it.approvedAt) return 'REVIEW';
        return raw;
      });
      let cardStatus: 'TODO' | 'IN_PROGRESS' | 'IN_REVIEW' | 'COMPLETED' = 'TODO';
      if (itemStatuses.every((s) => s === 'COMPLETED')) cardStatus = 'COMPLETED';
      else if (itemStatuses.every((s) => s === 'REVIEW' || s === 'COMPLETED')) cardStatus = 'IN_REVIEW';
      else if (itemStatuses.every((s) => s === 'TO_DO')) cardStatus = 'TODO';
      else cardStatus = 'IN_PROGRESS';

      total++;
      statusCounts[cardStatus]++;
      const pri = (first.priority || 'MEDIUM') as keyof typeof priorityCounts;
      if (priorityCounts[pri] !== undefined) priorityCounts[pri]++;

      if (first.cardAssigneeId) {
        perUserCount.set(first.cardAssigneeId, (perUserCount.get(first.cardAssigneeId) || 0) + 1);
      }

      const due = first.dueAt ? new Date(first.dueAt) : null;
      if (due) {
        if (cardStatus !== 'COMPLETED') {
          if (due < now) overdue++;
          else if (due >= startOfDay && due <= endOfDay) dueToday++;
        } else {
          const latestDone = groupItems
            .map((it) => it.completedAt || it.updatedAt)
            .filter(Boolean)
            .sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0];
          if (latestDone) {
            const done = new Date(latestDone);
            const doneDay = new Date(done.getFullYear(), done.getMonth(), done.getDate()).getTime();
            const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
            if (doneDay > dueDay) overdue++;
          }
        }
      }

      if (cardStatus !== 'COMPLETED') {
        activeCards.push({
          id: first.taskId,
          title: first.title,
          status: cardStatus,
          priority: first.priority,
          dueDate: first.dueAt,
          project: null,
          isTaskBoard: true,
        });
      }
    }

    return { total, statusCounts, priorityCounts, overdue, dueToday, pendingApprovals, perUserCount, activeCards };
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
        legacyTotalTasks,
        legacyOverdueTasks,
        legacyTasksDueToday,
        pendingReports,
        statusDistributionRaw,
        priorityDistributionRaw,
        topMembers,
        birthdays,
        upcomingHolidays,
        tbStats,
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
            ? { status: AccountStatus.ACTIVE, isSuperAdmin: false }
            : {
                status: AccountStatus.ACTIVE,
                isSuperAdmin: false,
                OR: [{ id: adminId }, { adminId }],
              },
          select: {
            id: true,
            fullName: true,
            jobTitle: true,
            role: true,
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
          take: 10,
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
        AnalyticsController.getTaskBoardCardStats({
          workspaceId: isSuper ? undefined : adminId,
          now,
          startOfDay,
          endOfDay,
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

      const totalTasks = legacyTotalTasks + tbStats.total;
      const overdueTasks = legacyOverdueTasks + tbStats.overdue;
      const tasksDueToday = legacyTasksDueToday + tbStats.dueToday;
      const completedTasks = (statusMap[TaskStatus.COMPLETED] || 0) + tbStats.statusCounts.COMPLETED;
      const inReviewTasks = (statusMap[TaskStatus.IN_REVIEW] || 0) + tbStats.statusCounts.IN_REVIEW;
      const todoCount = (statusMap[TaskStatus.TODO] || 0) + tbStats.statusCounts.TODO;
      const inProgressCount = (statusMap[TaskStatus.IN_PROGRESS] || 0) + tbStats.statusCounts.IN_PROGRESS;

      const lowPriority = (priorityMap[TaskPriority.LOW] || 0) + tbStats.priorityCounts.LOW;
      const medPriority = (priorityMap[TaskPriority.MEDIUM] || 0) + tbStats.priorityCounts.MEDIUM;
      const highPriority = (priorityMap[TaskPriority.HIGH] || 0) + tbStats.priorityCounts.HIGH;
      const urgentPriority = (priorityMap[TaskPriority.URGENT] || 0) + tbStats.priorityCounts.URGENT;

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
            pendingReports: pendingReports + (tbStats.pendingApprovals || 0),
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
          workload: topMembers
            .map((m) => ({
              id: m.id,
              name: m.fullName,
              title:
                m.role === Role.ADMIN &&
                (!m.jobTitle || m.jobTitle === 'Team Member' || m.jobTitle === 'Member')
                  ? 'Admin'
                  : m.jobTitle || 'Member',
              avatar: m.avatarUrl,
              taskCount: m._count.assignedTasks + (tbStats.perUserCount.get(m.id) || 0),
            }))
            .sort((a, b) => b.taskCount - a.taskCount),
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
        legacyAssignedActive,
        legacyCompleted,
        legacyOverdue,
        legacyDueToday,
        pendingReports,
        projectMemberships,
        recentAnnouncements,
        unreadNotifications,
        assignedTasksList,
        tbUserStats,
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
        AnalyticsController.getTaskBoardCardStats({
          assigneeId: userId,
          now,
          startOfDay,
          endOfDay,
        }),
      ]);

      const assignedActiveTasks =
        legacyAssignedActive + (tbUserStats.total - tbUserStats.statusCounts.COMPLETED);
      const completedTasks = legacyCompleted + tbUserStats.statusCounts.COMPLETED;
      const overdueTasks = legacyOverdue + tbUserStats.overdue;
      const tasksDueToday = legacyDueToday + tbUserStats.dueToday;
      const combinedUpcoming = [...tbUserStats.activeCards, ...assignedTasksList].slice(0, 5);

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
          upcomingTasks: combinedUpcoming,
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
