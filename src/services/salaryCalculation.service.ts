import { prisma } from '../database/prisma';
import { ensureHolidaysSchema } from '../database/ensureHolidaysSchema';

export interface HolidayEntry {
  id: string;
  holidayDate: string; // YYYY-MM-DD
  reason: string;
  isPaid: boolean;
}

export interface AttendanceDayInput {
  attendanceDate: string; // YYYY-MM-DD
  totalMinutes: number;
  overtimeMinutes: number;
  normalizedStatus: string;
  rawStatus?: string;
  inTime?: string | null;
  outTime?: string | null;
}

export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function normalizeHolidayDate(raw: Date | string): string {
  if (raw instanceof Date) {
    return raw.toISOString().slice(0, 10);
  }
  const str = String(raw).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? str : parsed.toISOString().slice(0, 10);
}

export function hasEmployeePunchedIn(rec?: AttendanceDayInput | null): boolean {
  if (!rec) return false;
  const hasIn = Boolean(rec.inTime && String(rec.inTime).trim() !== '' && String(rec.inTime).trim() !== '-');
  const hasOut = Boolean(rec.outTime && String(rec.outTime).trim() !== '' && String(rec.outTime).trim() !== '-');
  if (hasIn || hasOut) {
    return true;
  }
  if (['WEEKLY_OFF', 'HOLIDAY', 'PUBLIC_HOLIDAY', 'LEAVE_HOLIDAY', 'ABSENT'].includes(rec.normalizedStatus)) {
    return false;
  }
  if (Number(rec.totalMinutes) > 0) return true;
  return ['PRESENT', 'PRESENT_WEEKLY_OFF', 'PUBLIC_HOLIDAY_WORKED', 'HALF_DAY', 'HALF_CASUAL_LEAVE'].includes(
    rec.normalizedStatus
  );
}

/**
 * Core salary field calculator (monthlyHours, perHourRate, overtimePay, deductions, netSalary).
 */
export function calculateSalaryFields(input: {
  month: number;
  year: number;
  basicSalary: number;
  dailyHours: number;
  monthlyHours?: number | null;
  workedHours?: number | null;
  overtimeHours: number;
  fullLeaveDays: number;
  halfDays: number;
  lessHours: number;
  otherDeduction: number;
  bonus: number;
}) {
  const daysInMonth = new Date(input.year, input.month, 0).getDate() || 30;
  const basicSalary = Math.max(0, Number(input.basicSalary) || 0);
  const dailyHours = Math.max(0.5, Number(input.dailyHours) || 8);
  const baseMonthlyHours = round2(dailyHours * daysInMonth);
  const monthlyHours =
    input.monthlyHours !== undefined && input.monthlyHours !== null
      ? round2(Math.max(0, Number(input.monthlyHours) || 0))
      : baseMonthlyHours;
  const hasWorkedHours = input.workedHours !== undefined && input.workedHours !== null;
  const overtimeHours = Math.max(0, Number(input.overtimeHours) || 0);
  const otherDeduction = Math.max(0, Number(input.otherDeduction) || 0);
  const bonus = Math.max(0, Number(input.bonus) || 0);

  const perHourRate = round2(basicSalary / baseMonthlyHours);
  const overtimePay = round2(overtimeHours * perHourRate);

  let fullLeaveDays = Math.max(0, Number(input.fullLeaveDays) || 0);
  let halfDays = Math.max(0, Number(input.halfDays) || 0);
  let lessHours = Math.max(0, Number(input.lessHours) || 0);
  let workedHoursOut: number | null = null;
  let totalDeduction = 0;

  if (hasWorkedHours) {
    workedHoursOut = round2(Math.max(0, Number(input.workedHours) || 0));
    fullLeaveDays = 0;
    halfDays = 0;
    lessHours = round2(Math.max(0, monthlyHours - workedHoursOut));
    totalDeduction = round2(lessHours * perHourRate + otherDeduction);
  } else {
    const leaveDeduction = fullLeaveDays * dailyHours * perHourRate;
    const halfDayDeduction = halfDays * (dailyHours / 2) * perHourRate;
    const lessHoursDeduction = lessHours * perHourRate;
    totalDeduction = round2(leaveDeduction + halfDayDeduction + lessHoursDeduction + otherDeduction);
    workedHoursOut = null;
  }

  const netSalary = round2(Math.max(0, basicSalary + overtimePay + bonus - totalDeduction));

  return {
    basicSalary: round2(basicSalary),
    dailyHours: round2(dailyHours),
    monthlyHours,
    workedHours: workedHoursOut,
    perHourRate,
    overtimeHours: round2(overtimeHours),
    overtimePay,
    fullLeaveDays: round2(fullLeaveDays),
    halfDays: round2(halfDays),
    lessHours: round2(lessHours),
    otherDeduction: round2(otherDeduction),
    totalDeduction,
    bonus: round2(bonus),
    netSalary,
  };
}

