import { prisma } from './prisma';

let schemaReadyPromise: Promise<void> | null = null;

/**
 * Ensures the Task Board tables and unique constraints exist in Postgres.
 * Safe to run idempotently on startup or first request.
 */
export async function ensureTaskBoardSchema(): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = (async () => {
      const statements = [
        `DO $$ BEGIN
          CREATE TYPE "TaskBoardStatus" AS ENUM ('TO_DO', 'IN_PROGRESS', 'REVIEW', 'REASSIGNED', 'COMPLETED');
        EXCEPTION
          WHEN duplicate_object THEN null;
        END $$;`,
        `DO $$ BEGIN
          CREATE TYPE "TaskBoardPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');
        EXCEPTION
          WHEN duplicate_object THEN null;
        END $$;`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardTitle" (
          "id" TEXT NOT NULL,
          "workspaceId" TEXT NOT NULL,
          "title" TEXT NOT NULL,
          "normalizedTitle" TEXT NOT NULL,
          "createdById" TEXT NOT NULL,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardTitle_pkey" PRIMARY KEY ("id")
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardTitle_workspaceId_normalizedTitle_key"
          ON "TaskBoardTitle"("workspaceId", "normalizedTitle");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTitle_workspaceId_idx"
          ON "TaskBoardTitle"("workspaceId");`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardTask" (
          "id" TEXT NOT NULL,
          "workspaceId" TEXT NOT NULL,
          "titleId" TEXT NOT NULL,
          "title" TEXT NOT NULL,
          "priority" "TaskBoardPriority" NOT NULL DEFAULT 'MEDIUM',
          "status" "TaskBoardStatus" NOT NULL DEFAULT 'TO_DO',
          "dueAt" TIMESTAMP(3) NOT NULL,
          "assignerId" TEXT NOT NULL,
          "assigneeId" TEXT NOT NULL,
          "reassignCount" INTEGER NOT NULL DEFAULT 0,
          "lastReassignNote" TEXT,
          "manualStatusSetById" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardTask_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardTask_titleId_fkey" FOREIGN KEY ("titleId") REFERENCES "TaskBoardTitle"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_workspaceId_idx" ON "TaskBoardTask"("workspaceId");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_assignerId_idx" ON "TaskBoardTask"("assignerId");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_assigneeId_idx" ON "TaskBoardTask"("assigneeId");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_status_idx" ON "TaskBoardTask"("status");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_dueAt_idx" ON "TaskBoardTask"("dueAt");`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardItem" (
          "id" TEXT NOT NULL,
          "taskId" TEXT NOT NULL,
          "text" TEXT NOT NULL,
          "description" TEXT,
          "isCompleted" BOOLEAN NOT NULL DEFAULT false,
          "isHighlighted" BOOLEAN NOT NULL DEFAULT false,
          "position" INTEGER NOT NULL DEFAULT 0,
          "completedAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardItem_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardItem_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "description" TEXT;`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "remark" TEXT;`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "assigneeId" TEXT;`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "status" "TaskBoardStatus" NOT NULL DEFAULT 'TO_DO';`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "reassignNote" TEXT;`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardItem_assigneeId_idx" ON "TaskBoardItem"("assigneeId");`,
        `UPDATE "TaskBoardItem" i
         SET "assigneeId" = t."assigneeId",
             "remark" = COALESCE(i."remark", i."description"),
             "status" = CASE
               WHEN i."isCompleted" = true THEN 'COMPLETED'::"TaskBoardStatus"
               ELSE t."status"
             END
         FROM "TaskBoardTask" t
         WHERE i."taskId" = t."id" AND i."assigneeId" IS NULL;`,
        `INSERT INTO "TaskBoardItem" ("id", "taskId", "text", "assigneeId", "status", "isCompleted", "isHighlighted", "position")
         SELECT
           md5(random()::text || clock_timestamp()::text || t."id"),
           t."id",
           t."title",
           t."assigneeId",
           t."status",
           (t."status" = 'COMPLETED'::"TaskBoardStatus"),
           false,
           0
         FROM "TaskBoardTask" t
         WHERE NOT EXISTS (
           SELECT 1 FROM "TaskBoardItem" i WHERE i."taskId" = t."id"
         );`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardItem_taskId_idx" ON "TaskBoardItem"("taskId");`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardHistory" (
          "id" TEXT NOT NULL,
          "taskId" TEXT NOT NULL,
          "actorId" TEXT NOT NULL,
          "action" TEXT NOT NULL,
          "note" TEXT,
          "changedItems" JSONB,
          "fromStatus" TEXT,
          "toStatus" TEXT,
          "fromAssigneeId" TEXT,
          "toAssigneeId" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardHistory_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardHistory_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardHistory_taskId_idx" ON "TaskBoardHistory"("taskId");`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardReminderLog" (
          "id" TEXT NOT NULL,
          "taskId" TEXT NOT NULL,
          "assigneeId" TEXT NOT NULL,
          "dueAtSnapshot" TIMESTAMP(3) NOT NULL,
          "reminderKey" TEXT NOT NULL,
          "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardReminderLog_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardReminderLog_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardReminderLog_taskId_assigneeId_dueAtSnapshot_reminderKey_key"
          ON "TaskBoardReminderLog"("taskId", "assigneeId", "dueAtSnapshot", "reminderKey");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardReminderLog_taskId_idx" ON "TaskBoardReminderLog"("taskId");`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardReport" (
          "id" TEXT NOT NULL,
          "taskId" TEXT NOT NULL,
          "submitterId" TEXT NOT NULL,
          "summary" TEXT NOT NULL,
          "attachments" JSONB,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardReport_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardReport_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `ALTER TABLE "TaskBoardTask" ADD COLUMN IF NOT EXISTS "projectId" TEXT;`,
        `ALTER TABLE "TaskBoardTask" ADD COLUMN IF NOT EXISTS "basePriority" "TaskBoardPriority";`,
        `UPDATE "TaskBoardTask" SET "basePriority" = "priority" WHERE "basePriority" IS NULL;`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "approvedAt" TIMESTAMP(3);`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "dueAt" TIMESTAMP(3);`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "allottedMinutes" INTEGER;`,
        `ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "forwardHistory" JSONB NOT NULL DEFAULT '[]'::jsonb;`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardUserTimer" (
          "id" TEXT NOT NULL,
          "taskId" TEXT NOT NULL,
          "userId" TEXT NOT NULL,
          "startedAt" TIMESTAMP(3),
          "endedAt" TIMESTAMP(3),
          "accumulatedSeconds" INTEGER NOT NULL DEFAULT 0,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardUserTimer_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardUserTimer_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardUserTimer_taskId_userId_key" ON "TaskBoardUserTimer"("taskId", "userId");`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardSettings" (
          "id" TEXT NOT NULL,
          "workspaceId" TEXT NOT NULL,
          "lowToMediumValue" INTEGER,
          "lowToMediumUnit" TEXT DEFAULT 'HOURS',
          "mediumToHighValue" INTEGER,
          "mediumToHighUnit" TEXT DEFAULT 'HOURS',
          "highToUrgentValue" INTEGER,
          "highToUrgentUnit" TEXT DEFAULT 'HOURS',
          "limitLow" INTEGER,
          "limitMedium" INTEGER,
          "limitHigh" INTEGER,
          "limitUrgent" INTEGER,
          "updatedById" TEXT,
          "updatedByName" TEXT,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardSettings_pkey" PRIMARY KEY ("id")
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardSettings_workspaceId_key" ON "TaskBoardSettings"("workspaceId");`,
        `ALTER TABLE "TaskBoardSettings" ADD COLUMN IF NOT EXISTS "lowToMediumDaysValue" INTEGER;`,
        `ALTER TABLE "TaskBoardSettings" ADD COLUMN IF NOT EXISTS "mediumToHighDaysValue" INTEGER;`,
        `ALTER TABLE "TaskBoardSettings" ADD COLUMN IF NOT EXISTS "highToUrgentDaysValue" INTEGER;`,
        `CREATE TABLE IF NOT EXISTS "TaskBoardAutoPriorityAlertLog" (
          "id" TEXT NOT NULL,
          "taskId" TEXT NOT NULL,
          "priority" "TaskBoardPriority" NOT NULL,
          "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TaskBoardAutoPriorityAlertLog_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TaskBoardAutoPriorityAlertLog_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardAutoPriorityAlertLog_taskId_priority_key"
          ON "TaskBoardAutoPriorityAlertLog"("taskId", "priority");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_projectId_idx" ON "TaskBoardTask"("projectId");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardTask_workspaceId_createdAt_idx" ON "TaskBoardTask"("workspaceId", "createdAt" DESC);`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardItem_taskId_assigneeId_idx" ON "TaskBoardItem"("taskId", "assigneeId");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardItem_taskId_status_idx" ON "TaskBoardItem"("taskId", "status");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardReport_taskId_idx" ON "TaskBoardReport"("taskId");`,
        `CREATE INDEX IF NOT EXISTS "TaskBoardReport_submitterId_idx" ON "TaskBoardReport"("submitterId");`,
        `UPDATE "TaskBoardItem" i
         SET "status" = 'REVIEW'::"TaskBoardStatus"
         FROM "TaskBoardReport" r, "TaskBoardTask" t
         WHERE r."taskId" = i."taskId"
           AND t."id" = i."taskId"
           AND r."submitterId" <> t."assignerId"
           AND COALESCE(i."assigneeId", t."assigneeId") = r."submitterId"
           AND i."status" IN ('TO_DO'::"TaskBoardStatus", 'IN_PROGRESS'::"TaskBoardStatus");`,
        `UPDATE "TaskBoardItem" i
         SET "status" = 'REVIEW'::"TaskBoardStatus"
         WHERE i."status" = 'IN_PROGRESS'::"TaskBoardStatus"
           AND i."isCompleted" = true
           AND NOT EXISTS (
             SELECT 1 FROM "TaskBoardItem" other
             WHERE other."taskId" = i."taskId"
               AND COALESCE(other."assigneeId", '') = COALESCE(i."assigneeId", '')
               AND other."isCompleted" = false
           );`,
        `UPDATE "TaskBoardTask" t
         SET "status" = 'REVIEW'::"TaskBoardStatus",
             "updatedAt" = CURRENT_TIMESTAMP
         WHERE t."status" IN ('IN_PROGRESS'::"TaskBoardStatus", 'COMPLETED'::"TaskBoardStatus")
           AND EXISTS (
             SELECT 1 FROM "TaskBoardItem" i
             WHERE i."taskId" = t."id"
               AND (
                 i."status" = 'REVIEW'::"TaskBoardStatus"
                 OR (
                   i."status" = 'COMPLETED'::"TaskBoardStatus"
                   AND i."approvedAt" IS NULL
                   AND COALESCE(i."assigneeId", t."assigneeId", '') <> t."assignerId"
                 )
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM "TaskBoardItem" i
             WHERE i."taskId" = t."id"
               AND i."status" NOT IN ('REVIEW'::"TaskBoardStatus", 'COMPLETED'::"TaskBoardStatus")
           );`,
        `UPDATE "TaskBoardTask" t
         SET "status" = 'REVIEW'::"TaskBoardStatus",
             "updatedAt" = CURRENT_TIMESTAMP
         WHERE t."status" = 'COMPLETED'::"TaskBoardStatus"
           AND EXISTS (
             SELECT 1 FROM "TaskBoardItem" i
             WHERE i."taskId" = t."id"
               AND i."status" IN ('REVIEW'::"TaskBoardStatus", 'COMPLETED'::"TaskBoardStatus")
               AND i."approvedAt" IS NULL
               AND COALESCE(i."assigneeId", t."assigneeId", '') <> t."assignerId"
           );`,
        `ALTER TABLE "TaskBoardTask" ALTER COLUMN "titleId" DROP NOT NULL;`,
        `ALTER TABLE "TaskBoardTask" ALTER COLUMN "title" DROP NOT NULL;`,
      ];

      for (const sql of statements) {
        await prisma.$executeRawUnsafe(sql);
      }
    })().catch((err) => {
      schemaReadyPromise = null;
      throw err;
    });
  }
  await schemaReadyPromise;
}
