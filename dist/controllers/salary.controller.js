"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SalaryController = exports.calculateSalaryFields = void 0;
exports.ensureSalaryTable = ensureSalaryTable;
const crypto_1 = require("crypto");
const prisma_1 = require("../database/prisma");
const audit_service_1 = require("../services/audit.service");
const notification_service_1 = require("../services/notification.service");
const client_1 = require("@prisma/client");
const salaryCalculation_service_1 = require("../services/salaryCalculation.service");
Object.defineProperty(exports, "calculateSalaryFields", { enumerable: true, get: function () { return salaryCalculation_service_1.calculateSalaryFields; } });
const ensureAttendanceSchema_1 = require("../database/ensureAttendanceSchema");
const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];
let salaryTableInitialized = false;
const SALARY_SELECT_COLUMNS = `"id", "userId", "adminId", "month", "year", "basicSalary", "dailyHours", "monthlyHours", "workedHours", "sheetUploaded", "perHourRate", "overtimeHours", "overtimePay", "fullLeaveDays", "halfDays", "lessHours", "otherDeduction", "totalDeduction", "bonus", "netSalary", "status", "remarks", "paidAt", "createdAt", "updatedAt"`;
async function ensureSalaryTable() {
    if (salaryTableInitialized)
        return;
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "SalaryRecord" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "adminId" TEXT,
      "month" INTEGER NOT NULL,
      "year" INTEGER NOT NULL,
      "basicSalary" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "dailyHours" DOUBLE PRECISION NOT NULL DEFAULT 8,
      "monthlyHours" DOUBLE PRECISION NOT NULL DEFAULT 240,
      "workedHours" DOUBLE PRECISION,
      "sheetUploaded" BOOLEAN NOT NULL DEFAULT false,
      "perHourRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "overtimeHours" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "overtimePay" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "fullLeaveDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "halfDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "lessHours" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "otherDeduction" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "totalDeduction" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "bonus" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "netSalary" DOUBLE PRECISION NOT NULL DEFAULT 0,
      "status" TEXT NOT NULL DEFAULT 'PENDING',
      "remarks" TEXT,
      "paidAt" TIMESTAMP(3),
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "SalaryRecord_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "SalaryRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "SalaryRecord"
    ADD COLUMN IF NOT EXISTS "dailyHours" DOUBLE PRECISION NOT NULL DEFAULT 8;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "SalaryRecord"
    ADD COLUMN IF NOT EXISTS "workedHours" DOUBLE PRECISION;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "SalaryRecord"
    ADD COLUMN IF NOT EXISTS "sheetUploaded" BOOLEAN NOT NULL DEFAULT false;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "User"
    ADD COLUMN IF NOT EXISTS "basicSalary" DOUBLE PRECISION NOT NULL DEFAULT 0;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    ALTER TABLE "User"
    ADD COLUMN IF NOT EXISTS "dailyHours" DOUBLE PRECISION NOT NULL DEFAULT 8;
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "SalaryRecord_userId_month_year_key"
    ON "SalaryRecord"("userId", "month", "year");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "SalaryRecord_adminId_idx"
    ON "SalaryRecord"("adminId");
  `);
    await prisma_1.prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "SalaryRecord_year_month_idx"
    ON "SalaryRecord"("year", "month");
  `);
    salaryTableInitialized = true;
}
class SalaryController {
    // Get salary list (Admin sees all company users; User sees only their own read-only salary + history)
    static async listSalaries(req, res, next) {
        try {
            await ensureSalaryTable();
            const authUser = req.user;
            const now = new Date();
            const month = Math.min(12, Math.max(1, parseInt(req.query.month, 10) || now.getMonth() + 1));
            const year = Math.min(2100, Math.max(2000, parseInt(req.query.year, 10) || now.getFullYear()));
            const rawSearch = req.query.search;
            const search = rawSearch && rawSearch !== 'undefined' ? rawSearch.trim() : '';
            const department = req.query.department;
            const isAdminOrSuper = authUser.role === client_1.Role.ADMIN || Boolean(authUser.isSuperAdmin);
            // Month date boundaries for approved leave reference counts
            const monthStart = new Date(year, month - 1, 1, 0, 0, 0, 0);
            const monthEnd = new Date(year, month, 0, 23, 59, 59, 999);
            const userConditions = [
                { status: { not: client_1.AccountStatus.SUSPENDED } },
                { isDeleted: false },
            ];
            if (!isAdminOrSuper) {
                userConditions.push({ id: authUser.userId });
            }
            else {
                userConditions.push({ role: client_1.Role.USER });
                if (!authUser.isSuperAdmin) {
                    userConditions.push({ adminId: authUser.userId });
                }
                else {
                    userConditions.push({ isSuperAdmin: false });
                }
            }
            if (department && department !== 'undefined' && department !== 'ALL' && department.trim()) {
                userConditions.push({ department: department.trim() });
            }
            if (search) {
                userConditions.push({
                    OR: [
                        { fullName: { contains: search, mode: 'insensitive' } },
                        { email: { contains: search, mode: 'insensitive' } },
                        { userCode: { contains: search, mode: 'insensitive' } },
                        { department: { contains: search, mode: 'insensitive' } },
                        { jobTitle: { contains: search, mode: 'insensitive' } },
                    ],
                });
            }
            const users = await prisma_1.prisma.user.findMany({
                where: { AND: userConditions },
                select: {
                    id: true,
                    fullName: true,
                    email: true,
                    userCode: true,
                    role: true,
                    status: true,
                    department: true,
                    jobTitle: true,
                    avatarUrl: true,
                    createdAt: true,
                },
                orderBy: { fullName: 'asc' },
            });
            const userIds = users.map((u) => u.id);
            let monthRecords = [];
            let latestRecords = [];
            let approvedLeaves = [];
            let userSalaryConfigs = [];
            let userHistory = [];
            let attendanceByUser = new Map();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const monthHolidays = await (0, salaryCalculation_service_1.getHolidaysForMonth)(month, year);
            const paidHolidayCount = monthHolidays.filter((h) => h.isPaid).length;
            const daysInMonth = new Date(year, month, 0).getDate() || 30;
            if (userIds.length > 0) {
                const [monthRows, latestRows, leaveRows, userSalRows, attRows] = await Promise.all([
                    prisma_1.prisma.$queryRawUnsafe(`SELECT ${SALARY_SELECT_COLUMNS} FROM "SalaryRecord" WHERE "month" = $1 AND "year" = $2 AND "userId" = ANY($3::text[])`, month, year, userIds),
                    prisma_1.prisma.$queryRawUnsafe(`SELECT DISTINCT ON ("userId") ${SALARY_SELECT_COLUMNS} FROM "SalaryRecord" WHERE "userId" = ANY($1::text[]) ORDER BY "userId", "year" DESC, "month" DESC`, userIds),
                    prisma_1.prisma.leaveRequest.findMany({
                        where: {
                            userId: { in: userIds },
                            status: client_1.LeaveStatus.APPROVED,
                            startDate: { lte: monthEnd },
                            endDate: { gte: monthStart },
                        },
                        select: {
                            userId: true,
                            leaveType: true,
                            startDate: true,
                            endDate: true,
                        },
                    }),
                    prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "basicSalary", "dailyHours" FROM "User" WHERE "id" = ANY($1::text[])`, userIds),
                    prisma_1.prisma.$queryRawUnsafe(`SELECT "userId", "attendanceDate", "totalMinutes", "overtimeMinutes", "normalizedStatus", "rawStatus", "inTime", "outTime"
             FROM "AttendanceRecord"
             WHERE "month" = $1 AND "year" = $2 AND "userId" = ANY($3::text[])`, month, year, userIds),
                ]);
                monthRecords = monthRows;
                latestRecords = latestRows;
                approvedLeaves = leaveRows;
                userSalaryConfigs = userSalRows;
                for (const ar of attRows) {
                    const list = attendanceByUser.get(ar.userId) || [];
                    list.push(ar);
                    attendanceByUser.set(ar.userId, list);
                }
                if (!isAdminOrSuper) {
                    const rawHistory = await prisma_1.prisma.$queryRawUnsafe(`SELECT ${SALARY_SELECT_COLUMNS} FROM "SalaryRecord" WHERE "userId" = $1 ORDER BY "year" DESC, "month" DESC`, authUser.userId);
                    const mySalCfg = userSalRows[0];
                    const myBasic = mySalCfg ? Number(mySalCfg.basicSalary) || 0 : 0;
                    const myDaily = mySalCfg && Number(mySalCfg.dailyHours) > 0 ? Number(mySalCfg.dailyHours) : 8;
                    userHistory = rawHistory.map((h) => {
                        if (h.sheetUploaded)
                            return h;
                        const recalc = (0, salaryCalculation_service_1.calculateSalaryFields)({
                            month: Number(h.month) || month,
                            year: Number(h.year) || year,
                            basicSalary: myBasic > 0 ? myBasic : Number(h.basicSalary) || 0,
                            dailyHours: mySalCfg ? myDaily : Number(h.dailyHours) || 8,
                            workedHours: null,
                            overtimeHours: 0,
                            fullLeaveDays: 0,
                            halfDays: 0,
                            lessHours: 0,
                            otherDeduction: Number(h.otherDeduction) || 0,
                            bonus: Number(h.bonus) || 0,
                        });
                        return {
                            ...h,
                            ...recalc,
                        };
                    });
                }
            }
            const monthMap = new Map(monthRecords.map((r) => [r.userId, r]));
            const latestMap = new Map(latestRecords.map((r) => [r.userId, r]));
            const userSalMap = new Map(userSalaryConfigs.map((r) => [r.id, r]));
            // Compute approved leaves & half-days per user within the selected month
            const leaveSummaryMap = new Map();
            for (const lv of approvedLeaves) {
                const entry = leaveSummaryMap.get(lv.userId) || { fullLeaveDays: 0, halfDays: 0 };
                const clampedStart = new Date(Math.max(new Date(lv.startDate).getTime(), monthStart.getTime()));
                const clampedEnd = new Date(Math.min(new Date(lv.endDate).getTime(), monthEnd.getTime()));
                const startDay = new Date(clampedStart.getFullYear(), clampedStart.getMonth(), clampedStart.getDate()).getTime();
                const endDay = new Date(clampedEnd.getFullYear(), clampedEnd.getMonth(), clampedEnd.getDate()).getTime();
                const days = Math.max(1, Math.round((endDay - startDay) / (1000 * 60 * 60 * 24)) + 1);
                if ((lv.leaveType || '').toLowerCase().includes('half')) {
                    entry.halfDays += days;
                }
                else {
                    entry.fullLeaveDays += days;
                }
                leaveSummaryMap.set(lv.userId, entry);
            }
            const items = users.map((u) => {
                const saved = monthMap.get(u.id);
                const prev = latestMap.get(u.id);
                const userSal = userSalMap.get(u.id);
                const lvSummary = leaveSummaryMap.get(u.id) || { fullLeaveDays: 0, halfDays: 0 };
                const profileBasic = userSal ? Number(userSal.basicSalary) || 0 : 0;
                const profileDaily = userSal && Number(userSal.dailyHours) > 0 ? Number(userSal.dailyHours) : 8;
                if (saved) {
                    // Always reflect latest basicSalary & dailyHours configured on Team Member Edit if set (>0)
                    const effectiveBasic = profileBasic > 0 ? profileBasic : Number(saved.basicSalary) || 0;
                    const effectiveDaily = userSal ? profileDaily : Number(saved.dailyHours) || 8;
                    const hasSheetData = Boolean(saved.sheetUploaded);
                    const userAttendance = attendanceByUser.get(u.id) || [];
                    const holidayAdjustedMonthlyHours = (0, salaryCalculation_service_1.round2)(Math.max(0, effectiveDaily * daysInMonth - paidHolidayCount * effectiveDaily));
                    const recalc = hasSheetData && saved.status !== 'PAID' && userAttendance.length > 0
                        ? (0, salaryCalculation_service_1.calculateMonthlySalaryWithHolidays)({
                            month,
                            year,
                            basicSalary: effectiveBasic,
                            dailyHours: effectiveDaily,
                            attendanceRecords: userAttendance,
                            holidays: monthHolidays,
                            otherDeduction: Number(saved.otherDeduction) || 0,
                            bonus: Number(saved.bonus) || 0,
                        })
                        : (0, salaryCalculation_service_1.calculateSalaryFields)({
                            month,
                            year,
                            basicSalary: effectiveBasic,
                            dailyHours: effectiveDaily,
                            monthlyHours: saved.status === 'PAID' && saved.monthlyHours !== undefined
                                ? Number(saved.monthlyHours)
                                : holidayAdjustedMonthlyHours,
                            workedHours: hasSheetData && saved.workedHours !== undefined ? saved.workedHours : null,
                            overtimeHours: hasSheetData ? Number(saved.overtimeHours) || 0 : 0,
                            fullLeaveDays: 0,
                            halfDays: 0,
                            lessHours: 0,
                            otherDeduction: Number(saved.otherDeduction) || 0,
                            bonus: Number(saved.bonus) || 0,
                        });
                    return {
                        user: u,
                        approvedLeaveDays: lvSummary.fullLeaveDays,
                        approvedHalfDays: lvSummary.halfDays,
                        salary: {
                            ...saved,
                            ...recalc,
                            isSaved: true,
                        },
                    };
                }
                const defaultBasic = profileBasic > 0 ? profileBasic : prev ? Number(prev.basicSalary) || 0 : 0;
                const defaultDailyHours = userSal ? profileDaily : prev ? Number(prev.dailyHours) || 8 : 8;
                const defaultMonthlyHours = (0, salaryCalculation_service_1.round2)(Math.max(0, defaultDailyHours * daysInMonth - paidHolidayCount * defaultDailyHours));
                const calculated = (0, salaryCalculation_service_1.calculateSalaryFields)({
                    month,
                    year,
                    basicSalary: defaultBasic,
                    dailyHours: defaultDailyHours,
                    monthlyHours: defaultMonthlyHours,
                    workedHours: null,
                    overtimeHours: 0,
                    fullLeaveDays: 0,
                    halfDays: 0,
                    lessHours: 0,
                    otherDeduction: 0,
                    bonus: 0,
                });
                return {
                    user: u,
                    approvedLeaveDays: lvSummary.fullLeaveDays,
                    approvedHalfDays: lvSummary.halfDays,
                    salary: {
                        id: null,
                        userId: u.id,
                        month,
                        year,
                        ...calculated,
                        status: 'PENDING',
                        remarks: '',
                        paidAt: null,
                        isSaved: false,
                    },
                };
            });
            const departments = Array.from(new Set(users.map((u) => u.department?.trim()).filter((d) => Boolean(d)))).sort();
            res.json({
                success: true,
                data: {
                    month,
                    year,
                    items,
                    departments,
                    history: userHistory,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Save / update a user's salary record for a specific month & year
    static async upsertSalary(req, res, next) {
        try {
            await ensureSalaryTable();
            const authUser = req.user;
            const targetUserId = req.params.userId;
            const targetUser = await prisma_1.prisma.user.findUnique({
                where: { id: targetUserId },
                select: { id: true, fullName: true, adminId: true, role: true, isDeleted: true },
            });
            if (!targetUser || targetUser.isDeleted) {
                res.status(404).json({ success: false, error: { message: 'User not found' } });
                return;
            }
            if (!authUser.isSuperAdmin && targetUser.adminId !== authUser.userId) {
                res.status(403).json({ success: false, error: { message: 'Access denied for this employee.' } });
                return;
            }
            const { month, year, basicSalary, dailyHours, workedHours, overtimeHours, fullLeaveDays, halfDays, lessHours, otherDeduction, bonus, status, remarks, } = req.body;
            const calc = (0, salaryCalculation_service_1.calculateSalaryFields)({
                month,
                year,
                basicSalary,
                dailyHours: dailyHours ?? 8,
                workedHours,
                overtimeHours,
                fullLeaveDays,
                halfDays,
                lessHours,
                otherDeduction,
                bonus,
            });
            const cleanStatus = status === 'PAID' ? 'PAID' : 'PENDING';
            const paidAt = cleanStatus === 'PAID' ? new Date() : null;
            const cleanRemarks = remarks ? String(remarks).trim() : null;
            const sheetUploaded = false;
            const newId = (0, crypto_1.randomUUID)();
            const existingRows = await prisma_1.prisma.$queryRawUnsafe(`SELECT "status", "sheetUploaded" FROM "SalaryRecord" WHERE "userId" = $1 AND "month" = $2 AND "year" = $3 LIMIT 1`, targetUserId, month, year);
            const previousStatus = existingRows[0]?.status;
            const hasUploadedSheet = Boolean(existingRows[0]?.sheetUploaded);
            if (previousStatus === 'PAID') {
                res.status(400).json({
                    success: false,
                    error: {
                        message: 'Salary has already been marked as PAID and cannot be changed.',
                    },
                });
                return;
            }
            if (cleanStatus === 'PAID' && !hasUploadedSheet) {
                res.status(400).json({
                    success: false,
                    error: {
                        message: 'Please upload the punching sheet for this employee and month before marking salary as PAID.',
                    },
                });
                return;
            }
            const rows = await prisma_1.prisma.$queryRawUnsafe(`
        INSERT INTO "SalaryRecord" (
          "id", "userId", "adminId", "month", "year",
          "basicSalary", "dailyHours", "monthlyHours", "workedHours", "sheetUploaded", "perHourRate",
          "overtimeHours", "overtimePay",
          "fullLeaveDays", "halfDays", "lessHours", "otherDeduction", "totalDeduction",
          "bonus", "netSalary", "status", "remarks", "paidAt", "createdAt", "updatedAt"
        )
        VALUES (
          $1, $2, $3, $4, $5,
          $6, $7, $8, $9, $10, $11,
          $12, $13,
          $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, NOW(), NOW()
        )
        ON CONFLICT ("userId", "month", "year")
        DO UPDATE SET
          "adminId" = EXCLUDED."adminId",
          "basicSalary" = EXCLUDED."basicSalary",
          "dailyHours" = EXCLUDED."dailyHours",
          "monthlyHours" = EXCLUDED."monthlyHours",
          "workedHours" = EXCLUDED."workedHours",
          "sheetUploaded" = COALESCE("SalaryRecord"."sheetUploaded", false) OR EXCLUDED."sheetUploaded",
          "perHourRate" = EXCLUDED."perHourRate",
          "overtimeHours" = EXCLUDED."overtimeHours",
          "overtimePay" = EXCLUDED."overtimePay",
          "fullLeaveDays" = EXCLUDED."fullLeaveDays",
          "halfDays" = EXCLUDED."halfDays",
          "lessHours" = EXCLUDED."lessHours",
          "otherDeduction" = EXCLUDED."otherDeduction",
          "totalDeduction" = EXCLUDED."totalDeduction",
          "bonus" = EXCLUDED."bonus",
          "netSalary" = EXCLUDED."netSalary",
          "status" = EXCLUDED."status",
          "remarks" = EXCLUDED."remarks",
          "paidAt" = CASE WHEN EXCLUDED."status" = 'PAID' THEN COALESCE("SalaryRecord"."paidAt", NOW()) ELSE NULL END,
          "updatedAt" = NOW()
        RETURNING ${SALARY_SELECT_COLUMNS};
        `, newId, targetUserId, targetUser.adminId || authUser.userId, month, year, calc.basicSalary, calc.dailyHours, calc.monthlyHours, calc.workedHours, sheetUploaded, calc.perHourRate, calc.overtimeHours, calc.overtimePay, calc.fullLeaveDays, calc.halfDays, calc.lessHours, calc.otherDeduction, calc.totalDeduction, calc.bonus, calc.netSalary, cleanStatus, cleanRemarks, paidAt);
            await audit_service_1.AuditService.log({
                actorId: authUser.userId,
                action: 'SALARY_UPDATED',
                entityType: 'SALARY',
                entityId: rows[0]?.id || newId,
                metadata: {
                    targetUserId,
                    targetUserName: targetUser.fullName,
                    month,
                    year,
                    netSalary: calc.netSalary,
                    status: cleanStatus,
                },
                req,
            });
            if (cleanStatus === 'PAID' && previousStatus !== 'PAID') {
                const monthLabel = MONTH_NAMES[(Number(month) || 1) - 1] || `Month ${month}`;
                const formattedNet = Number(calc.netSalary || 0).toLocaleString('en-IN', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                });
                await notification_service_1.NotificationService.create({
                    userId: targetUserId,
                    actorId: authUser.userId,
                    title: `Salary Paid — ${monthLabel} ${year}`,
                    message: `Your salary for ${monthLabel} ${year} (₹${formattedNet}) has been marked as paid.`,
                    type: client_1.NotificationType.SYSTEM_ALERT,
                    link: '/salary',
                    priority: 'HIGH',
                    metadata: {
                        salaryId: rows[0]?.id || newId,
                        month,
                        year,
                        netSalary: calc.netSalary,
                        status: 'PAID',
                    },
                });
            }
            res.json({
                success: true,
                data: {
                    salary: {
                        ...rows[0],
                        isSaved: true,
                    },
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Admin: Bulk import punching sheet rows (overtime, leaves, half days, less hours, bonus, other deduction)
    static async importPunchingSheet(req, res, next) {
        try {
            await ensureSalaryTable();
            const authUser = req.user;
            const { month, year, rows } = req.body;
            const userWhere = {
                role: client_1.Role.USER,
                status: { not: client_1.AccountStatus.SUSPENDED },
                isDeleted: false,
                ...(authUser.isSuperAdmin ? { isSuperAdmin: false } : { adminId: authUser.userId }),
            };
            const companyUsers = await prisma_1.prisma.user.findMany({
                where: userWhere,
                select: { id: true, fullName: true, email: true, userCode: true, adminId: true },
            });
            const userIds = companyUsers.map((u) => u.id);
            const userSalRows = userIds.length > 0
                ? await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "basicSalary", "dailyHours" FROM "User" WHERE "id" = ANY($1::text[])`, userIds)
                : [];
            const userSalMap = new Map(userSalRows.map((r) => [r.id, r]));
            const existingMonthRows = userIds.length > 0
                ? await prisma_1.prisma.$queryRawUnsafe(`SELECT ${SALARY_SELECT_COLUMNS} FROM "SalaryRecord" WHERE "month" = $1 AND "year" = $2 AND "userId" = ANY($3::text[])`, month, year, userIds)
                : [];
            const existingMap = new Map(existingMonthRows.map((r) => [r.userId, r]));
            const matchedUsers = [];
            const unmatchedIdentifiers = [];
            for (const row of rows) {
                const needle = String(row.identifier || '').trim().toLowerCase();
                if (!needle)
                    continue;
                const target = companyUsers.find((u) => (u.userCode && u.userCode.toLowerCase() === needle) ||
                    u.email.toLowerCase() === needle ||
                    u.fullName.toLowerCase() === needle);
                if (!target) {
                    unmatchedIdentifiers.push(row.identifier);
                    continue;
                }
                const salCfg = userSalMap.get(target.id);
                const existing = existingMap.get(target.id);
                const basicSalary = salCfg && Number(salCfg.basicSalary) > 0
                    ? Number(salCfg.basicSalary)
                    : existing
                        ? Number(existing.basicSalary) || 0
                        : 0;
                const dailyHours = salCfg && Number(salCfg.dailyHours) > 0
                    ? Number(salCfg.dailyHours)
                    : existing
                        ? Number(existing.dailyHours) || 8
                        : 8;
                const daysInMonth = new Date(year, month, 0).getDate() || 30;
                const monthlyHours = (0, salaryCalculation_service_1.round2)(dailyHours * daysInMonth);
                const autoOtFromWorked = row.overtimeHours === undefined && row.workedHours !== undefined && row.workedHours > monthlyHours
                    ? (0, salaryCalculation_service_1.round2)(row.workedHours - monthlyHours)
                    : undefined;
                const calc = (0, salaryCalculation_service_1.calculateSalaryFields)({
                    month,
                    year,
                    basicSalary,
                    dailyHours,
                    workedHours: row.workedHours ?? (existing?.workedHours !== undefined ? existing.workedHours : undefined),
                    overtimeHours: row.overtimeHours ?? autoOtFromWorked ?? Number(existing?.overtimeHours || 0),
                    fullLeaveDays: row.workedHours !== undefined ? 0 : (row.fullLeaveDays ?? Number(existing?.fullLeaveDays || 0)),
                    halfDays: row.workedHours !== undefined ? 0 : (row.halfDays ?? Number(existing?.halfDays || 0)),
                    lessHours: row.workedHours !== undefined ? 0 : (row.lessHours ?? Number(existing?.lessHours || 0)),
                    otherDeduction: row.otherDeduction ?? Number(existing?.otherDeduction || 0),
                    bonus: row.bonus ?? Number(existing?.bonus || 0),
                });
                const status = existing?.status === 'PAID' ? 'PAID' : 'PENDING';
                const remarks = row.remarks !== undefined ? row.remarks : existing?.remarks || null;
                const newId = (0, crypto_1.randomUUID)();
                await prisma_1.prisma.$executeRawUnsafe(`
          INSERT INTO "SalaryRecord" (
            "id", "userId", "adminId", "month", "year",
            "basicSalary", "dailyHours", "monthlyHours", "workedHours", "sheetUploaded", "perHourRate",
            "overtimeHours", "overtimePay",
            "fullLeaveDays", "halfDays", "lessHours", "otherDeduction", "totalDeduction",
            "bonus", "netSalary", "status", "remarks", "createdAt", "updatedAt"
          )
          VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9, true, $10,
            $11, $12,
            $13, $14, $15, $16, $17,
            $18, $19, $20, $21, NOW(), NOW()
          )
          ON CONFLICT ("userId", "month", "year")
          DO UPDATE SET
            "basicSalary" = EXCLUDED."basicSalary",
            "dailyHours" = EXCLUDED."dailyHours",
            "monthlyHours" = EXCLUDED."monthlyHours",
            "workedHours" = EXCLUDED."workedHours",
            "sheetUploaded" = true,
            "perHourRate" = EXCLUDED."perHourRate",
            "overtimeHours" = EXCLUDED."overtimeHours",
            "overtimePay" = EXCLUDED."overtimePay",
            "fullLeaveDays" = EXCLUDED."fullLeaveDays",
            "halfDays" = EXCLUDED."halfDays",
            "lessHours" = EXCLUDED."lessHours",
            "otherDeduction" = EXCLUDED."otherDeduction",
            "totalDeduction" = EXCLUDED."totalDeduction",
            "bonus" = EXCLUDED."bonus",
            "netSalary" = EXCLUDED."netSalary",
            "remarks" = COALESCE(EXCLUDED."remarks", "SalaryRecord"."remarks"),
            "updatedAt" = NOW();
          `, newId, target.id, target.adminId || authUser.userId, month, year, calc.basicSalary, calc.dailyHours, calc.monthlyHours, calc.workedHours, calc.perHourRate, calc.overtimeHours, calc.overtimePay, calc.fullLeaveDays, calc.halfDays, calc.lessHours, calc.otherDeduction, calc.totalDeduction, calc.bonus, calc.netSalary, status, remarks);
                matchedUsers.push(target.fullName);
            }
            await audit_service_1.AuditService.log({
                actorId: authUser.userId,
                action: 'SALARY_SHEET_IMPORTED',
                entityType: 'SALARY',
                entityId: `${year}-${month}`,
                metadata: { month, year, matchedCount: matchedUsers.length, unmatchedCount: unmatchedIdentifiers.length },
                req,
            });
            res.json({
                success: true,
                data: {
                    matchedCount: matchedUsers.length,
                    matchedUsers,
                    unmatchedIdentifiers,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.SalaryController = SalaryController;
