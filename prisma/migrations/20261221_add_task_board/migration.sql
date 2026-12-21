-- Task Board feature migration (isolated from existing Task table)
DO $$ BEGIN
    CREATE TYPE "TaskBoardStatus" AS ENUM ('TO_DO', 'IN_PROGRESS', 'REVIEW', 'REASSIGNED', 'COMPLETED');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE "TaskBoardPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "TaskBoardTitle" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "normalizedTitle" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskBoardTitle_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardTitle_workspaceId_normalizedTitle_key"
    ON "TaskBoardTitle"("workspaceId", "normalizedTitle");
CREATE INDEX IF NOT EXISTS "TaskBoardTitle_workspaceId_idx"
    ON "TaskBoardTitle"("workspaceId");

CREATE TABLE IF NOT EXISTS "TaskBoardTask" (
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
);

CREATE INDEX IF NOT EXISTS "TaskBoardTask_workspaceId_idx" ON "TaskBoardTask"("workspaceId");
CREATE INDEX IF NOT EXISTS "TaskBoardTask_assignerId_idx" ON "TaskBoardTask"("assignerId");
CREATE INDEX IF NOT EXISTS "TaskBoardTask_assigneeId_idx" ON "TaskBoardTask"("assigneeId");
CREATE INDEX IF NOT EXISTS "TaskBoardTask_status_idx" ON "TaskBoardTask"("status");
CREATE INDEX IF NOT EXISTS "TaskBoardTask_dueAt_idx" ON "TaskBoardTask"("dueAt");

CREATE TABLE IF NOT EXISTS "TaskBoardItem" (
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
);

CREATE INDEX IF NOT EXISTS "TaskBoardItem_taskId_idx" ON "TaskBoardItem"("taskId");

CREATE TABLE IF NOT EXISTS "TaskBoardHistory" (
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
);

CREATE INDEX IF NOT EXISTS "TaskBoardHistory_taskId_idx" ON "TaskBoardHistory"("taskId");

CREATE TABLE IF NOT EXISTS "TaskBoardReminderLog" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "assigneeId" TEXT NOT NULL,
    "dueAtSnapshot" TIMESTAMP(3) NOT NULL,
    "reminderKey" TEXT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskBoardReminderLog_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TaskBoardReminderLog_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "TaskBoardTask"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TaskBoardReminderLog_taskId_assigneeId_dueAtSnapshot_reminderKey_key"
    ON "TaskBoardReminderLog"("taskId", "assigneeId", "dueAtSnapshot", "reminderKey");
CREATE INDEX IF NOT EXISTS "TaskBoardReminderLog_taskId_idx" ON "TaskBoardReminderLog"("taskId");