/**
 * Reusable salary calculation applying month's holiday rules on top of attendance records.
 *
 * Rules:
 * - Per-day salary = monthly salary / days in month
 * - Paid holiday: no salary deduction (credits full day hours even if marked weekly off or absent)
 * - Unpaid holiday: day's salary is deducted unless the employee actually punched in (counted as present)
 * - If a day is both a weekly off and a listed holiday, the holiday's paid/unpaid setting wins
 */
export function calculateMonthlySalaryWithHolidays(input: {
  month: number;
  year: number;
  basicSalary: number;
  dailyHours: number;
  attendanceRecords: AttendanceDayInput[];
  holidays: HolidayEntry[];
  otherDeduction: number;
  bonus: number;
}) {
  const daysInMonth = new Date(input.year, input.month, 0).getDate() || 30;
  const dailyHours = Math.max(0.5, Number(input.dailyHours) || 8);
  const fullDayMinutes = Math.round(dailyHours * 60);
  const perDaySalary = round2(Math.max(0, Number(input.basicSalary) || 0) / daysInMonth);

  const holidayMap = new Map<string, HolidayEntry>();
  for (const h of input.holidays) {
    holidayMap.set(normalizeHolidayDate(h.holidayDate), h);
  }

  const recordMap = new Map<string, AttendanceDayInput>();
  for (const rec of input.attendanceRecords) {
    recordMap.set(rec.attendanceDate, rec);
  }

  let effectiveWorkedMinutes = 0;
  let totalOvertimeMinutes = 0;
  let paidHolidayDays = 0;
  let unpaidHolidayDays = 0;
  let unpaidHolidayWorkedDays = 0;

  for (const rec of input.attendanceRecords) {
    totalOvertimeMinutes += Number(rec.overtimeMinutes) || 0;
    const holiday = holidayMap.get(rec.attendanceDate);

    if (!holiday) {
      effectiveWorkedMinutes += Number(rec.totalMinutes) || 0;
      continue;
    }

    if (holiday.isPaid) {
      // Paid holiday: no deduction; holiday wins over weekly off.
      // Reduce required monthlyHours by 1 day's hours and keep actual worked minutes.
      paidHolidayDays++;
      effectiveWorkedMinutes += Number(rec.totalMinutes) || 0;
    } else {
      // Unpaid holiday: holiday wins over weekly off
      if (hasEmployeePunchedIn(rec)) {
        // Employee actually punched in -> count as present
        unpaidHolidayWorkedDays++;
        effectiveWorkedMinutes += Number(rec.totalMinutes) > 0 ? Number(rec.totalMinutes) : fullDayMinutes;
      } else {
        // Did not punch in -> deduct that day's salary (0 worked minutes credited)
        unpaidHolidayDays++;
      }
    }
  }

  // Handle holidays in the month that did not appear in attendanceRecords
  for (const [dateStr, holiday] of holidayMap.entries()) {
    if (recordMap.has(dateStr)) continue;
    if (holiday.isPaid) {
      paidHolidayDays++;
    } else {
      unpaidHolidayDays++;
    }
  }

  const baseMonthlyHours = round2(dailyHours * daysInMonth);
  const effectiveMonthlyHours = round2(Math.max(0, baseMonthlyHours - paidHolidayDays * dailyHours));
  const workedHours = round2(effectiveWorkedMinutes / 60);
  const overtimeHours = round2(totalOvertimeMinutes / 60);

  const salaryFields = calculateSalaryFields({
    month: input.month,
    year: input.year,
    basicSalary: input.basicSalary,
    dailyHours,
    monthlyHours: effectiveMonthlyHours,
    workedHours,
    overtimeHours,
    fullLeaveDays: 0,
    halfDays: 0,
    lessHours: 0,
    otherDeduction: input.otherDeduction,
    bonus: input.bonus,
  });

  return {
    ...salaryFields,
    daysInMonth,
    perDaySalary,
    paidHolidayDays,
    unpaidHolidayDays,
    unpaidHolidayWorkedDays,
  };
}

/**
 * Fetches holidays for a specific month & year.
 */
export async function getHolidaysForMonth(
  month: number,
  year: number,
  db: any = prisma,
  workspaceId?: string | null
): Promise<HolidayEntry[]> {
  await ensureHolidaysSchema();
  const rows = (workspaceId
    ? await db.$queryRawUnsafe(
        `SELECT "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holidayDate", "reason", "is_paid" AS "isPaid"
         FROM "holidays"
         WHERE "workspace_id" = $1
           AND EXTRACT(MONTH FROM "holiday_date") = $2
           AND EXTRACT(YEAR FROM "holiday_date") = $3
         ORDER BY "holiday_date" ASC`,
        workspaceId,
        month,
        year
      )
    : await db.$queryRawUnsafe(
        `SELECT "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holidayDate", "reason", "is_paid" AS "isPaid"
         FROM "holidays"
         WHERE EXTRACT(MONTH FROM "holiday_date") = $1
           AND EXTRACT(YEAR FROM "holiday_date") = $2
         ORDER BY "holiday_date" ASC`,
        month,
        year
      )) as Array<{ id: string; holidayDate: string; reason: string; isPaid: boolean }>;

  return rows.map((r) => ({
    id: r.id,
    holidayDate: normalizeHolidayDate(r.holidayDate),
    reason: r.reason,
    isPaid: Boolean(r.isPaid),
  }));
}

