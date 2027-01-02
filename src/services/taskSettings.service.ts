import crypto from 'crypto';
import { NotificationType, Prisma } from '@prisma/client';
import { prisma } from '../database/prisma';
import { ensureTaskBoardSchema } from '../database/ensureTaskBoardSchema';
import { NotificationService } from './notification.service';
import { SocketService } from './socket.service';
import { scopedCache } from '../utils/memoryCache';

export type PriorityKey = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
export type RuleUnit = 'DAYS' | 'HOURS';

export interface TaskSettingsRecord {
  workspaceId: string;
  lowToMediumValue: number | null;
  lowToMediumUnit: RuleUnit;
  mediumToHighValue: number | null;
  mediumToHighUnit: RuleUnit;
  highToUrgentValue: number | null;
  highToUrgentUnit: RuleUnit;
  lowToMediumDaysValue: number | null;
  mediumToHighDaysValue: number | null;
  highToUrgentDaysValue: number | null;
  limitLow: number | null;
  limitMedium: number | null;
  limitHigh: number | null;
  limitUrgent: number | null;
  updatedById: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
}

export class TaskLimitError extends Error {
  statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'TaskLimitError';
  }
}

const PRIORITY_RANK: Record<PriorityKey, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  URGENT: 3,
};

function parseOptionalPosInt(raw: any, fieldLabel: string): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 10000) {
    throw new TaskLimitError(`${fieldLabel} must be a whole number of at least 1.`);
  }
  return num;
}

function validateStepOrder(
  l2m: number | null,
  m2h: number | null,
  h2u: number | null,
  label: string
) {
  if (l2m !== null && m2h !== null && m2h >= l2m) {
    throw new TaskLimitError(
      `${label}: Medium → High must be closer to the due date than Low → Medium.`
    );
  }
  if (m2h !== null && h2u !== null && h2u >= m2h) {
    throw new TaskLimitError(
      `${label}: High → Urgent must be closer to the due date than Medium → High.`
    );
  }
  if (l2m !== null && h2u !== null && h2u >= l2m) {
    throw new TaskLimitError(
      `${label}: High → Urgent must be closer to the due date than Low → Medium.`
    );
  }
}

