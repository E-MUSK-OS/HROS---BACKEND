import { Request, Response } from 'express';
import crypto from 'crypto';
import { NotificationType } from '@prisma/client';
import { prisma } from '../database/prisma';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';
import { NotificationService } from '../services/notification.service';
import { SocketService } from '../services/socket.service';
import { scopedCache } from '../utils/memoryCache';
import {
  getWorkspaceTaskSettings,
  saveWorkspaceTaskSettings,
  isTaskPriorityLocked,
  assertTaskLimitsInTx,
  computeTargetAutoPriority,
  evaluateWorkspaceAutoPriority,
  TaskLimitError,
  type PriorityKey,
} from '../services/taskSettings.service';

type TaskBoardStatus = 'TO_DO' | 'IN_PROGRESS' | 'REVIEW' | 'REASSIGNED' | 'COMPLETED';
type TaskBoardPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';

const VALID_STATUSES: TaskBoardStatus[] = ['TO_DO', 'IN_PROGRESS', 'REVIEW', 'REASSIGNED', 'COMPLETED'];
const VALID_PRIORITIES: TaskBoardPriority[] = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];

const TASK_COLS = `"id", "workspaceId", "titleId", "title", "projectId", "priority"::text AS "priority", "status"::text AS "status", "dueAt", "assignerId", "assigneeId", "reassignCount", "lastReassignNote", "manualStatusSetById", "createdAt", "updatedAt"`;
const ITEM_COLS = `"id", "taskId", "text", "description", "remark", "assigneeId", "status"::text AS "status", "reassignNote", "isCompleted", "isHighlighted", "position", "dueAt", "allottedMinutes", "completedAt", "approvedAt", "forwardHistory", "createdAt", "updatedAt"`;
const HISTORY_COLS = `"id", "taskId", "actorId", "action", "note", "changedItems", "fromStatus", "toStatus", "fromAssigneeId", "toAssigneeId", "createdAt"`;

function resolveTaskDisplayTitle(
  rawTitle: string | null | undefined,
  items: Array<{ text?: string }> = []
): string {
  const trimmed = (rawTitle || '').trim();
  if (trimmed) return trimmed;
  const validTexts = items.map((it) => String(it?.text || '').trim()).filter(Boolean);
  if (validTexts.length === 0) return 'Untitled Task';
  return validTexts.length > 1 ? `${validTexts[0]} +${validTexts.length - 1} more` : validTexts[0];
}

function computeTaskStatusFromItems(
  items: Array<{ status?: string; isCompleted?: boolean; approvedAt?: any; assigneeId?: string | null }>,
  assignerId?: string
): TaskBoardStatus {
  if (!items || items.length === 0) return 'TO_DO';
  const statuses = items.map((it) => {
    const raw = it.status || (it.isCompleted ? 'COMPLETED' : 'TO_DO');
    if (raw === 'COMPLETED' && !it.approvedAt) {
      return 'REVIEW';
    }
    return raw;
  });
  if (statuses.some((s) => s === 'REASSIGNED')) return 'REASSIGNED';
  if (statuses.every((s) => s === 'COMPLETED')) return 'COMPLETED';
  if (statuses.every((s) => s === 'REVIEW' || s === 'COMPLETED')) return 'REVIEW';
  if (statuses.every((s) => s === 'TO_DO')) return 'TO_DO';
  return 'IN_PROGRESS';
}

interface WorkspaceContext {
  userId: string;
  workspaceId: string;
  role: string;
  isSupervisor: boolean;
}

