import { prisma } from './prisma';

let holidaysSchemaReady = false;

/**
 * Ensures the `holidays` table and indexes exist in Postgres without breaking existing data.
 */
export async function ensureHolidaysSchema(): Promise<void> {
  if (holidaysSchemaReady) return;

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "holidays" (
      "id" TEXT NOT NULL,
      "workspace_id" TEXT,
      "holiday_date" DATE NOT NULL,
      "reason" TEXT NOT NULL,
      "is_paid" BOOLEAN NOT NULL DEFAULT true,
      "created_by" TEXT,
      "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "holidays_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "holidays_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
    );
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE "holidays" ADD COLUMN IF NOT EXISTS "workspace_id" TEXT;
  `);

  await prisma.$executeRawUnsafe(`
    UPDATE "holidays" h
    SET "workspace_id" = COALESCE(u."adminId", u."id")
    FROM "User" u
    WHERE h."created_by" = u."id"
      AND h."workspace_id" IS NULL;
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE "holidays" DROP CONSTRAINT IF EXISTS "holidays_holiday_date_key";
  `);

  await prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "holidays_workspace_date_key"
    ON "holidays" ("workspace_id", "holiday_date");
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "holidays_workspace_id_idx"
    ON "holidays" ("workspace_id");
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "holidays_holiday_date_idx"
    ON "holidays" ("holiday_date");
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "holidays_created_by_idx"
    ON "holidays" ("created_by");
  `);

  holidaysSchemaReady = true;
}
