"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ensureAttendanceSchema = ensureAttendanceSchema;
exports.normalizeDeviceEmployeeId = normalizeDeviceEmployeeId;
const prisma_1 = require("./prisma");
let attendanceSchemaReady = false;
/**
 * Ensures deviceEmployeeId columns, company-scoped unique index, and
 * biometric attendance tables exist without breaking existing data.
 */
async function ensureAttendanceSchema() {
    if (attendanceSchemaReady)
        return;
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "User"
    ADD COLUMN IF NOT EXISTS "deviceEmployeeId" VARCHAR(50);
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "Invitation"
    ADD COLUMN IF NOT EXISTS "deviceEmployeeId" VARCHAR(50);
  `);
    // Company-scoped uniqueness for non-deleted users with a configured deviceEmployeeId
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "User_company_deviceEmployeeId_unique"
    ON "User" (COALESCE("adminId", "id"), "deviceEmployeeId")
    WHERE "deviceEmployeeId" IS NOT NULL AND "isDeleted" = false;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "User_deviceEmployeeId_idx"
    ON "User" ("deviceEmployeeId");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "Invitation_deviceEmployeeId_idx"
    ON "Invitation" ("deviceEmployeeId");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "AttendanceImportBatch" (
      "id" TEXT NOT NULL,
      "companyAdminId" TEXT NOT NULL,
      "uploadedById" TEXT NOT NULL,
      "fileName" TEXT NOT NULL,
      "fileHash" TEXT NOT NULL,
      "month" INTEGER NOT NULL,
      "year" INTEGER NOT NULL,
      "totalEmployeesInSheet" INTEGER NOT NULL DEFAULT 0,
      "matchedEmployeesCount" INTEGER NOT NULL DEFAULT 0,
      "unmatchedEmployeesCount" INTEGER NOT NULL DEFAULT 0,
      "totalRecordsCount" INTEGER NOT NULL DEFAULT 0,
      "manualPunchCount" INTEGER NOT NULL DEFAULT 0,
      "flaggedRowsCount" INTEGER NOT NULL DEFAULT 0,
      "totalWorkedMinutes" INTEGER NOT NULL DEFAULT 0,
      "totalOvertimeMinutes" INTEGER NOT NULL DEFAULT 0,
      "status" TEXT NOT NULL DEFAULT 'COMMITTED',
      "summaryJson" JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "AttendanceImportBatch_pkey" PRIMARY KEY ("id")
    );
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AttendanceImportBatch_companyAdminId_idx"
    ON "AttendanceImportBatch" ("companyAdminId");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AttendanceImportBatch_fileHash_idx"
    ON "AttendanceImportBatch" ("fileHash");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AttendanceImportBatch_year_month_idx"
    ON "AttendanceImportBatch" ("year", "month");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "AttendanceRecord" (
      "id" TEXT NOT NULL,
      "companyAdminId" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "batchId" TEXT NOT NULL,
      "deviceEmployeeId" VARCHAR(50) NOT NULL,
      "attendanceDate" TEXT NOT NULL,
      "month" INTEGER NOT NULL,
      "year" INTEGER NOT NULL,
      "shift" TEXT,
      "inTime" TEXT,
      "inDevice" TEXT,
      "outTime" TEXT,
      "outDevice" TEXT,
      "totalMinutes" INTEGER NOT NULL DEFAULT 0,
      "totalHrsFormatted" TEXT,
      "overtimeMinutes" INTEGER NOT NULL DEFAULT 0,
      "overtimeHrsFormatted" TEXT,
      "rawStatus" TEXT NOT NULL,
      "normalizedStatus" TEXT NOT NULL,
      "isManualPunch" BOOLEAN NOT NULL DEFAULT false,
      "manualPunchFields" JSONB,
      "missingInPunch" BOOLEAN NOT NULL DEFAULT false,
      "missingOutPunch" BOOLEAN NOT NULL DEFAULT false,
      "punchEventsJson" JSONB,
      "rowCountForDate" INTEGER NOT NULL DEFAULT 1,
      "needsReview" BOOLEAN NOT NULL DEFAULT false,
      "reviewReason" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "AttendanceRecord_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "AttendanceRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "AttendanceRecord_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "AttendanceImportBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "AttendanceRecord_userId_attendanceDate_key"
    ON "AttendanceRecord" ("userId", "attendanceDate");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AttendanceRecord_companyAdminId_idx"
    ON "AttendanceRecord" ("companyAdminId");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AttendanceRecord_userId_year_month_idx"
    ON "AttendanceRecord" ("userId", "year", "month");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AttendanceRecord_deviceEmployeeId_idx"
    ON "AttendanceRecord" ("deviceEmployeeId");
  `);
    attendanceSchemaReady = true;
}
/**
 * Normalizes a punching-machine Employee ID by trimming whitespace while
 * strictly preserving leading zeros and case/characters.
 */
function normalizeDeviceEmployeeId(raw) {
    if (raw === undefined || raw === null)
        return null;
    const trimmed = String(raw).trim();
    return trimmed.length > 0 ? trimmed : null;
}