/**
 * Recalculates all non-PAID SalaryRecord rows that have uploaded attendance records
 * for the given (month, year) whenever holidays are added, edited, or deleted.
 */
export async function recalculateSalariesForMonth(
  month: number,
  year: number,
  db: any = prisma,
  workspaceId?: string | null
): Promise<{ recalculatedCount: number }> {
  await ensureHolidaysSchema();

  const holidays = await getHolidaysForMonth(month, year, db, workspaceId);

  // Find all users who have attendance records for this month & year (scoped to workspace if provided)
  const impactedUsers = (workspaceId
    ? await db.$queryRawUnsafe(
        `SELECT DISTINCT ar."userId",
                COALESCE(u."basicSalary", 0) AS "userBasicSalary",
                COALESCE(u."dailyHours", 8) AS "userDailyHours",
                sr."id" AS "salaryId",
                sr."basicSalary" AS "salBasicSalary",
                sr."dailyHours" AS "salDailyHours",
                sr."otherDeduction" AS "otherDeduction",
                sr."bonus" AS "bonus",
                sr."status" AS "status"
         FROM "AttendanceRecord" ar
         JOIN "User" u ON u."id" = ar."userId"
         JOIN "SalaryRecord" sr ON sr."userId" = ar."userId" AND sr."month" = ar."month" AND sr."year" = ar."year"
         WHERE ar."month" = $1
           AND ar."year" = $2
           AND (u."id" = $3 OR u."adminId" = $3)
           AND sr."sheetUploaded" = true
           AND sr."status" <> 'PAID'`,
        month,
        year,
        workspaceId
      )
    : await db.$queryRawUnsafe(
        `SELECT DISTINCT ar."userId",
                COALESCE(u."basicSalary", 0) AS "userBasicSalary",
                COALESCE(u."dailyHours", 8) AS "userDailyHours",
                sr."id" AS "salaryId",
                sr."basicSalary" AS "salBasicSalary",
                sr."dailyHours" AS "salDailyHours",
                sr."otherDeduction" AS "otherDeduction",
                sr."bonus" AS "bonus",
                sr."status" AS "status"
         FROM "AttendanceRecord" ar
         JOIN "User" u ON u."id" = ar."userId"
         JOIN "SalaryRecord" sr ON sr."userId" = ar."userId" AND sr."month" = ar."month" AND sr."year" = ar."year"
         WHERE ar."month" = $1
           AND ar."year" = $2
           AND sr."sheetUploaded" = true
           AND sr."status" <> 'PAID'`,
        month,
        year
      )) as Array<{
    userId: string;
    userBasicSalary: number;
    userDailyHours: number;
    salaryId: string;
    salBasicSalary: number;
    salDailyHours: number;
    otherDeduction: number;
    bonus: number;
    status: string;
  }>;

  if (impactedUsers.length === 0) {
    return { recalculatedCount: 0 };
  }

  let recalculatedCount = 0;

  for (const row of impactedUsers) {
    const attendanceRecords = (await db.$queryRawUnsafe(
      `SELECT "attendanceDate", "totalMinutes", "overtimeMinutes", "normalizedStatus", "rawStatus", "inTime", "outTime"
       FROM "AttendanceRecord"
       WHERE "userId" = $1 AND "month" = $2 AND "year" = $3`,
      row.userId,
      month,
      year
    )) as AttendanceDayInput[];

    const basicSalary =
      Number(row.userBasicSalary) > 0
        ? Number(row.userBasicSalary)
        : Number(row.salBasicSalary) || 0;
    const dailyHours =
      Number(row.userDailyHours) > 0
        ? Number(row.userDailyHours)
        : Number(row.salDailyHours) || 8;

    const calc = calculateMonthlySalaryWithHolidays({
      month,
      year,
      basicSalary,
      dailyHours,
      attendanceRecords,
      holidays,
      otherDeduction: Number(row.otherDeduction) || 0,
      bonus: Number(row.bonus) || 0,
    });

    await db.$executeRawUnsafe(
      `UPDATE "SalaryRecord"
       SET "basicSalary" = $1,
           "dailyHours" = $2,
           "monthlyHours" = $3,
           "workedHours" = $4,
           "perHourRate" = $5,
           "overtimeHours" = $6,
           "overtimePay" = $7,
           "lessHours" = $8,
           "totalDeduction" = $9,
           "netSalary" = $10,
           "updatedAt" = NOW()
       WHERE "id" = $11`,
      calc.basicSalary,
      calc.dailyHours,
      calc.monthlyHours,
      calc.workedHours,
      calc.perHourRate,
      calc.overtimeHours,
      calc.overtimePay,
      calc.lessHours,
      calc.totalDeduction,
      calc.netSalary,
      row.salaryId
    );
    recalculatedCount++;
  }

  return { recalculatedCount };
}
