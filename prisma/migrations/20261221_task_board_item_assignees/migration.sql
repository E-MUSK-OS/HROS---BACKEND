-- Per-item assignee, remark, status, and reassignNote on TaskBoardItem
ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "remark" TEXT;
ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "assigneeId" TEXT;
ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "status" "TaskBoardStatus" NOT NULL DEFAULT 'TO_DO';
ALTER TABLE "TaskBoardItem" ADD COLUMN IF NOT EXISTS "reassignNote" TEXT;
CREATE INDEX IF NOT EXISTS "TaskBoardItem_assigneeId_idx" ON "TaskBoardItem"("assigneeId");

-- Backfill existing items from their parent TaskBoardTask
UPDATE "TaskBoardItem" i
SET "assigneeId" = t."assigneeId",
    "remark" = COALESCE(i."remark", i."description"),
    "status" = CASE
      WHEN i."isCompleted" = true THEN 'COMPLETED'::"TaskBoardStatus"
      ELSE t."status"
    END
FROM "TaskBoardTask" t
WHERE i."taskId" = t."id" AND i."assigneeId" IS NULL;

-- Ensure any task with 0 items gets 1 item using its title
INSERT INTO "TaskBoardItem" ("id", "taskId", "text", "assigneeId", "status", "isCompleted", "isHighlighted", "position")
SELECT
  gen_random_uuid()::text,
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
);
