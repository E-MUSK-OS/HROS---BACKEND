"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.HolidayController = void 0;
const crypto_1 = require("crypto");
const prisma_1 = require("../database/prisma");
const ensureHolidaysSchema_1 = require("../database/ensureHolidaysSchema");
const salary_controller_1 = require("./salary.controller");
const ensureAttendanceSchema_1 = require("../database/ensureAttendanceSchema");
const audit_service_1 = require("../services/audit.service");
const salaryCalculation_service_1 = require("../services/salaryCalculation.service");
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseMonthYearFromIso(isoDate) {
    const [y, m] = isoDate.split('-').map(Number);
    return { month: m, year: y };
}
function isValidIsoDate(val) {
    if (!ISO_DATE_RE.test(val))
        return false;
    const [y, m, d] = val.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (dt.getUTCFullYear() === y &&
        dt.getUTCMonth() === m - 1 &&
        dt.getUTCDate() === d);
}
class HolidayController {
    /**
     * GET /api/v1/holidays?month=12&year=2026
     * Accessible to all authenticated roles (Admin, Supervisor, User).
     */
    static async listHolidays(req, res, next) {
        try {
            await (0, ensureHolidaysSchema_1.ensureHolidaysSchema)();
            const monthParam = req.query.month ? Number(req.query.month) : null;
            const yearParam = req.query.year ? Number(req.query.year) : null;
            let rows = [];
            if (monthParam && yearParam && monthParam >= 1 && monthParam <= 12 && yearParam >= 2000 && yearParam <= 2100) {
                rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id",
                  TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date",
                  "reason",
                  "is_paid",
                  "created_by",
                  "created_at"
           FROM "holidays"
           WHERE EXTRACT(MONTH FROM "holiday_date") = $1
             AND EXTRACT(YEAR FROM "holiday_date") = $2
           ORDER BY "holiday_date" ASC`, monthParam, yearParam);
            }
            else {
                rows = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id",
                  TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date",
                  "reason",
                  "is_paid",
                  "created_by",
                  "created_at"
           FROM "holidays"
           ORDER BY "holiday_date" ASC`);
            }
            const holidays = rows.map((r) => ({
                id: r.id,
                holidayDate: (0, salaryCalculation_service_1.normalizeHolidayDate)(r.holiday_date),
                reason: r.reason,
                isPaid: Boolean(r.is_paid),
                createdBy: r.created_by,
                createdAt: r.created_at,
            }));
            res.json({
                success: true,
                data: { holidays },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * POST /api/v1/holidays
     * Admin only: Create holidays for one or multiple dates, then recalculate salaries.
     */
    static async createHolidays(req, res, next) {
        try {
            await (0, ensureHolidaysSchema_1.ensureHolidaysSchema)();
            await (0, salary_controller_1.ensureSalaryTable)();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const authUser = req.user;
            const { date, dates, reason, isPaid } = req.body;
            const rawDates = Array.isArray(dates) && dates.length > 0 ? dates : date ? [date] : [];
            const uniqueDates = Array.from(new Set(rawDates.map((d) => String(d).trim()).filter(Boolean)));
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
            const savedHolidays = [];
            const impactedPeriods = new Set();
            await prisma_1.prisma.$transaction(async (tx) => {
                for (const d of uniqueDates) {
                    const newId = (0, crypto_1.randomUUID)();
                    const rows = (await tx.$queryRawUnsafe(`INSERT INTO "holidays" ("id", "holiday_date", "reason", "is_paid", "created_by", "created_at")
             VALUES ($1, $2::date, $3, $4, $5, NOW())
             ON CONFLICT ("holiday_date")
             DO UPDATE SET
               "reason" = EXCLUDED."reason",
               "is_paid" = EXCLUDED."is_paid",
               "created_by" = EXCLUDED."created_by"
             RETURNING "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid", "created_by", "created_at"`, newId, d, cleanReason, paidFlag, authUser.userId));
                    if (rows[0]) {
                        savedHolidays.push({
                            id: rows[0].id,
                            holidayDate: (0, salaryCalculation_service_1.normalizeHolidayDate)(rows[0].holiday_date),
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
                const result = await (0, salaryCalculation_service_1.recalculateSalariesForMonth)(m, y);
                recalculatedCount += result.recalculatedCount;
            }
            await audit_service_1.AuditService.log({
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
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * PUT /api/v1/holidays/:id
     * Admin only: Update an existing holiday and recalculate salaries.
     */
    static async updateHoliday(req, res, next) {
        try {
            await (0, ensureHolidaysSchema_1.ensureHolidaysSchema)();
            await (0, salary_controller_1.ensureSalaryTable)();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const authUser = req.user;
            const id = String(req.params.id || '').trim();
            const { holidayDate, reason, isPaid } = req.body;
            const existingRows = (await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid"
         FROM "holidays"
         WHERE "id" = $1
         LIMIT 1`, id));
            if (existingRows.length === 0) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Holiday not found.' },
                });
                return;
            }
            const existing = existingRows[0];
            const nextDate = holidayDate ? String(holidayDate).trim() : existing.holiday_date;
            if (!isValidIsoDate(nextDate)) {
                res.status(400).json({
                    success: false,
                    error: { message: `Invalid date format "${nextDate}". Expected YYYY-MM-DD.` },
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
                const conflictRows = (await prisma_1.prisma.$queryRawUnsafe(`SELECT "id" FROM "holidays" WHERE "holiday_date" = $1::date AND "id" <> $2 LIMIT 1`, nextDate, id));
                if (conflictRows.length > 0) {
                    res.status(409).json({
                        success: false,
                        error: { message: `A holiday already exists on ${nextDate}.` },
                    });
                    return;
                }
            }
            const updatedRows = (await prisma_1.prisma.$queryRawUnsafe(`UPDATE "holidays"
         SET "holiday_date" = $1::date,
             "reason" = $2,
             "is_paid" = $3
         WHERE "id" = $4
         RETURNING "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid", "created_by", "created_at"`, nextDate, nextReason, nextIsPaid, id));
            const updated = updatedRows[0];
            const impactedPeriods = new Set();
            const oldPeriod = parseMonthYearFromIso(existing.holiday_date);
            const newPeriod = parseMonthYearFromIso(nextDate);
            impactedPeriods.add(`${oldPeriod.year}|${oldPeriod.month}`);
            impactedPeriods.add(`${newPeriod.year}|${newPeriod.month}`);
            let recalculatedCount = 0;
            for (const periodKey of impactedPeriods) {
                const [y, m] = periodKey.split('|').map(Number);
                const result = await (0, salaryCalculation_service_1.recalculateSalariesForMonth)(m, y);
                recalculatedCount += result.recalculatedCount;
            }
            await audit_service_1.AuditService.log({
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
                        holidayDate: (0, salaryCalculation_service_1.normalizeHolidayDate)(updated.holiday_date),
                        reason: updated.reason,
                        isPaid: Boolean(updated.is_paid),
                        createdBy: updated.created_by,
                        createdAt: updated.created_at,
                    },
                    recalculatedCount,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * DELETE /api/v1/holidays/:id
     * Admin only: Delete a holiday and recalculate salaries for that month.
     */
    static async deleteHoliday(req, res, next) {
        try {
            await (0, ensureHolidaysSchema_1.ensureHolidaysSchema)();
            await (0, salary_controller_1.ensureSalaryTable)();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const authUser = req.user;
            const id = String(req.params.id || '').trim();
            const deletedRows = (await prisma_1.prisma.$queryRawUnsafe(`DELETE FROM "holidays"
         WHERE "id" = $1
         RETURNING "id", TO_CHAR("holiday_date", 'YYYY-MM-DD') AS "holiday_date", "reason", "is_paid"`, id));
            if (deletedRows.length === 0) {
                res.status(404).json({
                    success: false,
                    error: { message: 'Holiday not found.' },
                });
                return;
            }
            const deleted = deletedRows[0];
            const { month, year } = parseMonthYearFromIso(deleted.holiday_date);
            const { recalculatedCount } = await (0, salaryCalculation_service_1.recalculateSalariesForMonth)(month, year);
            await audit_service_1.AuditService.log({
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
        }
        catch (error) {
            next(error);
        }
    }
}
exports.HolidayController = HolidayController;