function normalizeTitle(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function cleanTitleText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

function getWorkspaceContext(req: Request, res: Response): WorkspaceContext | null {
  if (!req.user) {
    res.status(401).json({ success: false, message: 'Authentication required' });
    return null;
  }
  if (req.user.isSuperAdmin) {
    res.status(403).json({ success: false, message: 'Master Admin does not have access to Task Board' });
    return null;
  }
  const workspaceId = req.user.role === 'ADMIN' ? req.user.userId : req.user.adminId;
  if (!workspaceId) {
    res.status(403).json({ success: false, message: 'Workspace context not found' });
    return null;
  }
  return {
    userId: req.user.userId,
    workspaceId,
    role: req.user.role,
    isSupervisor: Boolean(req.user.isSupervisor),
  };
}

async function verifyWorkspaceMember(userId: string, workspaceId: string) {
  const user = await prisma.user.findFirst({
    where: {
      id: userId,
      status: 'ACTIVE',
      isSuperAdmin: false,
      OR: [{ id: workspaceId }, { adminId: workspaceId }],
    },
    select: { id: true, fullName: true, email: true, role: true, isSupervisor: true },
  });
  return user;
}

async function hydrateTasks(taskRows: any[]) {
  if (taskRows.length === 0) return [];
  const taskIds = taskRows.map((t) => t.id);

  const [items, reportSubmitters, timerRows] = await Promise.all([
    prisma.$queryRawUnsafe<any[]>(
      `SELECT ${ITEM_COLS} FROM "TaskBoardItem" WHERE "taskId" = ANY($1::text[]) ORDER BY "position" ASC, "createdAt" ASC`,
      taskIds
    ),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT DISTINCT "taskId", "submitterId" FROM "TaskBoardReport" WHERE "taskId" = ANY($1::text[])`,
      taskIds
    ),
    prisma.$queryRawUnsafe<any[]>(
      `SELECT "id", "taskId", "userId", "startedAt", "endedAt", "accumulatedSeconds", "updatedAt"
       FROM "TaskBoardUserTimer" WHERE "taskId" = ANY($1::text[])`,
      taskIds
    ),
  ]);

  const reportedByMap = new Map<string, string[]>();
  for (const r of reportSubmitters) {
    const arr = reportedByMap.get(r.taskId) || [];
    arr.push(r.submitterId);
    reportedByMap.set(r.taskId, arr);
  }

  const timerUserIds = timerRows.map((tr: any) => tr.userId).filter(Boolean);
  const userIds = Array.from(
    new Set(
      [
        ...taskRows.flatMap((t) => [t.assignerId, t.assigneeId]),
        ...items.map((it) => it.assigneeId),
        ...timerUserIds,
      ].filter(Boolean)
    )
  );

  const projectIds = Array.from(new Set(taskRows.map((t) => t.projectId).filter(Boolean)));
  const [users, projects] = await Promise.all([
    userIds.length
      ? prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true, email: true, role: true, isSupervisor: true },
        })
      : Promise.resolve([]),
    projectIds.length
      ? prisma.project.findMany({
          where: { id: { in: projectIds } },
          select: { id: true, name: true },
        })
      : Promise.resolve([]),
  ]);

  const projectMap = new Map(projects.map((p: any) => [p.id, p]));
  const userMap = new Map(users.map((u: any) => [u.id, { ...u, name: u.fullName }]));
  const itemsMap = new Map<string, any[]>();
  for (const item of items) {
    const arr = itemsMap.get(item.taskId) || [];
    arr.push({
      ...item,
      assignee: item.assigneeId ? userMap.get(item.assigneeId) || null : null,
    });
    itemsMap.set(item.taskId, arr);
  }

  const timersMap = new Map<string, any[]>();
  for (const tr of timerRows) {
    const arr = timersMap.get(tr.taskId) || [];
    arr.push(tr);
    timersMap.set(tr.taskId, arr);
  }

  const nowMs = Date.now();
  return taskRows.map((t) => {
    const taskItems = itemsMap.get(t.id) || [];
    const distinctAssigneesMap = new Map<string, any>();
    for (const it of taskItems) {
      if (it.assignee) distinctAssigneesMap.set(it.assignee.id, it.assignee);
    }
    if (distinctAssigneesMap.size === 0 && t.assigneeId && userMap.has(t.assigneeId)) {
      distinctAssigneesMap.set(t.assigneeId, userMap.get(t.assigneeId));
    }

    const taskTimers = timersMap.get(t.id) || [];
    const allottedByUser = new Map<string, number>();
    const itemsByUser = new Map<string, any[]>();
    for (const it of taskItems) {
      const uid = it.assigneeId || t.assigneeId;
      if (!uid) continue;
      const mins = Number(it.allottedMinutes || 0);
      if (mins > 0) {
        allottedByUser.set(uid, (allottedByUser.get(uid) || 0) + mins);
      }
      const list = itemsByUser.get(uid) || [];
      list.push(it);
      itemsByUser.set(uid, list);
    }

    const timerUserSet = new Set<string>([
      ...Array.from(allottedByUser.keys()),
      ...taskTimers.map((tr: any) => tr.userId),
    ]);

    const userTimers = Array.from(timerUserSet)
      .map((uid) => {
        const allottedMinutes = allottedByUser.get(uid) || 0;
        const tr = taskTimers.find((x: any) => x.userId === uid) || null;
        if (allottedMinutes <= 0 && !tr) return null;

        const userItems = itemsByUser.get(uid) || [];
        const allDone =
          userItems.length > 0 &&
          userItems.every(
            (it: any) =>
              it.isCompleted || it.status === 'COMPLETED' || it.status === 'REVIEW'
          );

        const accSec = Number(tr?.accumulatedSeconds || 0);
        const isRunning = !allDone && Boolean(tr?.startedAt && !tr?.endedAt);
        let runningSec = 0;
        if (tr?.startedAt && !tr?.endedAt) {
          if (isRunning) {
            runningSec = Math.max(0, Math.floor((nowMs - new Date(tr.startedAt).getTime()) / 1000));
          } else if (allDone) {
            const latestDoneMs = userItems
              .map((it: any) => new Date(it.completedAt || it.updatedAt || 0).getTime())
              .filter((ms: number) => Number.isFinite(ms) && ms > 0)
              .sort((a: number, b: number) => b - a)[0];
            if (latestDoneMs && latestDoneMs >= new Date(tr.startedAt).getTime()) {
              runningSec = Math.max(0, Math.floor((latestDoneMs - new Date(tr.startedAt).getTime()) / 1000));
            }
          }
        }
        const elapsedSeconds = accSec + runningSec;
        const allottedSeconds = allottedMinutes * 60;

        let result: 'BEFORE_DUE' | 'DUE' | 'OVERDUE' | null = null;
        if (allottedSeconds > 0 && (tr?.startedAt || accSec > 0 || allDone)) {
          const endCheckMs = tr?.endedAt ? new Date(tr.endedAt).getTime() : nowMs;
          const dueMs = new Date(t.dueAt).getTime();
          if (elapsedSeconds > allottedSeconds || (!isNaN(dueMs) && endCheckMs > dueMs)) {
            result = 'OVERDUE';
          } else if (allottedSeconds - elapsedSeconds <= 15 * 60) {
            result = 'DUE';
          } else {
            result = 'BEFORE_DUE';
          }
        }

        const uInfo = userMap.get(uid);
        return {
          userId: uid,
          userName: uInfo?.name || 'Teammate',
          allottedMinutes,
          startedAt: tr?.startedAt || null,
          endedAt: tr?.endedAt || null,
          accumulatedSeconds: accSec,
          elapsedSeconds,
          isRunning,
          allDone,
          result,
        };
      })
      .filter(Boolean);

    return {
      ...t,
      rawTitle: t.title || '',
      title: resolveTaskDisplayTitle(t.title, taskItems),
      project: t.projectId ? projectMap.get(t.projectId) || null : null,
      assigner: userMap.get(t.assignerId) || null,
      assignee: userMap.get(t.assigneeId) || null,
      assignees: Array.from(distinctAssigneesMap.values()),
      reportedByUserIds: reportedByMap.get(t.id) || [],
      userTimers,
      items: taskItems,
    };
  });
}

async function sendTaskNotification(params: {
  recipientId: string;
  actorId: string;
  title: string;
  message: string;
  type?: NotificationType;
  taskId: string;
  priority?: TaskBoardPriority;
}) {
  if (!params.recipientId || params.recipientId === params.actorId) return;
  const notifPriority =
    params.priority === 'URGENT'
      ? 'URGENT'
      : params.priority === 'HIGH'
      ? 'HIGH'
      : 'NORMAL';

  await NotificationService.create({
    userId: params.recipientId,
    actorId: params.actorId,
    title: params.title,
    message: params.message,
    type: params.type || NotificationType.TASK_STATUS_CHANGED,
    link: `/task-board/${params.taskId}`,
    priority: notifPriority as any,
    metadata: { taskBoardTaskId: params.taskId },
  });
}

export class TaskBoardController {
  static async listTitles(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const q = typeof req.query.q === 'string' ? normalizeTitle(req.query.q) : '';
      const allSuggestions = await scopedCache.getOrSet(`tb:${ctx.workspaceId}:titles`, 30_000, async () => {
        const [titleRows, itemRows] = await Promise.all([
          prisma.$queryRawUnsafe<any[]>(
            `SELECT "id", "title", "normalizedTitle", "createdAt"
             FROM "TaskBoardTitle"
             WHERE "workspaceId" = $1
             ORDER BY "createdAt" ASC`,
            ctx.workspaceId
          ),
          prisma.$queryRawUnsafe<any[]>(
            `SELECT i."id", i."text", i."allottedMinutes", i."createdAt"
             FROM "TaskBoardItem" i
             JOIN "TaskBoardTask" t ON t."id" = i."taskId"
             WHERE t."workspaceId" = $1
             ORDER BY i."createdAt" ASC`,
            ctx.workspaceId
          ),
        ]);

        // Combine TaskBoardTitle + TaskBoardItem ordered earliest-first so first-created spelling wins
        const combined = [
          ...titleRows.map((r) => ({
            id: r.id,
            text: r.title,
            allottedMinutes: null as number | null,
            createdAt: new Date(r.createdAt),
          })),
          ...itemRows.map((r) => ({
            id: r.id,
            text: r.text,
            allottedMinutes: r.allottedMinutes != null ? Number(r.allottedMinutes) : null,
            createdAt: new Date(r.createdAt),
          })),
        ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

        const deduped = new Map<
          string,
          {
            id: string;
            title: string;
            normalizedTitle: string;
            defaultAllottedMinutes: number | null;
            createdAt: Date;
          }
        >();
        for (const entry of combined) {
          const cleaned = cleanTitleText(String(entry.text || ''));
          const norm = normalizeTitle(cleaned);
          if (!norm) continue;
          const mins = Number(entry.allottedMinutes);
          const validMins = Number.isFinite(mins) && mins > 0 ? mins : null;
          const existing = deduped.get(norm);
          if (!existing) {
            deduped.set(norm, {
              id: entry.id,
              title: cleaned,
              normalizedTitle: norm,
              defaultAllottedMinutes: validMins,
              createdAt: entry.createdAt,
            });
          } else if (validMins !== null) {
            existing.defaultAllottedMinutes = validMins;
          }
        }

        return Array.from(deduped.values()).sort((a, b) =>
          a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })
        );
      });

      const rows = q
        ? allSuggestions.filter((s) => s.normalizedTitle.includes(q)).slice(0, 50)
        : allSuggestions.slice(0, 200);

      return res.json({ success: true, data: rows });
    } catch (error) {
      console.error('[TaskBoardController.listTitles] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to load task titles' });
    }
  }

  static async listAssignees(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const [enriched, settings] = await Promise.all([
        scopedCache.getOrSet(`tb:${ctx.workspaceId}:assignees`, 15_000, async () => {
        const [users, itemRows] = await Promise.all([
          prisma.user.findMany({
            where: {
              status: 'ACTIVE',
              isSuperAdmin: false,
              OR: [{ id: ctx.workspaceId }, { adminId: ctx.workspaceId }],
            },
            select: {
              id: true,
              fullName: true,
              email: true,
              role: true,
              isSupervisor: true,
              department: true,
            },
            orderBy: { fullName: 'asc' },
          }),
          prisma.$queryRawUnsafe<any[]>(
            `SELECT t."id" AS "taskId", t."title", t."priority"::text AS "priority", t."dueAt", t."assignerId",
                    COALESCE(i."assigneeId", t."assigneeId") AS "assigneeId",
                    i."text", i."position", i."createdAt" AS "itemCreatedAt",
                    i."status"::text AS "itemStatus", i."isCompleted", i."approvedAt"
             FROM "TaskBoardItem" i
             JOIN "TaskBoardTask" t ON t."id" = i."taskId"
             WHERE t."workspaceId" = $1
             ORDER BY i."position" ASC, i."createdAt" ASC`,
            ctx.workspaceId
          ),
        ]);

        // Group all items per taskId to resolve display title (title or first item +N more)
        const allItemsByTask = new Map<string, Array<{ text?: string }>>();
        for (const r of itemRows) {
          const arr = allItemsByTask.get(r.taskId) || [];
          arr.push({ text: r.text });
          allItemsByTask.set(r.taskId, arr);
        }

        // Group items by (assigneeId, taskId) so each task is counted at most once per person
        // Also count unfinished items per (assigneeId, priority) to match taskSettings limit checks
        const byUserTask = new Map<string, Map<string, any[]>>();
        const unfinishedPriorityByUser = new Map<string, { LOW: number; MEDIUM: number; HIGH: number; URGENT: number }>();
        for (const r of itemRows) {
          if (!r.assigneeId) continue;
          let userMap = byUserTask.get(r.assigneeId);
          if (!userMap) {
            userMap = new Map();
            byUserTask.set(r.assigneeId, userMap);
          }
          const arr = userMap.get(r.taskId) || [];
          arr.push(r);
          userMap.set(r.taskId, arr);

          const isFinalCompleted = r.itemStatus === 'COMPLETED' && r.approvedAt !== null && r.approvedAt !== undefined;
          if (!isFinalCompleted) {
            let counts = unfinishedPriorityByUser.get(r.assigneeId);
            if (!counts) {
              counts = { LOW: 0, MEDIUM: 0, HIGH: 0, URGENT: 0 };
              unfinishedPriorityByUser.set(r.assigneeId, counts);
            }
            const pri = String(r.priority || '').toUpperCase();
            if (pri === 'LOW' || pri === 'MEDIUM' || pri === 'HIGH' || pri === 'URGENT') {
              counts[pri] += 1;
            }
          }
        }

        const nowMs = Date.now();
        return users.map((u: any) => {
          const taskMap = byUserTask.get(u.id);
          let toDo = 0;
          let inProgress = 0;
          let review = 0;
          const pendingTasks: Array<{
            id: string;
            title: string;
            status: string;
            priority: string;
            dueAt: string;
            isOverdue: boolean;
          }> = [];

          if (taskMap) {
            for (const [taskId, items] of taskMap.entries()) {
              const first = items[0];
              const activeItems = items.filter((it) => {
                const raw = it.itemStatus || (it.isCompleted ? 'COMPLETED' : 'TO_DO');
                return !it.isCompleted && raw !== 'COMPLETED' && raw !== 'REVIEW';
              });

              if (activeItems.length === 0) {
                continue;
              }

              const statuses = activeItems.map((it) => it.itemStatus || 'TO_DO');
              let effectiveStatus = 'IN_PROGRESS';
              if (statuses.some((s) => s === 'REASSIGNED')) {
                effectiveStatus = 'REASSIGNED';
                inProgress++;
              } else if (statuses.every((s) => s === 'TO_DO')) {
                effectiveStatus = 'TO_DO';
                toDo++;
              } else {
                effectiveStatus = 'IN_PROGRESS';
                inProgress++;
              }

              const dueDate = new Date(first.dueAt);
              pendingTasks.push({
                id: taskId,
                title: resolveTaskDisplayTitle(first.title, allItemsByTask.get(taskId) || []),
                status: effectiveStatus,
                priority: first.priority,
                dueAt: dueDate.toISOString(),
                isOverdue: !isNaN(dueDate.getTime()) && dueDate.getTime() < nowMs,
              });
            }
          }

          pendingTasks.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());

          return {
            ...u,
            name: u.fullName,
            unfinishedByPriority: unfinishedPriorityByUser.get(u.id) || {
              LOW: 0,
              MEDIUM: 0,
              HIGH: 0,
              URGENT: 0,
            },
            workload: {
              totalPending: pendingTasks.length,
              toDo,
              inProgress,
              review,
              pendingTasks,
            },
          };
        });
      }),
        getWorkspaceTaskSettings(ctx.workspaceId),
      ]);

      const priorityLimits = {
        LOW: settings.limitLow ?? null,
        MEDIUM: settings.limitMedium ?? null,
        HIGH: settings.limitHigh ?? null,
        URGENT: settings.limitUrgent ?? null,
      };

      return res.json({
        success: true,
        data: enriched.map((member: any) => ({
          ...member,
          priorityLimits,
        })),
      });
    } catch (error) {
      console.error('[TaskBoardController.listAssignees] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to load workspace members' });
    }
  }

  static async listTasks(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const tab = typeof req.query.tab === 'string' ? req.query.tab : 'assigned';
      const statusFilter = typeof req.query.status === 'string' ? req.query.status : '';
      const priorityFilter = typeof req.query.priority === 'string' ? req.query.priority : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';

      if (tab === 'all' && ctx.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'Only Admin can view all workspace tasks' });
      }

      const conditions: string[] = [
        `"workspaceId" = $1`,
        `EXISTS (SELECT 1 FROM "TaskBoardItem" i WHERE i."taskId" = "TaskBoardTask"."id")`,
      ];
      const params: any[] = [ctx.workspaceId];
      let idx = 2;

      if (tab === 'assigned') {
        conditions.push(
          `("assigneeId" = $${idx} OR EXISTS (SELECT 1 FROM "TaskBoardItem" i WHERE i."taskId" = "TaskBoardTask"."id" AND i."assigneeId" = $${idx}))`
        );
        params.push(ctx.userId);
        idx++;
      } else if (tab === 'created') {
        conditions.push(`"assignerId" = $${idx++}`);
        params.push(ctx.userId);
      } else if (tab === 'reassigned') {
        conditions.push(`("reassignCount" > 0 OR "status" = 'REASSIGNED')`);
        if (ctx.role !== 'ADMIN') {
          conditions.push(
            `("assignerId" = $${idx} OR "assigneeId" = $${idx} OR EXISTS (SELECT 1 FROM "TaskBoardItem" i WHERE i."taskId" = "TaskBoardTask"."id" AND i."assigneeId" = $${idx}))`
          );
          params.push(ctx.userId);
          idx++;
        }
      }

      if (statusFilter && VALID_STATUSES.includes(statusFilter as TaskBoardStatus)) {
        if (statusFilter === 'REASSIGNED') {
          conditions.push(`("status" = 'REASSIGNED'::"TaskBoardStatus" OR "reassignCount" > 0)`);
        } else {
          conditions.push(`"status" = $${idx++}::"TaskBoardStatus"`);
          params.push(statusFilter);
        }
      }

      if (priorityFilter && VALID_PRIORITIES.includes(priorityFilter as TaskBoardPriority)) {
        conditions.push(`"priority" = $${idx++}::"TaskBoardPriority"`);
        params.push(priorityFilter);
      }

      if (q) {
        conditions.push(
          `(LOWER(COALESCE("title", '')) LIKE $${idx} OR EXISTS (SELECT 1 FROM "TaskBoardItem" i LEFT JOIN "User" u ON u."id" = i."assigneeId" WHERE i."taskId" = "TaskBoardTask"."id" AND (LOWER(i."text") LIKE $${idx} OR LOWER(COALESCE(u."fullName", '')) LIKE $${idx})) OR EXISTS (SELECT 1 FROM "User" u2 WHERE u2."id" = "TaskBoardTask"."assignerId" AND LOWER(COALESCE(u2."fullName", '')) LIKE $${idx}))`
        );
        params.push(`%${q}%`);
        idx++;
      }

      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask"
         WHERE ${conditions.join(' AND ')}
         ORDER BY "createdAt" DESC, "updatedAt" DESC`,
        ...params
      );

      const hydrated = await hydrateTasks(rows);
      const taskIds = hydrated.map((t: any) => t.id);
      const unreadCountMap = new Map<string, number>();
      if (taskIds.length > 0) {
        const unreadNotifs = await prisma.notification.findMany({
          where: {
            userId: ctx.userId,
            isRead: false,
            link: { in: taskIds.map((tid: string) => `/task-board/${tid}`) },
          },
          select: { link: true },
        });
        for (const n of unreadNotifs) {
          if (!n.link) continue;
          const tid = n.link.replace('/task-board/', '');
          unreadCountMap.set(tid, (unreadCountMap.get(tid) || 0) + 1);
        }
      }
      const withUnread = hydrated.map((t: any) => {
        const notifCount = unreadCountMap.get(t.id) || 0;
        const pendingApprovalCount =
          t.assignerId === ctx.userId
            ? (t.items || []).filter(
                (it: any) =>
                  (it.status === 'REVIEW' || it.status === 'COMPLETED') &&
                  !it.approvedAt
              ).length
            : 0;
        return {
          ...t,
          unreadNotificationCount:
            t.assignerId === ctx.userId
              ? pendingApprovalCount
              : notifCount,
        };
      });
      return res.json({ success: true, data: withUnread });
    } catch (error) {
      console.error('[TaskBoardController.listTasks] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to load Task Board tasks' });
    }
  }

  static async getTask(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const id = String(req.params.id);
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1 AND "workspaceId" = $2`,
        id,
        ctx.workspaceId
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Task not found' });
      }

      const task = rows[0];
      const [hydrated] = await hydrateTasks([task]);
      const isItemAssignee = (hydrated.items || []).some((it: any) => it.assigneeId === ctx.userId);
      if (
        task.assignerId !== ctx.userId &&
        task.assigneeId !== ctx.userId &&
        !isItemAssignee &&
        ctx.role !== 'ADMIN'
      ) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }
      const historyRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${HISTORY_COLS} FROM "TaskBoardHistory" WHERE "taskId" = $1 ORDER BY "createdAt" DESC`,
        id
      );
      const reportRows =
        task.assignerId === ctx.userId
          ? await prisma.$queryRawUnsafe<any[]>(
              `SELECT "id", "taskId", "submitterId", "summary", "attachments", "createdAt"
               FROM "TaskBoardReport" WHERE "taskId" = $1 ORDER BY "createdAt" DESC`,
              id
            )
          : await prisma.$queryRawUnsafe<any[]>(
              `SELECT "id", "taskId", "submitterId", "summary", "attachments", "createdAt"
               FROM "TaskBoardReport" WHERE "taskId" = $1 AND "submitterId" = $2 ORDER BY "createdAt" DESC`,
              id,
              ctx.userId
            );

      const actorIds = Array.from(
        new Set([...historyRows.map((h: any) => h.actorId), ...reportRows.map((r: any) => r.submitterId)].filter(Boolean))
      );
      const actors = actorIds.length
        ? await prisma.user.findMany({
            where: { id: { in: actorIds } },
            select: { id: true, fullName: true, role: true, isSupervisor: true },
          })
        : [];
      const actorMap = new Map(actors.map((a: any) => [a.id, { ...a, name: a.fullName }]));

      // Mark unread notifications for this specific task as read for the viewer
      // (Pending approvals continue to be counted live from TaskBoardItem until Approve/Reassign)
      const marked = await prisma.notification.updateMany({
        where: {
          userId: ctx.userId,
          isRead: false,
          link: `/task-board/${id}`,
        },
        data: { isRead: true },
      });
      if (marked.count > 0) {
        const remaining = await prisma.notification.count({
          where: { userId: ctx.userId, isRead: false },
        });
        SocketService.notifyUser(ctx.userId, 'unread_count', { unreadCount: remaining });
      }

      return res.json({
        success: true,
        data: {
          ...hydrated,
          history: historyRows.map((h: any) => ({
            ...h,
            actor: actorMap.get(h.actorId) || null,
          })),
          reports: reportRows.map((r: any) => ({
            ...r,
            submitter: actorMap.get(r.submitterId) || null,
          })),
        },
      });
    } catch (error) {
      console.error('[TaskBoardController.getTask] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch task details' });
    }
  }

  static async createTask(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const { title, priority, dueAt, assigneeId, items } = req.body || {};

      if (!priority || !VALID_PRIORITIES.includes(priority)) {
        return res.status(400).json({ success: false, error: { message: 'Valid priority is required' } });
      }
      if (!dueAt) {
        return res.status(400).json({ success: false, error: { message: 'Due date and time are required' } });
      }
      const parsedDueAt = new Date(dueAt);
      if (isNaN(parsedDueAt.getTime()) || parsedDueAt.getTime() <= Date.now()) {
        return res.status(400).json({ success: false, error: { message: 'Due date and time must be in the future' } });
      }

      if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ success: false, error: { message: 'At least one checklist item is required' } });
      }

      const cleanItems: Array<{ text: string; remark: string | null; assigneeId: string; dueAt: Date | null; allottedMinutes: number | null }> = [];
      const seenItemTexts = new Set<string>();
      for (const rawItem of items) {
        const rawText = typeof rawItem === 'string' ? rawItem : String(rawItem?.text || '');
        const text = cleanTitleText(rawText);
        const normText = normalizeTitle(text);
        if (normText) {
          if (seenItemTexts.has(normText)) {
            return res.status(400).json({
              success: false,
              error: { message: `Duplicate checklist item "${text}" is not allowed in the same task` },
            });
          }
          seenItemTexts.add(normText);
        }
        const remarkRaw =
          typeof rawItem === 'object' ? rawItem?.remark ?? rawItem?.description : null;
        const remark = typeof remarkRaw === 'string' && remarkRaw.trim() ? remarkRaw.trim() : null;
        const itemAssigneeId =
          typeof rawItem === 'object' && typeof rawItem?.assigneeId === 'string' && rawItem.assigneeId.trim()
            ? rawItem.assigneeId.trim()
            : typeof assigneeId === 'string'
            ? assigneeId.trim()
            : '';
        let itemDueAt: Date | null = null;
        if (typeof rawItem === 'object' && rawItem?.dueAt) {
          const d = new Date(rawItem.dueAt);
          if (!isNaN(d.getTime())) itemDueAt = d;
        }
        const rawAllotted = typeof rawItem === 'object' ? Number(rawItem?.allottedMinutes) : NaN;
        if (Number.isFinite(rawAllotted) && rawAllotted > 525600) {
          return res.status(400).json({ success: false, error: { message: 'Task duration cannot exceed 365 days per item' } });
        }
        if (Number.isFinite(rawAllotted) && rawAllotted > 0 && Math.round(rawAllotted) % 15 !== 0) {
          return res.status(400).json({ success: false, error: { message: 'Invalid hours. Only whole numbers or .25 (15m), .50 (30m), .75 (45m) decimals are allowed.' } });
        }
        const allottedMinutes =
          Number.isFinite(rawAllotted) && rawAllotted > 0 ? Math.min(525600, Math.round(rawAllotted)) : null;

        if (!text) {
          return res.status(400).json({ success: false, error: { message: 'Every checklist item must have text' } });
        }
        if (!itemAssigneeId) {
          return res.status(400).json({ success: false, error: { message: `Please select an assignee for "${text}"` } });
        }
        cleanItems.push({ text, remark, assigneeId: itemAssigneeId, dueAt: itemDueAt, allottedMinutes });
      }

      // Verify all distinct assignees belong to this workspace (and none is Master Admin)
      const uniqueAssigneeIds = Array.from(new Set(cleanItems.map((it) => it.assigneeId)));
      for (const aId of uniqueAssigneeIds) {
        const member = await verifyWorkspaceMember(aId, ctx.workspaceId);
        if (!member) {
          return res.status(400).json({
            success: false,
            error: { message: 'All assignees must be active members of your workspace' },
          });
        }
      }

      const rawTitleStr = typeof title === 'string' ? cleanTitleText(title) : '';
      let canonicalTitleId: string | null = null;
      let storedTitle = '';

      if (rawTitleStr) {
        const normalized = normalizeTitle(rawTitleStr);
        const titleId = crypto.randomUUID();
        await prisma.$executeRawUnsafe(
          `INSERT INTO "TaskBoardTitle" ("id", "workspaceId", "title", "normalizedTitle", "createdById")
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT ("workspaceId", "normalizedTitle") DO NOTHING`,
          titleId,
          ctx.workspaceId,
          rawTitleStr,
          normalized,
          ctx.userId
        );
        const titleRows = await prisma.$queryRawUnsafe<any[]>(
          `SELECT "id", "title" FROM "TaskBoardTitle" WHERE "workspaceId" = $1 AND "normalizedTitle" = $2`,
          ctx.workspaceId,
          normalized
        );
        canonicalTitleId = titleRows[0]?.id || null;
        storedTitle = titleRows[0]?.title || rawTitleStr;
      }

      const displayTitle = resolveTaskDisplayTitle(storedTitle, cleanItems);

      const rawProjectId = typeof req.body?.projectId === 'string' ? req.body.projectId.trim() : '';
      let validProjectId: string | null = null;
      if (rawProjectId) {
        const proj = await prisma.project.findFirst({
          where: {
            id: rawProjectId,
            OR: [
              { creatorId: ctx.workspaceId },
              { ownerId: ctx.workspaceId },
              { creator: { adminId: ctx.workspaceId } },
              { owner: { adminId: ctx.workspaceId } },
            ],
          },
          select: { id: true },
        });
        if (!proj) {
          return res.status(400).json({ success: false, error: { message: 'Selected project not found in your workspace' } });
        }
        validProjectId = proj.id;
      }

      const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
      const effectivePriority = computeTargetAutoPriority(
        priority as PriorityKey,
        parsedDueAt,
        settings
      );

      const primaryAssigneeId = cleanItems[0].assigneeId;
      const taskId = crypto.randomUUID();
      await prisma.$transaction(async (tx) => {
        await assertTaskLimitsInTx(
          tx,
          ctx.workspaceId,
          settings,
          cleanItems.map((it) => ({
            userId: it.assigneeId,
            priority: effectivePriority as PriorityKey,
            addCount: 1,
          }))
        );

        await tx.$executeRawUnsafe(
          `INSERT INTO "TaskBoardTask"
            ("id", "workspaceId", "titleId", "title", "projectId", "priority", "basePriority", "status", "dueAt", "assignerId", "assigneeId")
           VALUES ($1, $2, $3, $4, $5, $6::"TaskBoardPriority", $7::"TaskBoardPriority", 'TO_DO'::"TaskBoardStatus", $8, $9, $10)`,
          taskId,
          ctx.workspaceId,
          canonicalTitleId,
          storedTitle,
          validProjectId,
          effectivePriority,
          priority,
          parsedDueAt,
          ctx.userId,
          primaryAssigneeId
        );

        for (let i = 0; i < cleanItems.length; i++) {
          await tx.$executeRawUnsafe(
            `INSERT INTO "TaskBoardItem"
              ("id", "taskId", "text", "description", "remark", "assigneeId", "dueAt", "allottedMinutes", "status", "isCompleted", "isHighlighted", "position")
             VALUES ($1, $2, $3, $4, $4, $5, $6, $7, 'TO_DO'::"TaskBoardStatus", false, false, $8)`,
            crypto.randomUUID(),
            taskId,
            cleanItems[i].text,
            cleanItems[i].remark,
            cleanItems[i].assigneeId,
            cleanItems[i].dueAt,
            cleanItems[i].allottedMinutes,
            i
          );
        }

        await tx.$executeRawUnsafe(
          `INSERT INTO "TaskBoardHistory" ("id", "taskId", "actorId", "action", "toStatus", "toAssigneeId", "changedItems")
           VALUES ($1, $2, $3, 'CREATED', 'TO_DO', $4, $5::jsonb)`,
          crypto.randomUUID(),
          taskId,
          ctx.userId,
          primaryAssigneeId,
          JSON.stringify({ addedItems: cleanItems })
        );
      });

      // Combine notifications per distinct assignee (never notify creator)
      const actor = await prisma.user.findUnique({ where: { id: ctx.userId }, select: { fullName: true } });
      const actorName = actor?.fullName || 'A teammate';
      const itemsByAssignee = new Map<string, typeof cleanItems>();
      for (const it of cleanItems) {
        const list = itemsByAssignee.get(it.assigneeId) || [];
        list.push(it);
        itemsByAssignee.set(it.assigneeId, list);
      }

      for (const [recipientId, assignedItems] of itemsByAssignee.entries()) {
        const msg =
          assignedItems.length === 1
            ? `${actorName} assigned "${assignedItems[0].text}" in "${displayTitle}" (${effectivePriority}) to you.`
            : `${actorName} assigned ${assignedItems.length} items in "${displayTitle}" (${effectivePriority}) to you.`;
        await sendTaskNotification({
          recipientId,
          actorId: ctx.userId,
          title: 'New Task Assigned',
          message: msg,
          type: NotificationType.TASK_ASSIGNED,
          taskId,
          priority: effectivePriority,
        });
      }

      scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
      SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId });

      const createdRows = await prisma.$queryRawUnsafe<any[]>(`SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1`, taskId);
      const [hydrated] = await hydrateTasks(createdRows);
      return res.status(201).json({ success: true, data: hydrated });
    } catch (error: any) {
      if (error instanceof TaskLimitError) {
        return res.status(error.statusCode).json({ success: false, error: { message: error.message } });
      }
      console.error('[TaskBoardController.createTask] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to create task' });
    }
  }

  private static async syncTaskBoardUserTimers(taskId: string) {
    const items = await prisma.$queryRawUnsafe<any[]>(
      `SELECT "assigneeId", "allottedMinutes", "status"::text AS "status", "isCompleted"
       FROM "TaskBoardItem"
       WHERE "taskId" = $1`,
      taskId
    );

    const byUser = new Map<string, any[]>();
    for (const it of items) {
      if (!it.assigneeId) continue;
      const arr = byUser.get(it.assigneeId) || [];
      arr.push(it);
      byUser.set(it.assigneeId, arr);
    }

    for (const [userId, userItems] of byUser.entries()) {
      const hasStarted = userItems.some(
        (it) => it.status === 'IN_PROGRESS' || it.status === 'COMPLETED' || it.status === 'REVIEW'
      );
      const allCompleted =
        userItems.length > 0 &&
        userItems.every((it) => it.isCompleted || it.status === 'COMPLETED' || it.status === 'REVIEW');

      const existing = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id", "startedAt", "endedAt", "accumulatedSeconds"
         FROM "TaskBoardUserTimer"
         WHERE "taskId" = $1 AND "userId" = $2`,
        taskId,
        userId
      );

      const now = new Date();
      if (existing.length === 0) {
        if (hasStarted) {
          await prisma.$executeRawUnsafe(
            `INSERT INTO "TaskBoardUserTimer"
              ("id", "taskId", "userId", "startedAt", "endedAt", "accumulatedSeconds", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, 0, $4)`,
            crypto.randomUUID(),
            taskId,
            userId,
            now,
            allCompleted ? now : null
          );
        }
      } else {
        const timer = existing[0];
        if (timer.startedAt && !timer.endedAt) {
          if (allCompleted) {
            const elapsed = Math.max(0, Math.floor((now.getTime() - new Date(timer.startedAt).getTime()) / 1000));
            await prisma.$executeRawUnsafe(
              `UPDATE "TaskBoardUserTimer"
               SET "accumulatedSeconds" = COALESCE("accumulatedSeconds", 0) + $1,
                   "endedAt" = $2,
                   "updatedAt" = $2
               WHERE "id" = $3`,
              elapsed,
              now,
              timer.id
            );
          }
        } else if (!allCompleted && userItems.some((it) => it.status === 'IN_PROGRESS')) {
          await prisma.$executeRawUnsafe(
            `UPDATE "TaskBoardUserTimer"
             SET "startedAt" = $1,
                 "endedAt" = NULL,
                 "updatedAt" = $1
             WHERE "id" = $2`,
            now,
            timer.id
          );
        }
      }
    }
  }

  static async updateTask(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const id = String(req.params.id);
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1 AND "workspaceId" = $2`,
        id,
        ctx.workspaceId
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Task not found' });
      }
      const task = rows[0];
      const currentItems = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${ITEM_COLS} FROM "TaskBoardItem" WHERE "taskId" = $1 ORDER BY "position" ASC, "createdAt" ASC`,
        id
      );

      const isAssigner = task.assignerId === ctx.userId;
      const isAssignee = task.assigneeId === ctx.userId;
      const isItemAssignee = currentItems.some((it: any) => it.assigneeId === ctx.userId);
      const isAdminDelete =
        ctx.role === 'ADMIN' &&
        Boolean(req.body?.deleteItemId) &&
        Object.keys(req.body || {}).length === 1;
      const isAdminPriority =
        ctx.role === 'ADMIN' &&
        req.body?.priority !== undefined &&
        Object.keys(req.body || {}).length === 1;

      if (!isAssigner && !isAssignee && !isItemAssignee && !isAdminDelete && !isAdminPriority) {
        return res.status(403).json({ success: false, error: { message: 'Only the assigner or item assignee can modify this task' } });
      }

      const effectiveTaskStatus = computeTaskStatusFromItems(currentItems, task.assignerId);
      const allApproved = currentItems.length > 0 && currentItems.every((it: any) => Boolean(it.approvedAt));
      if (new Date(task.dueAt).getTime() <= Date.now() && effectiveTaskStatus === 'COMPLETED' && allApproved) {
        return res.status(403).json({
          success: false,
          error: { message: 'This completed and approved task is past its due date and is now view-only' },
        });
      }

      const body = req.body || {};
      const action: string | undefined = body.action;
      const actor = await prisma.user.findUnique({ where: { id: ctx.userId }, select: { fullName: true } });
      const actorName = actor?.fullName || 'A teammate';

      let nextStatus: TaskBoardStatus = task.status;
      let nextTitle: string = resolveTaskDisplayTitle(task.title, currentItems);
      let nextTitleId: string = task.titleId;
      let nextPriority: TaskBoardPriority = task.priority;
      let nextDueAt: Date = new Date(task.dueAt);
      let nextAssigneeId: string = task.assigneeId;
      let nextReassignCount: number = task.reassignCount;
      let nextLastReassignNote: string | null = task.lastReassignNote;
      let nextManualStatusSetById: string | null = task.manualStatusSetById;

      const changedSummary: any = {};
      let historyAction = 'UPDATED';
      let historyNote: string | null = null;
      let notifTitle = 'Task Updated';
      let notifMessage = `${actorName} updated "${task.title}".`;
      let notifType: NotificationType = NotificationType.TASK_STATUS_CHANGED;

      let itemMutated = false;
      let directRecipientId: string | null = null;
      let skipNotification = false;
      let reassignedFromTo: { from: string; to: string; itemText: string } | null = null;
      let forwardedInfo: { toId: string; toName: string; itemText: string; reason: string } | null = null;

      // 0. Per-item workflow actions (START / MARK_COMPLETE / APPROVE / REASSIGN)
      if (body.itemAction?.itemId && body.itemAction?.action) {
        const target = currentItems.find((it: any) => it.id === body.itemAction.itemId);
        if (!target) {
          return res.status(404).json({ success: false, error: { message: 'Checklist item not found' } });
        }
        const iAct = String(body.itemAction.action);
        const isTargetAssignee = target.assigneeId === ctx.userId || (!target.assigneeId && isAssignee);

        if (iAct === 'START') {
          if (!isTargetAssignee) {
            return res.status(403).json({ success: false, error: { message: 'Only this item’s assignee can start it' } });
          }
          await prisma.$executeRawUnsafe(
            `UPDATE "TaskBoardItem" SET "status" = 'IN_PROGRESS'::"TaskBoardStatus", "isCompleted" = false, "updatedAt" = NOW() WHERE "id" = $1`,
            target.id
          );
          itemMutated = true;
          historyAction = 'ITEM_STARTED';
          notifTitle = 'Checklist Item Started';
          notifMessage = `${actorName} started "${target.text}" in "${nextTitle}".`;
        } else if (iAct === 'MARK_COMPLETE') {
          if (!isTargetAssignee) {
            return res.status(403).json({ success: false, error: { message: 'Only this item’s assignee can mark it complete' } });
          }
          await prisma.$executeRawUnsafe(
            `UPDATE "TaskBoardItem" SET "status" = 'COMPLETED'::"TaskBoardStatus", "isCompleted" = true, "isHighlighted" = false, "completedAt" = COALESCE("completedAt", NOW()), "approvedAt" = COALESCE("approvedAt", NOW()), "updatedAt" = NOW() WHERE "id" = $1`,
            target.id
          );
          itemMutated = true;
          historyAction = 'ITEM_MARKED_COMPLETE';
          notifTitle = 'Item Marked Complete';
          notifMessage = `${actorName} marked "${target.text}" in "${nextTitle}" as completed.`;
        } else if (iAct === 'APPROVE') {
          if (!isAssigner) {
            return res.status(403).json({ success: false, error: { message: 'Only the creator can approve items' } });
          }
          await prisma.$executeRawUnsafe(
            `UPDATE "TaskBoardItem" SET "status" = 'COMPLETED'::"TaskBoardStatus", "isCompleted" = true, "isHighlighted" = false, "completedAt" = COALESCE("completedAt", NOW()), "approvedAt" = COALESCE("approvedAt", NOW()), "updatedAt" = NOW() WHERE "id" = $1`,
            target.id
          );
          itemMutated = true;
          directRecipientId = target.assigneeId || nextAssigneeId;
          historyAction = 'ITEM_APPROVED';
          notifTitle = 'Item Approved';
          notifMessage = `${actorName} approved "${target.text}" in "${nextTitle}".`;
        } else if (iAct === 'REASSIGN') {
          if (!isAssigner) {
            return res.status(403).json({ success: false, error: { message: 'Only the creator can reassign items' } });
          }
          if (!target.isCompleted) {
            return res.status(400).json({ success: false, error: { message: 'Only ticked checklist items can be reassigned' } });
          }
          const note = typeof body.itemAction.note === 'string' ? body.itemAction.note.trim() : '';
          if (!note) {
            return res.status(400).json({ success: false, error: { message: 'Please provide a note explaining why this item is reassigned' } });
          }
          if (body.itemAction.dueAt) {
            const candidate = new Date(body.itemAction.dueAt);
            if (isNaN(candidate.getTime()) || candidate.getTime() <= Date.now()) {
              return res.status(400).json({ success: false, error: { message: 'New due date and time must be in the future' } });
            }
            nextDueAt = candidate;
          } else if (nextDueAt.getTime() <= Date.now()) {
            return res.status(400).json({
              success: false,
              error: { message: 'Due date has passed. Please provide a new future due date and time.' },
            });
          }

          let itemNextAssignee = target.assigneeId || nextAssigneeId;
          const oldItemAssignee = itemNextAssignee;
          if (body.itemAction.assigneeId && body.itemAction.assigneeId !== itemNextAssignee) {
            const member = await verifyWorkspaceMember(body.itemAction.assigneeId, ctx.workspaceId);
            if (!member) {
              return res.status(400).json({ success: false, error: { message: 'Assignee must belong to your workspace' } });
            }
            reassignedFromTo = { from: itemNextAssignee, to: body.itemAction.assigneeId, itemText: target.text };
            itemNextAssignee = body.itemAction.assigneeId;
          }

          const wasFinalizedApproved = target.status === 'COMPLETED' && Boolean(target.approvedAt);
          if (wasFinalizedApproved || itemNextAssignee !== oldItemAssignee) {
            const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
            await prisma.$transaction(async (tx) => {
              await assertTaskLimitsInTx(tx, ctx.workspaceId, settings, [
                { userId: itemNextAssignee, priority: nextPriority as PriorityKey, addCount: 1 },
              ]);
            });
          }

          await prisma.$executeRawUnsafe(
            `UPDATE "TaskBoardItem"
             SET "status" = 'REASSIGNED'::"TaskBoardStatus",
                 "isCompleted" = false,
                 "isHighlighted" = true,
                 "completedAt" = NULL,
                 "approvedAt" = NULL,
                 "reassignNote" = $1,
                 "assigneeId" = $2,
                 "updatedAt" = NOW()
             WHERE "id" = $3`,
            note,
            itemNextAssignee,
            target.id
          );
          itemMutated = true;
          nextReassignCount += 1;
          nextLastReassignNote = note;
          directRecipientId = itemNextAssignee;
          historyAction = 'REASSIGNED';
          historyNote = note;
          changedSummary.unticked = [target.text];
          notifType = NotificationType.TASK_REASSIGNED;
          notifTitle = 'Item Reassigned';
          notifMessage = `${actorName} reassigned "${target.text}" in "${nextTitle}": ${note}`;
        } else if (iAct === 'FORWARD') {
          if (!isTargetAssignee && !isAssigner && ctx.role !== 'ADMIN') {
            return res.status(403).json({ success: false, error: { message: 'Only this item’s assignee, assigner, or admin can forward it' } });
          }
          if (target.status !== 'TO_DO') {
            return res.status(400).json({ success: false, error: { message: 'Started or completed items cannot be forwarded' } });
          }
          const toUserId = typeof body.itemAction.assigneeId === 'string' ? body.itemAction.assigneeId.trim() : '';
          const reason = typeof (body.itemAction.reason ?? body.itemAction.note) === 'string'
            ? String(body.itemAction.reason ?? body.itemAction.note).trim()
            : '';
          if (!toUserId) {
            return res.status(400).json({ success: false, error: { message: 'Please select a teammate to forward to' } });
          }
          if (!reason) {
            return res.status(400).json({ success: false, error: { message: 'Please provide a reason for forwarding' } });
          }
          if (toUserId === ctx.userId) {
            return res.status(400).json({ success: false, error: { message: 'You cannot forward an item to yourself' } });
          }
          if (toUserId === task.assignerId) {
            return res.status(400).json({ success: false, error: { message: 'Cannot forward back to the original assigner' } });
          }
          const targetMember = await verifyWorkspaceMember(toUserId, ctx.workspaceId);
          if (!targetMember) {
            return res.status(400).json({ success: false, error: { message: 'Target teammate must belong to your workspace' } });
          }

          const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
          await prisma.$transaction(async (tx) => {
            await assertTaskLimitsInTx(tx, ctx.workspaceId, settings, [
              { userId: targetMember.id, priority: nextPriority as PriorityKey, addCount: 1 },
            ]);
          });

          const existingHistory = Array.isArray(target.forwardHistory) ? target.forwardHistory : [];
          const nextForwardHistory = [
            ...existingHistory,
            {
              fromId: ctx.userId,
              fromName: actorName,
              toId: targetMember.id,
              toName: targetMember.fullName,
              reason,
              at: new Date().toISOString(),
            },
          ];

          // Freeze forwarder's running timer so their elapsed time is preserved
          const forwarderTimers = await prisma.$queryRawUnsafe<any[]>(
            `SELECT "id", "startedAt", "endedAt"
             FROM "TaskBoardUserTimer"
             WHERE "taskId" = $1 AND "userId" = $2`,
            id,
            ctx.userId
          );
          if (forwarderTimers.length > 0 && forwarderTimers[0].startedAt && !forwarderTimers[0].endedAt) {
            const now = new Date();
            const elapsed = Math.max(
              0,
              Math.floor((now.getTime() - new Date(forwarderTimers[0].startedAt).getTime()) / 1000)
            );
            await prisma.$executeRawUnsafe(
              `UPDATE "TaskBoardUserTimer"
               SET "accumulatedSeconds" = COALESCE("accumulatedSeconds", 0) + $1,
                   "endedAt" = $2,
                   "updatedAt" = $2
               WHERE "id" = $3`,
              elapsed,
              now,
              forwarderTimers[0].id
            );
          }

          await prisma.$executeRawUnsafe(
            `UPDATE "TaskBoardItem"
             SET "assigneeId" = $1,
                 "forwardHistory" = $2::jsonb,
                 "status" = 'TO_DO'::"TaskBoardStatus",
                 "isCompleted" = false,
                 "completedAt" = NULL,
                 "approvedAt" = NULL,
                 "updatedAt" = NOW()
             WHERE "id" = $3`,
            targetMember.id,
            JSON.stringify(nextForwardHistory),
            target.id
          );

          itemMutated = true;
          if (nextAssigneeId === ctx.userId) {
            nextAssigneeId = targetMember.id;
          }
          historyAction = 'ITEM_FORWARDED';
          historyNote = reason;
          changedSummary.forwarded = {
            text: target.text,
            from: actorName,
            to: targetMember.fullName,
            reason,
          };
          forwardedInfo = {
            toId: targetMember.id,
            toName: targetMember.fullName,
            itemText: target.text,
            reason,
          };
        }
      }

      // 1. Handle explicit whole-task workflow actions
      if (action === 'START') {
        if (!isAssignee && !isItemAssignee) {
          return res.status(403).json({ success: false, error: { message: 'Only an assignee can start this task' } });
        }
        await prisma.$executeRawUnsafe(
          `UPDATE "TaskBoardItem"
           SET "status" = 'IN_PROGRESS'::"TaskBoardStatus", "updatedAt" = NOW()
           WHERE "taskId" = $1 AND ("assigneeId" = $2 OR "assigneeId" IS NULL) AND "status" IN ('TO_DO'::"TaskBoardStatus", 'REASSIGNED'::"TaskBoardStatus")`,
          id,
          ctx.userId
        );
        itemMutated = true;
        if (isAssigner) skipNotification = true;
        nextManualStatusSetById = null;
        historyAction = 'STARTED';
        notifTitle = 'Task Started';
        notifMessage = `${actorName} started "${task.title}".`;
      } else if (action === 'MARK_COMPLETE') {
        if (!isAssignee && !isItemAssignee) {
          return res.status(403).json({ success: false, error: { message: 'Only an assignee can mark complete' } });
        }
        const myItems = currentItems.filter((it: any) => it.assigneeId === ctx.userId || (!it.assigneeId && isAssignee));
        const allMyDone = myItems.length === 0 || myItems.every((it: any) => it.isCompleted);
        if (!allMyDone) {
          return res.status(400).json({ success: false, error: { message: 'Complete all your checklist items before marking for review' } });
        }
        await prisma.$executeRawUnsafe(
          `UPDATE "TaskBoardItem"
           SET "status" = 'COMPLETED'::"TaskBoardStatus", "isCompleted" = true, "isHighlighted" = false, "completedAt" = COALESCE("completedAt", NOW()), "updatedAt" = NOW()
           WHERE "taskId" = $1 AND ("assigneeId" = $2 OR "assigneeId" IS NULL)`,
          id,
          ctx.userId
        );
        itemMutated = true;
        if (isAssigner) skipNotification = true;
        nextManualStatusSetById = null;
        historyAction = 'MARKED_COMPLETE';
        notifTitle = 'Items Marked Complete';
        notifMessage = `${actorName} completed their items in "${task.title}".`;
      } else if (action === 'APPROVE') {
        if (!isAssigner) {
          return res.status(403).json({ success: false, error: { message: 'Only the assigner can approve this task' } });
        }
        const allItemsCompleted = currentItems.length > 0 && currentItems.every((it: any) => it.isCompleted);
        if (!allItemsCompleted) {
          return res.status(400).json({
            success: false,
            error: { message: 'All checklist items must be ticked before approving the task as Completed' },
          });
        }
        await prisma.$executeRawUnsafe(
          `UPDATE "TaskBoardItem"
           SET "status" = 'COMPLETED'::"TaskBoardStatus", "isCompleted" = true, "isHighlighted" = false, "completedAt" = COALESCE("completedAt", NOW()), "approvedAt" = COALESCE("approvedAt", NOW()), "updatedAt" = NOW()
           WHERE "taskId" = $1`,
          id
        );
        itemMutated = true;
        nextManualStatusSetById = null;
        historyAction = 'APPROVED';
        notifTitle = 'Task Approved';
        notifMessage = `${actorName} approved "${task.title}" as Completed.`;
      } else if (action === 'REASSIGN') {
        if (!isAssigner) {
          return res.status(403).json({ success: false, message: 'Only the assigner can reassign this task' });
        }
        if (task.status !== 'REVIEW' && task.status !== 'COMPLETED') {
          return res.status(400).json({ success: false, message: 'Only tasks in Review or Completed can be reassigned' });
        }
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        const untickItemIds: string[] = Array.isArray(body.untickItemIds) ? body.untickItemIds : [];
        const newItemsToAdd: string[] = Array.isArray(body.newItems)
          ? body.newItems.map((s: any) => (typeof s === 'string' ? s : s?.text || '').trim()).filter(Boolean)
          : [];

        if (!note && newItemsToAdd.length === 0) {
          return res.status(400).json({ success: false, message: 'Please provide a note explaining the mistake or add new items' });
        }
        if (untickItemIds.length > 0 && !note) {
          return res.status(400).json({ success: false, message: 'A note is required when unticking mistake items' });
        }

        // Due date check: if past due and no new future dueAt provided, reject
        if (body.dueAt) {
          const candidate = new Date(body.dueAt);
          if (isNaN(candidate.getTime()) || candidate.getTime() <= Date.now()) {
            return res.status(400).json({ success: false, message: 'New due date and time must be in the future' });
          }
          nextDueAt = candidate;
        } else if (nextDueAt.getTime() <= Date.now()) {
          return res.status(400).json({
            success: false,
            message: 'Due date has passed. Please provide a new future due date and time to reassign.',
          });
        }

        if (body.assigneeId && body.assigneeId !== task.assigneeId) {
          const candidateAssignee = await verifyWorkspaceMember(body.assigneeId, ctx.workspaceId);
          if (!candidateAssignee) {
            return res.status(400).json({ success: false, message: 'Selected assignee does not belong to your workspace' });
          }
          nextAssigneeId = body.assigneeId;
        }

        const untickedTexts: string[] = [];
        for (const itemId of untickItemIds) {
          const found = currentItems.find((it: any) => it.id === itemId);
          if (found) {
            untickedTexts.push(found.text);
            await prisma.$executeRawUnsafe(
              `UPDATE "TaskBoardItem" SET "isCompleted" = false, "isHighlighted" = true, "completedAt" = NULL, "updatedAt" = NOW() WHERE "id" = $1`,
              itemId
            );
          }
        }

        let nextPos = currentItems.length;
        for (const text of newItemsToAdd) {
          await prisma.$executeRawUnsafe(
            `INSERT INTO "TaskBoardItem" ("id", "taskId", "text", "isCompleted", "isHighlighted", "position")
             VALUES ($1, $2, $3, false, true, $4)`,
            crypto.randomUUID(),
            id,
            text,
            nextPos++
          );
        }

        nextStatus = 'REASSIGNED';
        nextReassignCount += 1;
        nextLastReassignNote = note || `Added ${newItemsToAdd.length} new item(s)`;
        nextManualStatusSetById = null;
        historyAction = 'REASSIGNED';
        historyNote = nextLastReassignNote;
        changedSummary.unticked = untickedTexts;
        changedSummary.added = newItemsToAdd;
        notifType = NotificationType.TASK_REASSIGNED;
        notifTitle = 'Task Reassigned';
        notifMessage = `${actorName} reassigned "${task.title}": ${nextLastReassignNote}`;
      }

      // 2. Handle field edits (title, priority, dueAt, assigneeId) - assigner only
      if (action !== 'REASSIGN') {
        if (body.title !== undefined && body.title !== task.title) {
          if (!isAssigner) return res.status(403).json({ success: false, message: 'Only assigner can edit title' });
          const cleaned = cleanTitleText(String(body.title));
          const normalized = normalizeTitle(cleaned);
          if (!cleaned) return res.status(400).json({ success: false, message: 'Title cannot be empty' });

          await prisma.$executeRawUnsafe(
            `INSERT INTO "TaskBoardTitle" ("id", "workspaceId", "title", "normalizedTitle", "createdById")
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT ("workspaceId", "normalizedTitle") DO NOTHING`,
            crypto.randomUUID(),
            ctx.workspaceId,
            cleaned,
            normalized,
            ctx.userId
          );
          const tRows = await prisma.$queryRawUnsafe<any[]>(
            `SELECT "id", "title" FROM "TaskBoardTitle" WHERE "workspaceId" = $1 AND "normalizedTitle" = $2`,
            ctx.workspaceId,
            normalized
          );
          nextTitle = tRows[0].title;
          nextTitleId = tRows[0].id;
          changedSummary.title = nextTitle;
        }

        if (body.priority !== undefined && body.priority !== task.priority) {
          if (!isAssigner && ctx.role !== 'ADMIN') return res.status(403).json({ success: false, message: 'Only assigner or admin can edit priority' });
          if (!VALID_PRIORITIES.includes(body.priority)) {
            return res.status(400).json({ success: false, message: 'Invalid priority' });
          }
          if (await isTaskPriorityLocked(id)) {
            return res.status(400).json({
              success: false,
              error: { message: 'Priority is locked once a task has started and cannot be changed.' },
            });
          }
          const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
          const unfinishedAssignees = currentItems
            .filter((it: any) => !(it.status === 'COMPLETED' && it.approvedAt))
            .map((it: any) => ({
              userId: it.assigneeId || nextAssigneeId,
              priority: body.priority as PriorityKey,
              addCount: 1,
            }));
          await prisma.$transaction(async (tx) => {
            await assertTaskLimitsInTx(tx, ctx.workspaceId, settings, unfinishedAssignees);
          });
          nextPriority = body.priority;
          changedSummary.priority = nextPriority;
        }

        if (body.dueAt !== undefined) {
          const candidate = new Date(body.dueAt);
          if (isNaN(candidate.getTime())) {
            return res.status(400).json({ success: false, message: 'Invalid due date' });
          }
          if (candidate.getTime() !== nextDueAt.getTime()) {
            if (!isAssigner) return res.status(403).json({ success: false, message: 'Only assigner can edit due date' });
            if (candidate.getTime() <= Date.now()) {
              return res.status(400).json({ success: false, message: 'Due date and time must be in the future' });
            }
            nextDueAt = candidate;
            changedSummary.dueAt = candidate.toISOString();
          }
        }

        if (body.assigneeId !== undefined && body.assigneeId !== task.assigneeId) {
          if (!isAssigner) return res.status(403).json({ success: false, message: 'Only assigner can change assignee' });
          const member = await verifyWorkspaceMember(body.assigneeId, ctx.workspaceId);
          if (!member) {
            return res.status(400).json({ success: false, message: 'Assignee must belong to your workspace' });
          }
          nextAssigneeId = body.assigneeId;
          changedSummary.assigneeChanged = true;
        }
      }

      // 3. Handle checklist item operations (add/edit/delete/toggle)
      if (body.toggleItemId) {
        const target = currentItems.find((it: any) => it.id === body.toggleItemId);
        if (!target) return res.status(404).json({ success: false, error: { message: 'Checklist item not found' } });
        const canTickItem = target.assigneeId === ctx.userId || (!target.assigneeId && isAssignee);
        if (!canTickItem) {
          return res.status(403).json({ success: false, error: { message: 'Only this item’s assignee can tick or untick it' } });
        }
        if ((target.status || 'TO_DO') === 'TO_DO' && !target.isCompleted) {
          return res.status(400).json({ success: false, error: { message: 'Please click Start before checking off this item' } });
        }
        if (target.status === 'COMPLETED') {
          return res.status(400).json({ success: false, error: { message: 'Completed items are locked and cannot be edited' } });
        }
        const nextDone = !target.isCompleted;
        const nextItemStatus =
          nextDone && (target.status === 'TO_DO' || target.status === 'REASSIGNED')
            ? 'IN_PROGRESS'
            : !nextDone && target.status === 'REVIEW'
            ? 'IN_PROGRESS'
            : target.status || 'IN_PROGRESS';

        await prisma.$executeRawUnsafe(
          `UPDATE "TaskBoardItem"
           SET "isCompleted" = $1,
               "status" = $2::"TaskBoardStatus",
               "isHighlighted" = CASE WHEN $1 = true THEN false ELSE "isHighlighted" END,
               "completedAt" = CASE WHEN $1 = true THEN NOW() ELSE NULL END,
               "updatedAt" = NOW()
           WHERE "id" = $3`,
          nextDone,
          nextItemStatus,
          target.id
        );

        itemMutated = true;
        if (isAssigner) {
          if (!target.assigneeId || target.assigneeId === ctx.userId) {
            skipNotification = true;
          } else {
            directRecipientId = target.assigneeId;
          }
        }
        changedSummary.toggled = { text: target.text, completed: nextDone };
        historyAction = nextDone ? 'ITEM_TICKED' : 'ITEM_UNTICKED';
        notifTitle = nextDone ? 'Task Item Completed' : 'Task Item Unticked';
        notifMessage = `${actorName} ${nextDone ? 'completed' : 'unticked'} "${target.text}" in "${nextTitle}".`;
      }

      if (body.addItem) {
        if (!isAssigner) {
          return res.status(403).json({ success: false, error: { message: 'Only the task creator can add items' } });
        }
        const text =
          typeof body.addItem === 'string'
            ? body.addItem.trim()
            : typeof body.addItem?.text === 'string'
            ? body.addItem.text.trim()
            : '';
        const remarkRaw =
          typeof body.addItem === 'object'
            ? body.addItem?.remark ?? body.addItem?.description
            : body.addItemDescription;
        const remark = typeof remarkRaw === 'string' && remarkRaw.trim() ? remarkRaw.trim() : null;
        const itemAssigneeId =
          typeof body.addItem === 'object' && typeof body.addItem?.assigneeId === 'string' && body.addItem.assigneeId.trim()
            ? body.addItem.assigneeId.trim()
            : nextAssigneeId;

        const member = await verifyWorkspaceMember(itemAssigneeId, ctx.workspaceId);
        if (!member) {
          return res.status(400).json({ success: false, error: { message: 'Item assignee must belong to your workspace' } });
        }

        let itemDueAt: Date | null = null;
        if (typeof body.addItem === 'object' && body.addItem?.dueAt) {
          const d = new Date(body.addItem.dueAt);
          if (!isNaN(d.getTime())) itemDueAt = d;
        }
        const rawAddAllotted = typeof body.addItem === 'object' ? Number(body.addItem?.allottedMinutes) : NaN;
        if (Number.isFinite(rawAddAllotted) && rawAddAllotted > 525600) {
          return res.status(400).json({ success: false, error: { message: 'Task duration cannot exceed 365 days per item' } });
        }
        if (Number.isFinite(rawAddAllotted) && rawAddAllotted > 0 && Math.round(rawAddAllotted) % 15 !== 0) {
          return res.status(400).json({ success: false, error: { message: 'Invalid hours. Only whole numbers or .25 (15m), .50 (30m), .75 (45m) decimals are allowed.' } });
        }
        const itemAllottedMinutes =
          Number.isFinite(rawAddAllotted) && rawAddAllotted > 0 ? Math.min(525600, Math.round(rawAddAllotted)) : null;

        if (text) {
          const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
          await prisma.$transaction(async (tx) => {
            await assertTaskLimitsInTx(tx, ctx.workspaceId, settings, [
              { userId: itemAssigneeId, priority: nextPriority as PriorityKey, addCount: 1 },
            ]);
          });
          const isFinishedTask = task.status === 'REVIEW' || task.status === 'COMPLETED';
          const initialItemStatus = isFinishedTask ? 'REASSIGNED' : 'TO_DO';
          await prisma.$executeRawUnsafe(
            `INSERT INTO "TaskBoardItem"
              ("id", "taskId", "text", "description", "remark", "assigneeId", "dueAt", "allottedMinutes", "status", "isCompleted", "isHighlighted", "position")
             VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8::"TaskBoardStatus", false, $9, $10)`,
            crypto.randomUUID(),
            id,
            text,
            remark,
            itemAssigneeId,
            itemDueAt,
            itemAllottedMinutes,
            initialItemStatus,
            isFinishedTask,
            currentItems.length
          );
          itemMutated = true;
          directRecipientId = itemAssigneeId;
          changedSummary.addedItem = text;
          if (isFinishedTask) {
            nextReassignCount += 1;
            nextLastReassignNote = body.note?.trim() || `New work added: ${text}`;
            historyAction = 'REASSIGNED';
            historyNote = nextLastReassignNote;
            notifType = NotificationType.TASK_REASSIGNED;
            notifTitle = 'Task Reassigned';
            notifMessage = `${actorName} added "${text}" to "${nextTitle}" (Reassigned).`;
          } else {
            historyAction = 'ITEM_ADDED';
            notifTitle = 'Task Item Added';
            notifMessage = `${actorName} added "${text}" to "${nextTitle}".`;
          }
        }
      }

      if (body.editItem?.id && typeof body.editItem?.text === 'string' && body.editItem.text.trim()) {
        if (!isAssigner) {
          return res.status(403).json({ success: false, error: { message: 'Only the task creator can edit items' } });
        }
        const target = currentItems.find((it: any) => it.id === body.editItem.id);
        if (!target) return res.status(404).json({ success: false, error: { message: 'Checklist item not found' } });
        const rawRemark = body.editItem.remark !== undefined ? body.editItem.remark : body.editItem.description;
        const nextDesc =
          rawRemark !== undefined
            ? typeof rawRemark === 'string' && rawRemark.trim()
              ? rawRemark.trim()
              : null
            : target.remark ?? target.description;

        let nextItemAssignee = target.assigneeId || nextAssigneeId;
        if (body.editItem.assigneeId && body.editItem.assigneeId !== nextItemAssignee) {
          const member = await verifyWorkspaceMember(body.editItem.assigneeId, ctx.workspaceId);
          if (!member) {
            return res.status(400).json({ success: false, error: { message: 'Assignee must belong to your workspace' } });
          }
          if (!(target.status === 'COMPLETED' && target.approvedAt)) {
            const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
            await prisma.$transaction(async (tx) => {
              await assertTaskLimitsInTx(tx, ctx.workspaceId, settings, [
                { userId: body.editItem.assigneeId, priority: nextPriority as PriorityKey, addCount: 1 },
              ]);
            });
          }
          reassignedFromTo = { from: nextItemAssignee, to: body.editItem.assigneeId, itemText: body.editItem.text.trim() };
          nextItemAssignee = body.editItem.assigneeId;
        }

        await prisma.$executeRawUnsafe(
          `UPDATE "TaskBoardItem"
           SET "text" = $1, "description" = $2, "remark" = $2, "assigneeId" = $3, "updatedAt" = NOW()
           WHERE "id" = $4`,
          body.editItem.text.trim(),
          nextDesc,
          nextItemAssignee,
          target.id
        );
        itemMutated = true;
        directRecipientId = nextItemAssignee;
        changedSummary.editedItem = { from: target.text, to: body.editItem.text.trim() };
        historyAction = 'ITEM_EDITED';
        notifTitle = 'Task Item Edited';
        notifMessage = `${actorName} updated "${body.editItem.text.trim()}" in "${nextTitle}".`;
      }

      if (body.deleteItemId) {
        if (!isAssigner && ctx.role !== 'ADMIN') return res.status(403).json({ success: false, error: { message: 'Only assigner or admin can delete items' } });
        const target = currentItems.find((it: any) => it.id === body.deleteItemId);
        if (target) {
          await prisma.$executeRawUnsafe(`DELETE FROM "TaskBoardItem" WHERE "id" = $1`, target.id);
          const remainingItems = currentItems.filter((it: any) => it.id !== target.id);
          if (remainingItems.length === 0) {
            await prisma.$executeRawUnsafe(`DELETE FROM "TaskBoardTask" WHERE "id" = $1`, id);
            await prisma.notification.deleteMany({
              where: { link: `/task-board/${id}` },
            });
            scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
            SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId: id, deleted: true });
            return res.json({ success: true, message: 'Task deleted', data: { deleted: true } });
          }
          await prisma.notification.deleteMany({
            where: {
              link: `/task-board/${id}`,
              message: { contains: `"${target.text}"` },
            },
          });
          itemMutated = true;
          directRecipientId = target.assigneeId || nextAssigneeId;
          changedSummary.deletedItem = target.text;
          historyAction = 'ITEM_DELETED';
          notifTitle = 'Task Item Removed';
          notifMessage = `${actorName} removed "${target.text}" from "${nextTitle}".`;
        }
      }

      // Recompute parent Task status from item statuses whenever items changed
      if (itemMutated && !body.status) {
        const refreshedItems = await prisma.$queryRawUnsafe<any[]>(
          `SELECT ${ITEM_COLS} FROM "TaskBoardItem" WHERE "taskId" = $1`,
          id
        );
        nextStatus = computeTaskStatusFromItems(refreshedItems, task.assignerId);
        nextManualStatusSetById = null;
      }

      // 4. Manual status dropdown override
      if (body.status && body.status !== task.status && !action && !body.itemAction) {
        if (!VALID_STATUSES.includes(body.status)) {
          return res.status(400).json({ success: false, error: { message: 'Invalid status' } });
        }
        if (!isAssigner) {
          return res.status(403).json({
            success: false,
            error: { message: 'Only the assigner can change task status manually' },
          });
        }
        const allTicked = currentItems.length > 0 && currentItems.every((it: any) => it.isCompleted);
        if (!allTicked) {
          return res.status(400).json({
            success: false,
            error: { message: 'All checklist items must be ticked before changing task status manually' },
          });
        }
        nextStatus = body.status;
        nextManualStatusSetById = ctx.userId;
        historyAction = 'STATUS_CHANGED';
        notifTitle = 'Task Status Updated';
        notifMessage = `${actorName} changed "${nextTitle}" status to ${nextStatus.replace('_', ' ')}.`;
      }

      // 5. Assigner updating task hours (allottedMinutes) from Task Settings
      if (body.allottedMinutes !== undefined) {
        if (!isAssigner) {
          return res.status(403).json({
            success: false,
            error: { message: 'Only the assigner can update task hours' },
          });
        }
        let nextAllottedMinutes: number | null = null;
        if (body.allottedMinutes !== null && body.allottedMinutes !== '') {
          const rawAllotted = Number(body.allottedMinutes);
          if (!Number.isFinite(rawAllotted) || rawAllotted < 0) {
            return res.status(400).json({
              success: false,
              error: { message: 'Task hours must be a valid positive number' },
            });
          }
          if (rawAllotted > 525600) {
            return res.status(400).json({
              success: false,
              error: { message: 'Task duration cannot exceed 365 days' },
            });
          }
          nextAllottedMinutes = rawAllotted > 0 ? Math.round(rawAllotted) : null;
        }
        await prisma.$executeRawUnsafe(
          `UPDATE "TaskBoardItem"
           SET "allottedMinutes" = $1, "updatedAt" = NOW()
           WHERE "taskId" = $2`,
          nextAllottedMinutes,
          id
        );
        changedSummary.allottedMinutes = nextAllottedMinutes;
      }

      // Persist TaskBoardTask update
      await prisma.$executeRawUnsafe(
        `UPDATE "TaskBoardTask"
         SET "titleId" = $1,
             "title" = $2,
             "priority" = $3::"TaskBoardPriority",
             "basePriority" = CASE WHEN $11::boolean THEN $3::"TaskBoardPriority" ELSE COALESCE("basePriority", $3::"TaskBoardPriority") END,
             "status" = $4::"TaskBoardStatus",
             "dueAt" = $5,
             "assigneeId" = $6,
             "reassignCount" = $7,
             "lastReassignNote" = $8,
             "manualStatusSetById" = $9,
             "updatedAt" = NOW()
         WHERE "id" = $10`,
        nextTitleId,
        nextTitle,
        nextPriority,
        nextStatus,
        nextDueAt,
        nextAssigneeId,
        nextReassignCount,
        nextLastReassignNote,
        nextManualStatusSetById,
        id,
        Boolean(changedSummary.priority)
      );

      await TaskBoardController.syncTaskBoardUserTimers(id);

      // If reassigned on same dueAt, clear prior non-overdue reminder logs so reminders restart cleanly
      if (nextStatus === 'REASSIGNED' && task.status !== 'REASSIGNED') {
        await prisma.$executeRawUnsafe(
          `DELETE FROM "TaskBoardReminderLog" WHERE "taskId" = $1 AND "assigneeId" = $2`,
          id,
          nextAssigneeId
        );
      }

      // When the assigner responds with Approve or Reassign, clear unread notifications for this task
      if (
        action === 'APPROVE' ||
        body.itemAction?.action === 'APPROVE' ||
        action === 'REASSIGN' ||
        body.itemAction?.action === 'REASSIGN'
      ) {
        const cleared = await prisma.notification.updateMany({
          where: {
            userId: ctx.userId,
            isRead: false,
            link: `/task-board/${id}`,
          },
          data: { isRead: true },
        });
        if (cleared.count > 0) {
          const remaining = await prisma.notification.count({
            where: { userId: ctx.userId, isRead: false },
          });
          SocketService.notifyUser(ctx.userId, 'unread_count', { unreadCount: remaining });
        }
      }

      // Write audit log
      await prisma.$executeRawUnsafe(
        `INSERT INTO "TaskBoardHistory"
          ("id", "taskId", "actorId", "action", "note", "changedItems", "fromStatus", "toStatus", "fromAssigneeId", "toAssigneeId")
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
        crypto.randomUUID(),
        id,
        ctx.userId,
        historyAction,
        historyNote,
        JSON.stringify(changedSummary),
        task.status,
        nextStatus,
        task.assigneeId,
        nextAssigneeId
      );

      // Dispatch notifications (never to actor)
      if (forwardedInfo) {
        await sendTaskNotification({
          recipientId: forwardedInfo.toId,
          actorId: ctx.userId,
          title: 'Task Item Forwarded to You',
          message: `${actorName} forwarded "${forwardedInfo.itemText}" in "${nextTitle}" to you: ${forwardedInfo.reason}`,
          type: NotificationType.TASK_ASSIGNED,
          taskId: id,
          priority: nextPriority,
        });
        if (task.assignerId && task.assignerId !== ctx.userId && task.assignerId !== forwardedInfo.toId) {
          await sendTaskNotification({
            recipientId: task.assignerId,
            actorId: ctx.userId,
            title: 'Task Item Forwarded',
            message: `${actorName} forwarded "${forwardedInfo.itemText}" in "${nextTitle}" to ${forwardedInfo.toName}: ${forwardedInfo.reason}`,
            type: NotificationType.TASK_STATUS_CHANGED,
            taskId: id,
            priority: nextPriority,
          });
        }
      } else if (reassignedFromTo) {
        await sendTaskNotification({
          recipientId: reassignedFromTo.from,
          actorId: ctx.userId,
          title: 'Item Unassigned',
          message: `${actorName} reassigned "${reassignedFromTo.itemText}" in "${nextTitle}" to another teammate.`,
          type: NotificationType.TASK_REASSIGNED,
          taskId: id,
          priority: nextPriority,
        });
        await sendTaskNotification({
          recipientId: reassignedFromTo.to,
          actorId: ctx.userId,
          title: 'Item Assigned',
          message: `${actorName} assigned "${reassignedFromTo.itemText}" in "${nextTitle}" to you.`,
          type: NotificationType.TASK_ASSIGNED,
          taskId: id,
          priority: nextPriority,
        });
      } else if (nextAssigneeId !== task.assigneeId) {
        await sendTaskNotification({
          recipientId: task.assigneeId,
          actorId: ctx.userId,
          title: 'Task Unassigned',
          message: `${actorName} reassigned "${nextTitle}" to another teammate.`,
          type: NotificationType.TASK_REASSIGNED,
          taskId: id,
          priority: nextPriority,
        });
        await sendTaskNotification({
          recipientId: nextAssigneeId,
          actorId: ctx.userId,
          title: 'New Task Assigned',
          message: `${actorName} assigned "${nextTitle}" to you.`,
          type: NotificationType.TASK_ASSIGNED,
          taskId: id,
          priority: nextPriority,
        });
      } else if (skipNotification) {
        // Assigner acted on their own checklist item; do not spam other teammates
      } else if (isAssigner) {
        if (directRecipientId) {
          await sendTaskNotification({
            recipientId: directRecipientId,
            actorId: ctx.userId,
            title: notifTitle,
            message: notifMessage,
            type: notifType,
            taskId: id,
            priority: nextPriority,
          });
        } else {
          const allAssignees = Array.from(
            new Set(currentItems.map((it: any) => it.assigneeId).filter(Boolean).concat(nextAssigneeId))
          );
          for (const recId of allAssignees) {
            await sendTaskNotification({
              recipientId: recId,
              actorId: ctx.userId,
              title: notifTitle,
              message: notifMessage,
              type: notifType,
              taskId: id,
              priority: nextPriority,
            });
          }
        }
      } else {
        await sendTaskNotification({
          recipientId: task.assignerId,
          actorId: ctx.userId,
          title: notifTitle,
          message: notifMessage,
          type: notifType,
          taskId: id,
          priority: nextPriority,
        });
      }

      if (changedSummary.dueAt && !(await isTaskPriorityLocked(id))) {
        await evaluateWorkspaceAutoPriority(ctx.workspaceId);
      }

      scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
      SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId: id });

      const updatedRows = await prisma.$queryRawUnsafe<any[]>(`SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1`, id);
      const [hydrated] = await hydrateTasks(updatedRows);
      return res.json({ success: true, data: hydrated });
    } catch (error: any) {
      if (error instanceof TaskLimitError) {
        return res.status(error.statusCode).json({ success: false, error: { message: error.message } });
      }
      console.error('[TaskBoardController.updateTask] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to update task' });
    }
  }

  static async getSettings(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      const settings = await getWorkspaceTaskSettings(ctx.workspaceId);
      return res.json({ success: true, data: settings });
    } catch (error: any) {
      console.error('[TaskBoardController.getSettings] Error:', error);
      return res.status(500).json({
        success: false,
        error: { message: error?.message || 'Failed to load task settings' },
      });
    }
  }

  static async updateSettings(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      const actor = await prisma.user.findUnique({
        where: { id: ctx.userId },
        select: { fullName: true },
      });
      const updated = await saveWorkspaceTaskSettings(
        ctx.workspaceId,
        { userId: ctx.userId, fullName: actor?.fullName || 'Admin' },
        req.body
      );
      return res.json({ success: true, data: updated });
    } catch (error: any) {
      if (error instanceof TaskLimitError) {
        return res.status(error.statusCode).json({ success: false, error: { message: error.message } });
      }
      console.error('[TaskBoardController.updateSettings] Error:', error);
      return res.status(500).json({
        success: false,
        error: { message: error?.message || 'Failed to save task settings' },
      });
    }
  }

  static async submitReport(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const id = String(req.params.id);
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1 AND "workspaceId" = $2`,
        id,
        ctx.workspaceId
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, error: { message: 'Task not found' } });
      }
      const task = rows[0];

      const itemRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id", "text", "assigneeId", "status"::text AS "status" FROM "TaskBoardItem" WHERE "taskId" = $1 ORDER BY "position" ASC, "createdAt" ASC`,
        id
      );
      const isAllowed =
        task.assignerId === ctx.userId ||
        task.assigneeId === ctx.userId ||
        itemRows.some((it: any) => it.assigneeId === ctx.userId);
      if (!isAllowed) {
        return res.status(403).json({ success: false, error: { message: 'Access denied' } });
      }
      const mySubmitItems = itemRows.filter(
        (it: any) => it.assigneeId === ctx.userId || (!it.assigneeId && task.assigneeId === ctx.userId)
      );
      if (
        task.status === 'COMPLETED' ||
        (ctx.userId !== task.assignerId &&
          mySubmitItems.length > 0 &&
          mySubmitItems.every((it: any) => it.status === 'COMPLETED'))
      ) {
        return res.status(400).json({
          success: false,
          error: { message: 'Completed tasks are locked and reports cannot be submitted' },
        });
      }
      if (
        ctx.userId !== task.assignerId &&
        mySubmitItems.length > 0 &&
        mySubmitItems.some((it: any) => it.status === 'TO_DO')
      ) {
        return res.status(400).json({
          success: false,
          error: { message: 'Please click "Start My Items" before submitting a report' },
        });
      }

      const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
      if (!summary) {
        return res.status(400).json({ success: false, error: { message: 'Report summary is required' } });
      }

      const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
      const cleanAttachments = rawAttachments
        .filter((a: any) => a && typeof a.fileUrl === 'string' && a.fileUrl.trim())
        .map((a: any) => ({
          fileUrl: String(a.fileUrl).trim(),
          fileName: String(a.fileName || 'image').trim(),
          fileSize: Number(a.fileSize || 0),
          mimeType: String(a.mimeType || 'image/png'),
        }));

      const reportId = crypto.randomUUID();
      await prisma.$executeRawUnsafe(
        `INSERT INTO "TaskBoardReport" ("id", "taskId", "submitterId", "summary", "attachments")
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        reportId,
        id,
        ctx.userId,
        summary,
        JSON.stringify(cleanAttachments)
      );

      const reportDisplayTitle = resolveTaskDisplayTitle(task.title, itemRows);
      const actor = await prisma.user.findUnique({ where: { id: ctx.userId }, select: { fullName: true } });
      await sendTaskNotification({
        recipientId: task.assignerId,
        actorId: ctx.userId,
        title: 'Task Report Submitted',
        message: `${actor?.fullName || 'An assignee'} submitted a report for "${reportDisplayTitle}".`,
        type: NotificationType.REPORT_SUBMITTED,
        taskId: id,
        priority: task.priority,
      });

      scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
      SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId: id });
      return res.status(201).json({ success: true, data: { id: reportId } });
    } catch (error: any) {
      console.error('[TaskBoardController.submitReport] Error:', error);
      return res.status(500).json({ success: false, error: { message: error?.message || 'Failed to submit report' } });
    }
  }

  static async updateReport(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const id = String(req.params.id);
      const reportId = String(req.params.reportId);

      const taskRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1 AND "workspaceId" = $2`,
        id,
        ctx.workspaceId
      );
      if (taskRows.length === 0) {
        return res.status(404).json({ success: false, error: { message: 'Task not found' } });
      }
      if (taskRows[0].status === 'COMPLETED') {
        return res.status(400).json({
          success: false,
          error: { message: 'Reports cannot be edited once the task is completed' },
        });
      }

      const reportRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id", "submitterId" FROM "TaskBoardReport" WHERE "id" = $1 AND "taskId" = $2`,
        reportId,
        id
      );
      if (reportRows.length === 0) {
        return res.status(404).json({ success: false, error: { message: 'Report not found' } });
      }
      if (reportRows[0].submitterId !== ctx.userId) {
        return res.status(403).json({
          success: false,
          error: { message: 'Only the report submitter can edit this report' },
        });
      }

      const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
      if (!summary) {
        return res.status(400).json({ success: false, error: { message: 'Report summary is required' } });
      }

      const rawAttachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
      const cleanAttachments = rawAttachments
        .filter((a: any) => a && typeof a.fileUrl === 'string' && a.fileUrl.trim())
        .map((a: any) => ({
          fileUrl: String(a.fileUrl).trim(),
          fileName: String(a.fileName || 'attachment').trim(),
          fileSize: Number(a.fileSize || 0),
          mimeType: String(a.mimeType || 'application/octet-stream'),
        }));

      await prisma.$executeRawUnsafe(
        `UPDATE "TaskBoardReport" SET "summary" = $1, "attachments" = $2::jsonb WHERE "id" = $3`,
        summary,
        JSON.stringify(cleanAttachments),
        reportId
      );

      scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
      SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId: id });
      return res.json({ success: true, data: { id: reportId } });
    } catch (error: any) {
      console.error('[TaskBoardController.updateReport] Error:', error);
      return res.status(500).json({ success: false, error: { message: error?.message || 'Failed to update report' } });
    }
  }

  static async deleteReport(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const id = String(req.params.id);
      const reportId = String(req.params.reportId);

      const taskRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1 AND "workspaceId" = $2`,
        id,
        ctx.workspaceId
      );
      if (taskRows.length === 0) {
        return res.status(404).json({ success: false, error: { message: 'Task not found' } });
      }
      if (taskRows[0].status === 'COMPLETED') {
        return res.status(400).json({
          success: false,
          error: { message: 'Reports cannot be deleted once the task is completed' },
        });
      }

      const reportRows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "id", "submitterId" FROM "TaskBoardReport" WHERE "id" = $1 AND "taskId" = $2`,
        reportId,
        id
      );
      if (reportRows.length === 0) {
        return res.status(404).json({ success: false, error: { message: 'Report not found' } });
      }
      if (reportRows[0].submitterId !== ctx.userId) {
        return res.status(403).json({
          success: false,
          error: { message: 'Only the report submitter can delete this report' },
        });
      }

      await prisma.$executeRawUnsafe(`DELETE FROM "TaskBoardReport" WHERE "id" = $1`, reportId);
      scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
      SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId: id });
      return res.json({ success: true, message: 'Report deleted' });
    } catch (error: any) {
      console.error('[TaskBoardController.deleteReport] Error:', error);
      return res.status(500).json({ success: false, error: { message: error?.message || 'Failed to delete report' } });
    }
  }

  static async deleteTask(req: Request, res: Response) {
    try {
      const ctx = getWorkspaceContext(req, res);
      if (!ctx) return;
      await ensureTaskBoardSchema();

      const id = String(req.params.id);
      const rows = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "id" = $1 AND "workspaceId" = $2`,
        id,
        ctx.workspaceId
      );
      if (rows.length === 0) {
        return res.status(404).json({ success: false, message: 'Task not found' });
      }
      if (rows[0].assignerId !== ctx.userId && ctx.role !== 'ADMIN') {
        return res.status(403).json({ success: false, message: 'Only the assigner or admin can delete this task' });
      }
      const delItems = await prisma.$queryRawUnsafe<any[]>(
        `SELECT "status"::text AS "status", "isCompleted", "approvedAt" FROM "TaskBoardItem" WHERE "taskId" = $1`,
        id
      );
      const delEffectiveStatus = computeTaskStatusFromItems(delItems, rows[0].assignerId);
      const delAllApproved = delItems.length > 0 && delItems.every((it: any) => Boolean(it.approvedAt));
      if (new Date(rows[0].dueAt).getTime() <= Date.now() && delEffectiveStatus === 'COMPLETED' && delAllApproved) {
        return res.status(403).json({
          success: false,
          message: 'This completed and approved task is past its due date and cannot be deleted',
        });
      }

      await prisma.$executeRawUnsafe(`DELETE FROM "TaskBoardTask" WHERE "id" = $1`, id);
      await prisma.notification.deleteMany({
        where: { link: `/task-board/${id}` },
      });
      scopedCache.invalidatePrefix(`tb:${ctx.workspaceId}:`);
      SocketService.notifyCompany(ctx.workspaceId, 'task_board_updated', { taskId: id, deleted: true });
      return res.json({ success: true, message: 'Task deleted' });
    } catch (error) {
      console.error('[TaskBoardController.deleteTask] Error:', error);
      return res.status(500).json({ success: false, message: 'Failed to delete task' });
    }
  }

  /**
   * Periodic check for upcoming due reminders and overdue Task Board tasks.
   * - LOW / MEDIUM: 1h before
   * - HIGH: 1d and 1h before
   * - URGENT: 1d, 1h, and 15m before
   * - Overdue: notifies both assigner and assignee once per dueAtSnapshot
   */
  static async checkRemindersAndOverdue(): Promise<void> {
    try {
      await ensureTaskBoardSchema();
      const now = new Date();
      const tasks = await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${TASK_COLS} FROM "TaskBoardTask" WHERE "status" != 'COMPLETED'::"TaskBoardStatus"`
      );

      for (const task of tasks) {
        const dueAt = new Date(task.dueAt);
        const diffMs = dueAt.getTime() - now.getTime();
        const itemRows = await prisma.$queryRawUnsafe<any[]>(
          `SELECT "text", "assigneeId", "status"::text AS "status"
           FROM "TaskBoardItem"
           WHERE "taskId" = $1
           ORDER BY "position" ASC, "createdAt" ASC`,
          task.id
        );
        const reminderDisplayTitle = resolveTaskDisplayTitle(task.title, itemRows);
        const pendingAssigneeIds = Array.from(
          new Set(
            itemRows
              .filter((r: any) => r.status !== 'COMPLETED' && r.assigneeId)
              .map((r: any) => r.assigneeId)
          )
        );
        const targetAssignees: string[] = pendingAssigneeIds.length
          ? pendingAssigneeIds
          : [task.assigneeId];

        if (diffMs <= 0) {
          for (const recId of targetAssignees) {
            const inserted = await prisma.$queryRawUnsafe<any[]>(
              `INSERT INTO "TaskBoardReminderLog" ("id", "taskId", "assigneeId", "dueAtSnapshot", "reminderKey")
               VALUES ($1, $2, $3, $4, 'overdue')
               ON CONFLICT ("taskId", "assigneeId", "dueAtSnapshot", "reminderKey") DO NOTHING
               RETURNING "id"`,
              crypto.randomUUID(),
              task.id,
              recId,
              dueAt
            );
            if (inserted.length > 0 && recId !== task.assignerId) {
              await NotificationService.create({
                userId: recId,
                title: 'Task Overdue',
                message: `Task "${reminderDisplayTitle}" is now overdue.`,
                type: NotificationType.TASK_OVERDUE,
                link: `/task-board/${task.id}`,
                priority: 'URGENT' as any,
                metadata: { taskBoardTaskId: task.id },
              });
            }
          }
          const assignerInserted = await prisma.$queryRawUnsafe<any[]>(
            `INSERT INTO "TaskBoardReminderLog" ("id", "taskId", "assigneeId", "dueAtSnapshot", "reminderKey")
             VALUES ($1, $2, $3, $4, 'overdue_assigner')
             ON CONFLICT ("taskId", "assigneeId", "dueAtSnapshot", "reminderKey") DO NOTHING
             RETURNING "id"`,
            crypto.randomUUID(),
            task.id,
            task.assignerId,
            dueAt
          );
          if (assignerInserted.length > 0) {
            await NotificationService.create({
              userId: task.assignerId,
              title: 'Assigned Task Overdue',
              message: `Task "${reminderDisplayTitle}" is overdue.`,
              type: NotificationType.TASK_OVERDUE,
              link: `/task-board/${task.id}`,
              priority: 'HIGH' as any,
              metadata: { taskBoardTaskId: task.id },
            });
          }
          continue;
        }

        const thresholds: Array<{ key: string; ms: number; label: string }> = [];
        if (task.priority === 'HIGH' || task.priority === 'URGENT') {
          thresholds.push({ key: '1d', ms: 24 * 60 * 60 * 1000, label: '1 day' });
        }
        thresholds.push({ key: '1h', ms: 60 * 60 * 1000, label: '1 hour' });
        if (task.priority === 'URGENT') {
          thresholds.push({ key: '15m', ms: 15 * 60 * 1000, label: '15 minutes' });
        }

        for (const t of thresholds) {
          if (diffMs <= t.ms) {
            for (const recId of targetAssignees) {
              const inserted = await prisma.$queryRawUnsafe<any[]>(
                `INSERT INTO "TaskBoardReminderLog" ("id", "taskId", "assigneeId", "dueAtSnapshot", "reminderKey")
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT ("taskId", "assigneeId", "dueAtSnapshot", "reminderKey") DO NOTHING
                 RETURNING "id"`,
                crypto.randomUUID(),
                task.id,
                recId,
                dueAt,
                t.key
              );
              if (inserted.length > 0) {
                await NotificationService.create({
                  userId: recId,
                  title: 'Task Due Soon',
                  message: `Reminder: "${reminderDisplayTitle}" (${task.priority}) is due within ${t.label}.`,
                  type: NotificationType.DEADLINE_UPCOMING,
                  link: `/task-board/${task.id}`,
                  priority:
                    (task.priority === 'URGENT' ? 'URGENT' : 'HIGH') as any,
                  metadata: { taskBoardTaskId: task.id, reminderKey: t.key },
                });
              }
            }
          }
        }
      }
    } catch (error) {
      console.error('[TaskBoardController.checkRemindersAndOverdue] Error:', error);
    }
  }
}
