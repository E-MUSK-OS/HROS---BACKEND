-- SQL Migration: Add holidays table for company-wide holiday management
-- Target: Neon Postgres

CREATE TABLE IF NOT EXISTS "holidays" (
  "id" TEXT NOT NULL,
  "holiday_date" DATE NOT NULL,
  "reason" TEXT NOT NULL,
  "is_paid" BOOLEAN NOT NULL DEFAULT true,
  "created_by" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "holidays_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "holidays_holiday_date_key" UNIQUE ("holiday_date"),
  CONSTRAINT "holidays_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "holidays_holiday_date_idx" ON "holidays" ("holiday_date");
CREATE INDEX IF NOT EXISTS "holidays_created_by_idx" ON "holidays" ("created_by");