export async function getWorkspaceTaskSettings(workspaceId: string): Promise<TaskSettingsRecord> {
  await ensureTaskBoardSchema();
  const rows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT "workspaceId", "lowToMediumValue", "lowToMediumUnit",
            "mediumToHighValue", "mediumToHighUnit",
            "highToUrgentValue", "highToUrgentUnit",
            "lowToMediumDaysValue", "mediumToHighDaysValue", "highToUrgentDaysValue",
            "limitLow", "limitMedium", "limitHigh", "limitUrgent",
            "updatedById", "updatedByName", "updatedAt"
     FROM "TaskBoardSettings"
     WHERE "workspaceId" = $1`,
    workspaceId
  );
  const r = rows[0];
  if (!r) {
    return {
      workspaceId,
      lowToMediumValue: null,
      lowToMediumUnit: 'HOURS',
      mediumToHighValue: null,
      mediumToHighUnit: 'HOURS',
      highToUrgentValue: null,
      highToUrgentUnit: 'HOURS',
      lowToMediumDaysValue: null,
      mediumToHighDaysValue: null,
      highToUrgentDaysValue: null,
      limitLow: null,
      limitMedium: null,
      limitHigh: null,
      limitUrgent: null,
      updatedById: null,
      updatedByName: null,
      updatedAt: null,
    };
  }
  return {
    workspaceId: r.workspaceId,
    lowToMediumValue: r.lowToMediumValue != null ? Number(r.lowToMediumValue) : null,
    lowToMediumUnit: 'HOURS',
    mediumToHighValue: r.mediumToHighValue != null ? Number(r.mediumToHighValue) : null,
    mediumToHighUnit: 'HOURS',
    highToUrgentValue: r.highToUrgentValue != null ? Number(r.highToUrgentValue) : null,
    highToUrgentUnit: 'HOURS',
    lowToMediumDaysValue: r.lowToMediumDaysValue != null ? Number(r.lowToMediumDaysValue) : null,
    mediumToHighDaysValue: r.mediumToHighDaysValue != null ? Number(r.mediumToHighDaysValue) : null,
    highToUrgentDaysValue: r.highToUrgentDaysValue != null ? Number(r.highToUrgentDaysValue) : null,
    limitLow: r.limitLow != null ? Number(r.limitLow) : null,
    limitMedium: r.limitMedium != null ? Number(r.limitMedium) : null,
    limitHigh: r.limitHigh != null ? Number(r.limitHigh) : null,
    limitUrgent: r.limitUrgent != null ? Number(r.limitUrgent) : null,
    updatedById: r.updatedById || null,
    updatedByName: r.updatedByName || null,
    updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
  };
}

export async function saveWorkspaceTaskSettings(
  workspaceId: string,
  actor: { userId: string; fullName: string },
  body: any
): Promise<TaskSettingsRecord> {
  await ensureTaskBoardSchema();

  const lowToMediumValue = parseOptionalPosInt(body?.lowToMediumValue, 'Hours Low → Medium');
  const mediumToHighValue = parseOptionalPosInt(body?.mediumToHighValue, 'Hours Medium → High');
  const highToUrgentValue = parseOptionalPosInt(body?.highToUrgentValue, 'Hours High → Urgent');
  validateStepOrder(lowToMediumValue, mediumToHighValue, highToUrgentValue, 'Hours rule');

  const lowToMediumDaysValue = parseOptionalPosInt(body?.lowToMediumDaysValue, 'Days Low → Medium');
  const mediumToHighDaysValue = parseOptionalPosInt(body?.mediumToHighDaysValue, 'Days Medium → High');
  const highToUrgentDaysValue = parseOptionalPosInt(body?.highToUrgentDaysValue, 'Days High → Urgent');
  validateStepOrder(lowToMediumDaysValue, mediumToHighDaysValue, highToUrgentDaysValue, 'Days rule');

  const limitLow = parseOptionalPosInt(body?.limitLow, 'Low priority limit');
  const limitMedium = parseOptionalPosInt(body?.limitMedium, 'Medium priority limit');
  const limitHigh = parseOptionalPosInt(body?.limitHigh, 'High priority limit');
  const limitUrgent = parseOptionalPosInt(body?.limitUrgent, 'Urgent priority limit');

  await prisma.$executeRawUnsafe(
    `INSERT INTO "TaskBoardSettings" (
       "id", "workspaceId",
       "lowToMediumValue", "lowToMediumUnit",
       "mediumToHighValue", "mediumToHighUnit",
       "highToUrgentValue", "highToUrgentUnit",
       "lowToMediumDaysValue", "mediumToHighDaysValue", "highToUrgentDaysValue",
       "limitLow", "limitMedium", "limitHigh", "limitUrgent",
       "updatedById", "updatedByName", "createdAt", "updatedAt"
     )
     VALUES ($1, $2, $3, 'HOURS', $4, 'HOURS', $5, 'HOURS', $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW())
     ON CONFLICT ("workspaceId") DO UPDATE SET
       "lowToMediumValue" = EXCLUDED."lowToMediumValue",
       "lowToMediumUnit" = 'HOURS',
       "mediumToHighValue" = EXCLUDED."mediumToHighValue",
       "mediumToHighUnit" = 'HOURS',
       "highToUrgentValue" = EXCLUDED."highToUrgentValue",
       "highToUrgentUnit" = 'HOURS',
       "lowToMediumDaysValue" = EXCLUDED."lowToMediumDaysValue",
       "mediumToHighDaysValue" = EXCLUDED."mediumToHighDaysValue",
       "highToUrgentDaysValue" = EXCLUDED."highToUrgentDaysValue",
       "limitLow" = EXCLUDED."limitLow",
       "limitMedium" = EXCLUDED."limitMedium",
       "limitHigh" = EXCLUDED."limitHigh",
       "limitUrgent" = EXCLUDED."limitUrgent",
       "updatedById" = EXCLUDED."updatedById",
       "updatedByName" = EXCLUDED."updatedByName",
       "updatedAt" = NOW()`,
    crypto.randomUUID(),
    workspaceId,
    lowToMediumValue,
    mediumToHighValue,
    highToUrgentValue,
    lowToMediumDaysValue,
    mediumToHighDaysValue,
    highToUrgentDaysValue,
    limitLow,
    limitMedium,
    limitHigh,
    limitUrgent,
    actor.userId,
    actor.fullName
  );

  await evaluateWorkspaceAutoPriority(workspaceId);
  return getWorkspaceTaskSettings(workspaceId);
}

export async function isTaskPriorityLocked(taskId: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ locked: boolean }>>(
    `SELECT (
       EXISTS (
         SELECT 1 FROM "TaskBoardItem" i
         WHERE i."taskId" = $1
           AND (i."status" <> 'TO_DO'::"TaskBoardStatus" OR i."isCompleted" = true)
       )
       OR EXISTS (
         SELECT 1 FROM "TaskBoardUserTimer" ut
         WHERE ut."taskId" = $1 AND ut."startedAt" IS NOT NULL
       )
     ) AS locked`,
    taskId
  );
  return Boolean(rows[0]?.locked);
}

export function getLimitForPriority(
  settings: TaskSettingsRecord,
  priority: PriorityKey
): number | null {
  if (priority === 'LOW') return settings.limitLow;
  if (priority === 'MEDIUM') return settings.limitMedium;
  if (priority === 'HIGH') return settings.limitHigh;
  return settings.limitUrgent;
}

export async function countUserUnfinishedByPriority(
  tx: Prisma.TransactionClient | typeof prisma,
  workspaceId: string,
  userId: string,
  priority: PriorityKey
): Promise<number> {
  const rows = await tx.$queryRawUnsafe<Array<{ cnt: number }>>(
    `SELECT COUNT(*)::int AS cnt
     FROM "TaskBoardItem" i
     JOIN "TaskBoardTask" t ON t."id" = i."taskId"
     WHERE t."workspaceId" = $1
       AND t."priority" = $2::"TaskBoardPriority"
       AND COALESCE(i."assigneeId", t."assigneeId") = $3
       AND NOT (i."status" = 'COMPLETED'::"TaskBoardStatus" AND i."approvedAt" IS NOT NULL)`,
    workspaceId,
    priority,
    userId
  );
  return Number(rows[0]?.cnt || 0);
}

export async function assertTaskLimitsInTx(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  settings: TaskSettingsRecord,
  checks: Array<{ userId: string; priority: PriorityKey; addCount: number }>
): Promise<void> {
  const grouped = new Map<string, { userId: string; priority: PriorityKey; addCount: number }>();
  for (const c of checks) {
    if (!c.userId || c.addCount <= 0) continue;
    const key = `${c.userId}:${c.priority}`;
    const prev = grouped.get(key);
    if (prev) prev.addCount += c.addCount;
    else grouped.set(key, { ...c });
  }

  const sorted = Array.from(grouped.values()).sort((a, b) =>
    `${a.userId}:${a.priority}`.localeCompare(`${b.userId}:${b.priority}`)
  );

  for (const entry of sorted) {
    const limit = getLimitForPriority(settings, entry.priority);
    if (limit === null) continue;

    await tx.$executeRawUnsafe(
      `SELECT pg_advisory_xact_lock(hashtext($1))`,
      `tb_limit:${workspaceId}:${entry.userId}:${entry.priority}`
    );

    const currentCount = await countUserUnfinishedByPriority(
      tx,
      workspaceId,
      entry.userId,
      entry.priority
    );

    if (currentCount + entry.addCount > limit) {
      const user = await tx.user.findUnique({
        where: { id: entry.userId },
        select: { fullName: true },
      });
      const displayName = (user?.fullName || 'This user').trim();
      const prioLabel = entry.priority.toLowerCase();
      throw new TaskLimitError(
        `${displayName} already has ${currentCount} of ${limit} ${prioLabel} tasks.`
      );
    }
  }
}

export function computeTargetAutoPriority(
  basePriority: PriorityKey,
  dueAt: Date | null | undefined,
  settings: TaskSettingsRecord,
  nowMs: number = Date.now(),
  createdAt?: Date | null
): PriorityKey {
  if (!dueAt || isNaN(dueAt.getTime())) return basePriority;
  const remainingMs = dueAt.getTime() - nowMs;

  const hasHoursRules =
    settings.lowToMediumValue !== null ||
    settings.mediumToHighValue !== null ||
    settings.highToUrgentValue !== null;
  const hasDaysRules =
    settings.lowToMediumDaysValue !== null ||
    settings.mediumToHighDaysValue !== null ||
    settings.highToUrgentDaysValue !== null;

  if (!hasHoursRules && !hasDaysRules) return basePriority;

  const spanMs =
    createdAt && !isNaN(createdAt.getTime())
      ? dueAt.getTime() - createdAt.getTime()
      : remainingMs;
  const isMultiDay = spanMs > 24 * 3600 * 1000;

  let l2mMins: number | null = null;
  let m2hMins: number | null = null;
  let h2uMins: number | null = null;

  if (isMultiDay && hasDaysRules) {
    l2mMins = settings.lowToMediumDaysValue !== null ? settings.lowToMediumDaysValue * 1440 : null;
    m2hMins = settings.mediumToHighDaysValue !== null ? settings.mediumToHighDaysValue * 1440 : null;
    h2uMins = settings.highToUrgentDaysValue !== null ? settings.highToUrgentDaysValue * 1440 : null;
  } else if (!isMultiDay && hasHoursRules) {
    l2mMins = settings.lowToMediumValue !== null ? settings.lowToMediumValue * 60 : null;
    m2hMins = settings.mediumToHighValue !== null ? settings.mediumToHighValue * 60 : null;
    h2uMins = settings.highToUrgentValue !== null ? settings.highToUrgentValue * 60 : null;
  } else if (hasDaysRules) {
    l2mMins = settings.lowToMediumDaysValue !== null ? settings.lowToMediumDaysValue * 1440 : null;
    m2hMins = settings.mediumToHighDaysValue !== null ? settings.mediumToHighDaysValue * 1440 : null;
    h2uMins = settings.highToUrgentDaysValue !== null ? settings.highToUrgentDaysValue * 1440 : null;
  } else {
    l2mMins = settings.lowToMediumValue !== null ? settings.lowToMediumValue * 60 : null;
    m2hMins = settings.mediumToHighValue !== null ? settings.mediumToHighValue * 60 : null;
    h2uMins = settings.highToUrgentValue !== null ? settings.highToUrgentValue * 60 : null;
  }

  let matched: PriorityKey = basePriority;
  if (h2uMins !== null && remainingMs <= h2uMins * 60_000) {
    matched = 'URGENT';
  } else if (m2hMins !== null && remainingMs <= m2hMins * 60_000) {
    matched = 'HIGH';
  } else if (l2mMins !== null && remainingMs <= l2mMins * 60_000) {
    matched = 'MEDIUM';
  }

  return PRIORITY_RANK[matched] > PRIORITY_RANK[basePriority] ? matched : basePriority;
}

export async function evaluateWorkspaceAutoPriority(workspaceId?: string): Promise<void> {
  await ensureTaskBoardSchema();

  const settingsCols = `"workspaceId", "lowToMediumValue", "lowToMediumUnit", "mediumToHighValue", "mediumToHighUnit", "highToUrgentValue", "highToUrgentUnit", "lowToMediumDaysValue", "mediumToHighDaysValue", "highToUrgentDaysValue", "limitLow", "limitMedium", "limitHigh", "limitUrgent", "updatedById", "updatedByName", "updatedAt"`;
  const settingsRows = workspaceId
    ? await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${settingsCols} FROM "TaskBoardSettings" WHERE "workspaceId" = $1`,
        workspaceId
      )
    : await prisma.$queryRawUnsafe<any[]>(
        `SELECT ${settingsCols} FROM "TaskBoardSettings"`
      );

  if (settingsRows.length === 0) return;

  const nowMs = Date.now();
  for (const sr of settingsRows) {
    const settings: TaskSettingsRecord = {
      workspaceId: sr.workspaceId,
      lowToMediumValue: sr.lowToMediumValue != null ? Number(sr.lowToMediumValue) : null,
      lowToMediumUnit: 'HOURS',
      mediumToHighValue: sr.mediumToHighValue != null ? Number(sr.mediumToHighValue) : null,
      mediumToHighUnit: 'HOURS',
      highToUrgentValue: sr.highToUrgentValue != null ? Number(sr.highToUrgentValue) : null,
      highToUrgentUnit: 'HOURS',
      lowToMediumDaysValue: sr.lowToMediumDaysValue != null ? Number(sr.lowToMediumDaysValue) : null,
      mediumToHighDaysValue: sr.mediumToHighDaysValue != null ? Number(sr.mediumToHighDaysValue) : null,
      highToUrgentDaysValue: sr.highToUrgentDaysValue != null ? Number(sr.highToUrgentDaysValue) : null,
      limitLow: sr.limitLow != null ? Number(sr.limitLow) : null,
      limitMedium: sr.limitMedium != null ? Number(sr.limitMedium) : null,
      limitHigh: sr.limitHigh != null ? Number(sr.limitHigh) : null,
      limitUrgent: sr.limitUrgent != null ? Number(sr.limitUrgent) : null,
      updatedById: sr.updatedById || null,
      updatedByName: sr.updatedByName || null,
      updatedAt: sr.updatedAt ? new Date(sr.updatedAt).toISOString() : null,
    };

    const candidates = await prisma.$queryRawUnsafe<any[]>(
      `SELECT t."id", t."title", t."priority"::text AS "priority",
              COALESCE(t."basePriority", t."priority")::text AS "basePriority",
              t."dueAt", t."createdAt", t."assignerId", t."assigneeId"
       FROM "TaskBoardTask" t
       WHERE t."workspaceId" = $1
         AND t."dueAt" IS NOT NULL
         AND t."status" = 'TO_DO'::"TaskBoardStatus"
         AND NOT EXISTS (
           SELECT 1 FROM "TaskBoardItem" i
           WHERE i."taskId" = t."id"
             AND (i."status" <> 'TO_DO'::"TaskBoardStatus" OR i."isCompleted" = true)
         )
         AND NOT EXISTS (
           SELECT 1 FROM "TaskBoardUserTimer" ut
           WHERE ut."taskId" = t."id" AND ut."startedAt" IS NOT NULL
         )`,
      settings.workspaceId
    );

    for (const t of candidates) {
      const curPrio = t.priority as PriorityKey;
      const basePrio = t.basePriority as PriorityKey;
      const dueDate = new Date(t.dueAt);
      const createdDate = t.createdAt ? new Date(t.createdAt) : null;
      const nextPrio = computeTargetAutoPriority(basePrio, dueDate, settings, nowMs, createdDate);
      if (nextPrio === curPrio) continue;

      await prisma.$executeRawUnsafe(
        `UPDATE "TaskBoardTask"
         SET "priority" = $1::"TaskBoardPriority", "updatedAt" = NOW()
         WHERE "id" = $2`,
        nextPrio,
        t.id
      );

      const isUpgrade = PRIORITY_RANK[nextPrio] > PRIORITY_RANK[curPrio];
      await prisma.$executeRawUnsafe(
        `INSERT INTO "TaskBoardHistory"
          ("id", "taskId", "actorId", "action", "note", "changedItems")
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        crypto.randomUUID(),
        t.id,
        t.assignerId,
        isUpgrade ? 'AUTO_PRIORITY_ESCALATED' : 'AUTO_PRIORITY_ADJUSTED',
        `Priority automatically ${isUpgrade ? 'escalated' : 'adjusted'} from ${curPrio} to ${nextPrio} based on workspace task settings.`,
        JSON.stringify({ fromPriority: curPrio, toPriority: nextPrio })
      );

      if (isUpgrade) {
        const limit = getLimitForPriority(settings, nextPrio);
        if (limit !== null) {
          const items = await prisma.$queryRawUnsafe<any[]>(
            `SELECT DISTINCT COALESCE("assigneeId", $2) AS "uid", "text"
             FROM "TaskBoardItem"
             WHERE "taskId" = $1`,
            t.id,
            t.assigneeId
          );
          const assigneeIds = Array.from(new Set(items.map((x) => x.uid).filter(Boolean)));
          const exceededUsers: Array<{ id: string; fullName: string; count: number }> = [];

          for (const uid of assigneeIds) {
            const count = await countUserUnfinishedByPriority(
              prisma,
              settings.workspaceId,
              uid,
              nextPrio
            );
            if (count > limit) {
              const u = await prisma.user.findUnique({
                where: { id: uid },
                select: { id: true, fullName: true },
              });
              if (u) exceededUsers.push({ id: u.id, fullName: u.fullName, count });
            }
          }

          if (exceededUsers.length > 0) {
            const inserted = await prisma.$executeRawUnsafe(
              `INSERT INTO "TaskBoardAutoPriorityAlertLog" ("id", "taskId", "priority")
               VALUES ($1, $2, $3::"TaskBoardPriority")
               ON CONFLICT ("taskId", "priority") DO NOTHING`,
              crypto.randomUUID(),
              t.id,
              nextPrio
            );

            if (inserted > 0) {
              const displayTitle =
                (t.title || '').trim() || (items[0]?.text || '').trim() || 'Untitled Task';
              const supervisorsAndAdmin = await prisma.user.findMany({
                where: {
                  OR: [
                    { id: settings.workspaceId },
                    { adminId: settings.workspaceId, isSupervisor: true, status: 'ACTIVE' },
                  ],
                },
                select: { id: true },
              });
              const recipients = new Set<string>([
                ...assigneeIds,
                ...(t.assignerId ? [t.assignerId] : []),
                ...supervisorsAndAdmin.map((u) => u.id),
              ]);

              const summaryText = exceededUsers
                .map((u) => `${u.fullName} now has ${u.count} of ${limit} ${nextPrio.toLowerCase()} tasks`)
                .join(', ');

              for (const recipientId of recipients) {
                await NotificationService.create({
                  userId: recipientId,
                  title: 'Priority Limit Exceeded (Auto Escalation)',
                  message: `Task "${displayTitle}" automatically escalated to ${nextPrio}: ${summaryText}.`,
                  type: NotificationType.SYSTEM_ALERT,
                  link: `/task-board/${t.id}`,
                  priority: nextPrio === 'MEDIUM' ? 'NORMAL' : nextPrio,
                  metadata: { taskId: t.id, autoEscalatedTo: nextPrio },
                });
              }
            }
          }
        }
      }

      scopedCache.invalidatePrefix(`tb:${settings.workspaceId}:`);
      SocketService.notifyCompany(settings.workspaceId, 'task_board_updated', { taskId: t.id });
    }
  }
}
