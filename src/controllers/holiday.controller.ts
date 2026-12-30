import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { prisma } from '../database/prisma';
import { ensureHolidaysSchema } from '../database/ensureHolidaysSchema';
import { ensureSalaryTable } from './salary.controller';
import { ensureAttendanceSchema } from '../database/ensureAttendanceSchema';
import { AuditService } from '../services/audit.service';
import {
  normalizeHolidayDate,
  recalculateSalariesForMonth,
} from '../services/salaryCalculation.service';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseMonthYearFromIso(isoDate: string): { month: number; year: number } {
  const [y, m] = isoDate.split('-').map(Number);
  return { month: m, year: y };
}

function isValidIsoDate(val: string): boolean {
  if (!ISO_DATE_RE.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

async function resolveWorkspaceId(userId: string): Promise<string | null> {
  const userRec = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, adminId: true },
  });
  if (!userRec) return null;
  return userRec.role === 'ADMIN' ? userRec.id : userRec.adminId || null;
}

export async function isMonthPaidAndClosed(
  month: number,
  year: number,
  workspaceId?: string | null
): Promise<boolean> {
  const now = new Date();
  const isMonthOver =
    year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1);
  if (!isMonthOver) return false;

  const rows = (workspaceId
    ? await prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::int AS "total",
                COUNT(*) FILTER (WHERE sr."status" = 'PAID')::int AS "paid"
         FROM "SalaryRecord" sr
         JOIN "User" u ON u."id" = sr."userId"
         WHERE sr."month" = $1 AND sr."year" = $2
           AND (u."id" = $3 OR u."adminId" = $3)`,
        month,
        year,
        workspaceId
      )
    : await prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::int AS "total",
                COUNT(*) FILTER (WHERE "status" = 'PAID')::int AS "paid"
         FROM "SalaryRecord"
         WHERE "month" = $1 AND "year" = $2`,
        month,
        year
      )) as Array<{ total: number; paid: number }>;

  const total = Number(rows[0]?.total || 0);
  const paid = Number(rows[0]?.paid || 0);
  return total > 0 && paid === total;
}

export class HolidayController {
  /**
   * GET /api/v1/holidays?month=12&year=2026
   * Accessible to all authenticated roles (Admin, Supervisor, User) within their workspace.
   */
  static async listHolidays(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureHolidaysSchema();
      const workspaceId = await resolveWorkspaceId(req.user!.userId);
      if (!workspaceId) {
        res.json({ success: true, data: { holidays: [], isMonthLocked: false } });
        return;
      }

      const monthParam = req.query.month ? Number(req.query.month) : null;
      const yearParam = req.query.year ? Number(req.query.year) : null;

      let rows: Array<{
        id: string;
        holiday_date: string;
        reason: string;
        is_paid: boolean;
        created_by: string | null;
        created_at: Date;
      }> = [];

      if (monthParam && yearParam && monthParam >= 1 && monthParam <= 12 && yearParam >= 2000 && yearParam <= 2100) {
        rows = await prisma.$queryRawUnsafe(
          `SELECT "id",
                  TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date",
                  "reason",
                  "is_paid",
                  "created_by",
                  "created_at"
           FROM "holidays"
           WHERE "workspace_id" = $1
             AND EXTRACT(MONTH FROM "holiday_date") = $2
             AND EXTRACT(YEAR FROM "holiday_date") = $3
           ORDER BY "holiday_date" ASC`,
          workspaceId,
          monthParam,
          yearParam
        );
      } else {
        rows = await prisma.$queryRawUnsafe(
          `SELECT "id",
                  TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date",
                  "reason",
                  "is_paid",
                  "created_by",
                  "created_at"
           FROM "holidays"
           WHERE "workspace_id" = $1
           ORDER BY "holiday_date" ASC`,
          workspaceId
        );
      }

      const holidays = rows.map((r) => ({
        id: r.id,
        holidayDate: normalizeHolidayDate(r.holiday_date),
        reason: r.reason,
        isPaid: Boolean(r.is_paid),
        createdBy: r.created_by,
        createdAt: r.created_at,
      }));

      let isMonthLocked = false;
      if (monthParam && yearParam && monthParam >= 1 && monthParam <= 12 && yearParam >= 2000 && yearParam <= 2100) {
        isMonthLocked = await isMonthPaidAndClosed(monthParam, yearParam, workspaceId);
      }

      res.json({
        success: true,
        data: { holidays, isMonthLocked },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/v1/holidays
   * Admin only: Create holidays for one or multiple dates, then recalculate salaries.
   */
  static async createHolidays(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureHolidaysSchema();
      await ensureSalaryTable();
      await ensureAttendanceSchema();

      const authUser = req.user!;
      const workspaceId = await resolveWorkspaceId(authUser.userId);
      if (!workspaceId) {
        res.status(403).json({
          success: false,
          error: { message: 'Workspace context not found.' },
        });
        return;
      }

      const { date, dates, reason, isPaid } = req.body as {
        date?: string;
        dates?: string[];
        reason: string;
        isPaid?: boolean;
      };

      const rawDates = Array.isArray(dates) && dates.length > 0 ? dates : date ? [date] : [];
      const uniqueDates = Array.from(
        new Set(rawDates.map((d) => String(d).trim()).filter(Boolean))
      );

      if (uniqueDates.length === 0) {
        res.status(400).json({
          success: false,
          error: { message: 'Please select at least one valid holiday date.' },
        });
        return;
      }

      for (const d of uniqueDates) {
        if (!isValidIsoDate(d)) {
          res.status(400).json({
            success: false,
            error: { message: `Invalid date format "${d}". Expected YYYY-MM-DD.` },
          });
          return;
        }
        const { month, year } = parseMonthYearFromIso(d);
        if (await isMonthPaidAndClosed(month, year)) {
          res.status(400).json({
            success: false,
            error: {
              message: `Cannot add or edit holidays for ${d} because that month is over and all employee salaries have been paid.`,
            },
          });
          return;
        }
      }

      const cleanReason = String(reason || '').trim();
      if (!cleanReason) {
        res.status(400).json({
          success: false,
          error: { message: 'Holiday reason is required.' },
        });
        return;
      }

      const paidFlag = isPaid !== undefined ? Boolean(isPaid) : true;
      const savedHolidays: any[] = [];
      const impactedPeriods = new Set<string>();

      await prisma.$transaction(async (tx) => {
        for (const d of uniqueDates) {
          const newId = randomUUID();
          const rows = (await tx.$queryRawUnsafe(
            `INSERT INTO "holidays" ("id", "workspace_id", "holiday_date", "reason", "is_paid", "created_by", "created_at")
             VALUES ($1, $2, $3::date, $4, $5, $6, NOW())
             ON CONFLICT ("workspace_id", "holiday_date")
             DO UPDATE SET
               "reason" = EXCLUDED."reason",
               "is_paid" = EXCLUDED."is_paid",
               "created_by" = EXCLUDED."created_by"
             RETURNING "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid", "created_by", "created_at"`,
            newId,
            workspaceId,
            d,
            cleanReason,
            paidFlag,
            authUser.userId
          )) as any[];

          if (rows[0]) {
            savedHolidays.push({
              id: rows[0].id,
              holidayDate: normalizeHolidayDate(rows[0].holiday_date),
              reason: rows[0].reason,
              isPaid: Boolean(rows[0].is_paid),
              createdBy: rows[0].created_by,
              createdAt: rows[0].created_at,
            });
          }

          const { month, year } = parseMonthYearFromIso(d);
          impactedPeriods.add(`${year}|${month}`);
        }
      });

      let recalculatedCount = 0;
      for (const periodKey of impactedPeriods) {
        const [y, m] = periodKey.split('|').map(Number);
        const result = await recalculateSalariesForMonth(m, y, prisma, workspaceId);
        recalculatedCount += result.recalculatedCount;
      }

      await AuditService.log({
        actorId: authUser.userId,
        action: 'HOLIDAY_CREATED',
        entityType: 'HOLIDAY',
        entityId: savedHolidays[0]?.id || uniqueDates[0],
        metadata: {
          dates: uniqueDates,
          reason: cleanReason,
          isPaid: paidFlag,
          recalculatedCount,
        },
        req,
      });

      res.status(201).json({
        success: true,
        data: {
          holidays: savedHolidays,
          recalculatedCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/v1/holidays/:id
   * Admin only: Update an existing holiday and recalculate salaries.
   */
  static async updateHoliday(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureHolidaysSchema();
      await ensureSalaryTable();
      await ensureAttendanceSchema();

      const authUser = req.user!;
      const workspaceId = await resolveWorkspaceId(authUser.userId);
      if (!workspaceId) {
        res.status(403).json({
          success: false,
          error: { message: 'Workspace context not found.' },
        });
        return;
      }
      const id = String(req.params.id || '').trim();
      const { holidayDate, reason, isPaid } = req.body as {
        holidayDate?: string;
        reason?: string;
        isPaid?: boolean;
      };

      const existingRows = (await prisma.$queryRawUnsafe(
        `SELECT "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid"
         FROM "holidays"
         WHERE "id" = $1 AND "workspace_id" = $2
         LIMIT 1`,
        id,
        workspaceId
      )) as Array<{ id: string; holiday_date: string; reason: string; is_paid: boolean }>;

      if (existingRows.length === 0) {
        res.status(404).json({
          success: false,
          error: { message: 'Holiday not found.' },
        });
        return;
      }

      const existing = existingRows[0];
      const oldPeriodCheck = parseMonthYearFromIso(existing.holiday_date);
      if (await isMonthPaidAndClosed(oldPeriodCheck.month, oldPeriodCheck.year, workspaceId)) {
        res.status(400).json({
          success: false,
          error: {
            message: 'Cannot edit this holiday because the month is over and all employee salaries have been paid.',
          },
        });
        return;
      }

      const nextDate = holidayDate ? String(holidayDate).trim() : existing.holiday_date;
      if (!isValidIsoDate(nextDate)) {
        res.status(400).json({
          success: false,
          error: { message: `Invalid date format "${nextDate}". Expected YYYY-MM-DD.` },
        });
        return;
      }
      const newPeriodCheck = parseMonthYearFromIso(nextDate);
      if (await isMonthPaidAndClosed(newPeriodCheck.month, newPeriodCheck.year, workspaceId)) {
        res.status(400).json({
          success: false,
          error: {
            message: `Cannot move holiday to ${nextDate} because that month is over and all employee salaries have been paid.`,
          },
        });
        return;
      }

      const nextReason = reason !== undefined ? String(reason).trim() : existing.reason;
      if (!nextReason) {
        res.status(400).json({
          success: false,
          error: { message: 'Holiday reason is required.' },
        });
        return;
      }

      const nextIsPaid = isPaid !== undefined ? Boolean(isPaid) : Boolean(existing.is_paid);

      // Check for duplicate date if date changed
      if (nextDate !== existing.holiday_date) {
        const conflictRows = (await prisma.$queryRawUnsafe(
          `SELECT "id" FROM "holidays" WHERE "workspace_id" = $1 AND "holiday_date" = $2::date AND "id" <> $3 LIMIT 1`,
          workspaceId,
          nextDate,
          id
        )) as Array<{ id: string }>;
        if (conflictRows.length > 0) {
          res.status(409).json({
            success: false,
            error: { message: `A holiday already exists on ${nextDate}.` },
          });
          return;
        }
      }

      const updatedRows = (await prisma.$queryRawUnsafe(
        `UPDATE "holidays"
         SET "holiday_date" = $1::date,
             "reason" = $2,
             "is_paid" = $3
         WHERE "id" = $4 AND "workspace_id" = $5
         RETURNING "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid", "created_by", "created_at"`,
        nextDate,
        nextReason,
        nextIsPaid,
        id,
        workspaceId
      )) as any[];

      const updated = updatedRows[0];

      const impactedPeriods = new Set<string>();
      const oldPeriod = parseMonthYearFromIso(existing.holiday_date);
      const newPeriod = parseMonthYearFromIso(nextDate);
      impactedPeriods.add(`${oldPeriod.year}|${oldPeriod.month}`);
      impactedPeriods.add(`${newPeriod.year}|${newPeriod.month}`);

      let recalculatedCount = 0;
      for (const periodKey of impactedPeriods) {
        const [y, m] = periodKey.split('|').map(Number);
        const result = await recalculateSalariesForMonth(m, y, prisma, workspaceId);
        recalculatedCount += result.recalculatedCount;
      }

      await AuditService.log({
        actorId: authUser.userId,
        action: 'HOLIDAY_UPDATED',
        entityType: 'HOLIDAY',
        entityId: id,
        metadata: {
          holidayDate: nextDate,
          reason: nextReason,
          isPaid: nextIsPaid,
          recalculatedCount,
        },
        req,
      });

      res.json({
        success: true,
        data: {
          holiday: {
            id: updated.id,
            holidayDate: normalizeHolidayDate(updated.holiday_date),
            reason: updated.reason,
            isPaid: Boolean(updated.is_paid),
            createdBy: updated.created_by,
            createdAt: updated.created_at,
          },
          recalculatedCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * DELETE /api/v1/holidays/:id
   * Admin only: Delete a holiday and recalculate salaries for that month.
   */
  static async deleteHoliday(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await ensureHolidaysSchema();
      await ensureSalaryTable();
      await ensureAttendanceSchema();

      const authUser = req.user!;
      const workspaceId = await resolveWorkspaceId(authUser.userId);
      if (!workspaceId) {
        res.status(403).json({
          success: false,
          error: { message: 'Workspace context not found.' },
        });
        return;
      }
      const id = String(req.params.id || '').trim();

      const existingRows = (await prisma.$queryRawUnsafe(
        `SELECT "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date"
         FROM "holidays"
         WHERE "id" = $1 AND "workspace_id" = $2
         LIMIT 1`,
        id,
        workspaceId
      )) as Array<{ id: string; holiday_date: string }>;

      if (existingRows.length === 0) {
        res.status(404).json({
          success: false,
          error: { message: 'Holiday not found.' },
        });
        return;
      }

      const existingPeriod = parseMonthYearFromIso(existingRows[0].holiday_date);
      if (await isMonthPaidAndClosed(existingPeriod.month, existingPeriod.year, workspaceId)) {
        res.status(400).json({
          success: false,
          error: {
            message: 'Cannot delete this holiday because the month is over and all employee salaries have been paid.',
          },
        });
        return;
      }

      const deletedRows = (await prisma.$queryRawUnsafe(
        `DELETE FROM "holidays"
         WHERE "id" = $1 AND "workspace_id" = $2
         RETURNING "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid"`,
        id,
        workspaceId
      )) as Array<{ id: string; holiday_date: string; reason: string; is_paid: boolean }>;

      if (deletedRows.length === 0) {
        res.status(404).json({
          success: false,
          error: { message: 'Holiday not found.' },
        });
        return;
      }

      const deleted = deletedRows[0];
      const { month, year } = parseMonthYearFromIso(deleted.holiday_date);
      const { recalculatedCount } = await recalculateSalariesForMonth(month, year, prisma, workspaceId);

      await AuditService.log({
        actorId: authUser.userId,
        action: 'HOLIDAY_DELETED',
        entityType: 'HOLIDAY',
        entityId: id,
        metadata: {
          holidayDate: deleted.holiday_date,
          reason: deleted.reason,
          recalculatedCount,
        },
        req,
      });

      res.json({
        success: true,
        data: {
          message: 'Holiday deleted successfully.',
          recalculatedCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
