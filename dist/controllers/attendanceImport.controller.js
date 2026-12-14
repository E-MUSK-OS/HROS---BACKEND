"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AttendanceImportController = void 0;
const crypto_1 = require("crypto");
const prisma_1 = require("../database/prisma");
const ensureAttendanceSchema_1 = require("../database/ensureAttendanceSchema");
const biometricExcelParser_service_1 = require("../services/biometricExcelParser.service");
const salary_controller_1 = require("./salary.controller");
const salaryCalculation_service_1 = require("../services/salaryCalculation.service");
const audit_service_1 = require("../services/audit.service");
const client_1 = require("@prisma/client");
function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}
async function getScopedCompanyEmployees(companyAdminId) {
    return prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "fullName", "email", "userCode", "deviceEmployeeId", "department", "jobTitle", "role", "adminId",
            COALESCE("basicSalary", 0) AS "basicSalary",
            COALESCE("dailyHours", 8) AS "dailyHours"
     FROM "User"
     WHERE COALESCE("adminId", "id") = $1
       AND "isDeleted" = false
       AND "status" <> 'SUSPENDED'
       AND "isSuperAdmin" = false
     ORDER BY "fullName" ASC`, companyAdminId);
}
function resolveCompanyAdminId(req) {
    const authUser = req.user;
    if (authUser.isSuperAdmin && typeof req.body?.companyAdminId === 'string' && req.body.companyAdminId.trim()) {
        return req.body.companyAdminId.trim();
    }
    return authUser.userId;
}
class AttendanceImportController {
    /**
     * POST /api/attendance-import/preview
     * Parses an uploaded biometric .xls/.xlsx sheet, matches employees strictly by
     * punching-machine Employee ID within the authenticated admin's company, and
     * returns a full structured preview without modifying the database.
     */
    static async previewImport(req, res, next) {
        try {
            await (0, salary_controller_1.ensureSalaryTable)();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            if (!req.file || !req.file.buffer) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Please upload a valid .xls or .xlsx punching sheet file.' },
                });
                return;
            }
            const companyAdminId = resolveCompanyAdminId(req);
            const fileHash = (0, crypto_1.createHash)('sha256').update(req.file.buffer).digest('hex');
            const parsed = (0, biometricExcelParser_service_1.parseBiometricExcelBuffer)(req.file.buffer);
            if (parsed.employees.length === 0) {
                res.status(400).json({
                    success: false,
                    error: {
                        message: 'No employee sections (e.g. "EmpID:- 38 EmpName:- ...") were detected in this Excel file. Please verify the file format.',
                    },
                });
                return;
            }
            const reqMonth = req.body?.month ? Number(req.body.month) : null;
            const reqYear = req.body?.year ? Number(req.body.year) : null;
            // Auto-detect target period:
            // 1) If requested (month, year) exists in the uploaded sheet, use it (filters multi-month sheets to that month only).
            // 2) Otherwise auto-select the latest period present in the sheet.
            const availablePeriods = parsed.availablePeriods || [];
            const requestedExists = reqMonth &&
                reqYear &&
                availablePeriods.some((p) => p.month === reqMonth && p.year === reqYear);
            const fallbackPeriod = availablePeriods.length > 0
                ? availablePeriods[availablePeriods.length - 1]
                : {
                    month: parsed.detectedMonth || new Date().getMonth() + 1,
                    year: parsed.detectedYear || new Date().getFullYear(),
                };
            const month = requestedExists ? reqMonth : fallbackPeriod.month;
            const year = requestedExists ? reqYear : fallbackPeriod.year;
            const { employees: periodEmployees, filteredOutRecordsCount } = (0, biometricExcelParser_service_1.filterParsedWorkbookByPeriod)(parsed, month, year);
            const monthHolidays = await (0, salaryCalculation_service_1.getHolidaysForMonth)(month, year);
            const holidayByDate = new Map(monthHolidays.map((h) => [h.holidayDate, h]));
            const annotateRecordWithHoliday = (rec) => {
                const h = holidayByDate.get(rec.attendanceDate);
                if (!h)
                    return rec;
                const punchedIn = (0, salaryCalculation_service_1.hasEmployeePunchedIn)(rec);
                return {
                    ...rec,
                    holiday: {
                        id: h.id,
                        reason: h.reason,
                        isPaid: h.isPaid,
                    },
                    effectiveStatus: h.isPaid
                        ? 'Paid Holiday'
                        : punchedIn
                            ? 'Present'
                            : 'Unpaid Holiday',
                };
            };
            // Check duplicate file upload warning
            const priorBatches = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "fileName", "createdAt"
         FROM "AttendanceImportBatch"
         WHERE "companyAdminId" = $1 AND "fileHash" = $2 AND "month" = $3 AND "year" = $4
         ORDER BY "createdAt" DESC
         LIMIT 1`, companyAdminId, fileHash, month, year);
            const companyEmployees = await getScopedCompanyEmployees(companyAdminId);
            // Strict exact-string map by deviceEmployeeId (preserves leading zeros like "0038")
            const employeeByDeviceId = new Map();
            for (const emp of companyEmployees) {
                const normalized = (0, ensureAttendanceSchema_1.normalizeDeviceEmployeeId)(emp.deviceEmployeeId);
                if (normalized) {
                    employeeByDeviceId.set(normalized, emp);
                }
            }
            const matchedEmployees = [];
            const unmatchedEmployees = [];
            let totalRecordsCount = 0;
            let manualPunchCount = 0;
            let flaggedRowsCount = 0;
            let totalWorkedMinutes = 0;
            let totalOvertimeMinutes = 0;
            for (const sec of periodEmployees) {
                const normalizedSheetId = (0, ensureAttendanceSchema_1.normalizeDeviceEmployeeId)(sec.deviceEmployeeId);
                const matchedUser = normalizedSheetId ? employeeByDeviceId.get(normalizedSheetId) : undefined;
                totalRecordsCount += sec.records.length;
                manualPunchCount += sec.summary.manualPunchCount;
                flaggedRowsCount += sec.summary.flaggedRowsCount;
                totalWorkedMinutes += sec.summary.totalWorkedMinutes;
                totalOvertimeMinutes += sec.summary.totalOvertimeMinutes;
                if (matchedUser) {
                    const nameMismatchWarning = Boolean(sec.sheetEmployeeName) &&
                        matchedUser.fullName.trim().toLowerCase() !== sec.sheetEmployeeName.trim().toLowerCase();
                    matchedEmployees.push({
                        deviceEmployeeId: sec.deviceEmployeeId,
                        sheetEmployeeName: sec.sheetEmployeeName,
                        headerRowNumber: sec.headerRowNumber,
                        matchedUser: {
                            id: matchedUser.id,
                            fullName: matchedUser.fullName,
                            userCode: matchedUser.userCode,
                            email: matchedUser.email,
                            department: matchedUser.department,
                            jobTitle: matchedUser.jobTitle,
                            deviceEmployeeId: matchedUser.deviceEmployeeId,
                        },
                        nameMismatchWarning,
                        summary: sec.summary,
                        records: sec.records.map(annotateRecordWithHoliday),
                    });
                }
                else {
                    unmatchedEmployees.push({
                        deviceEmployeeId: sec.deviceEmployeeId,
                        sheetEmployeeName: sec.sheetEmployeeName,
                        headerRowNumber: sec.headerRowNumber,
                        reason: `No employee in your company is mapped to Employee ID "${sec.deviceEmployeeId}".`,
                        summary: sec.summary,
                        records: sec.records.map(annotateRecordWithHoliday),
                    });
                }
            }
            const unmappedCompanyEmployees = companyEmployees
                .filter((e) => !(0, ensureAttendanceSchema_1.normalizeDeviceEmployeeId)(e.deviceEmployeeId) && e.role === client_1.Role.USER)
                .map((e) => ({
                id: e.id,
                fullName: e.fullName,
                userCode: e.userCode,
                email: e.email,
                department: e.department,
            }));
            res.json({
                success: true,
                data: {
                    fileName: req.file.originalname,
                    fileHash,
                    sheetName: parsed.sheetName,
                    month,
                    year,
                    availablePeriods,
                    filteredOutRecordsCount,
                    duplicateFileWarning: priorBatches.length > 0,
                    previousImport: priorBatches[0] || null,
                    totals: {
                        totalEmployeesInSheet: periodEmployees.length,
                        matchedEmployeesCount: matchedEmployees.length,
                        unmatchedEmployeesCount: unmatchedEmployees.length,
                        totalRecordsCount,
                        manualPunchCount,
                        flaggedRowsCount,
                        totalWorkedMinutes,
                        totalWorkedFormatted: (0, biometricExcelParser_service_1.formatMinutesToHHMM)(totalWorkedMinutes),
                        totalOvertimeMinutes,
                        totalOvertimeFormatted: (0, biometricExcelParser_service_1.formatMinutesToHHMM)(totalOvertimeMinutes),
                    },
                    matchedEmployees,
                    unmatchedEmployees,
                    unmappedCompanyEmployees,
                    holidays: monthHolidays,
                    parseWarnings: parsed.parseWarnings,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * POST /api/attendance-import/commit
     * Transactionally commits parsed attendance records for matched employees and
     * updates SalaryRecord workedHours & overtimeHours without double-counting.
     */
    static async commitImport(req, res, next) {
        try {
            await (0, salary_controller_1.ensureSalaryTable)();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            if (!req.file || !req.file.buffer) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Please upload the punching sheet file to commit the import.' },
                });
                return;
            }
            const authUser = req.user;
            const companyAdminId = resolveCompanyAdminId(req);
            const allowOverwrite = req.body?.allowOverwrite === 'true' || req.body?.allowOverwrite === true;
            const skipUnmatched = req.body?.skipUnmatched === 'true' || req.body?.skipUnmatched === true;
            let manualMappings = {};
            if (req.body?.manualMappings) {
                try {
                    manualMappings =
                        typeof req.body.manualMappings === 'string'
                            ? JSON.parse(req.body.manualMappings)
                            : req.body.manualMappings;
                }
                catch {
                    res.status(400).json({
                        success: false,
                        error: { message: 'Invalid manualMappings JSON payload.' },
                    });
                    return;
                }
            }
            const fileHash = (0, crypto_1.createHash)('sha256').update(req.file.buffer).digest('hex');
            const parsed = (0, biometricExcelParser_service_1.parseBiometricExcelBuffer)(req.file.buffer);
            if (parsed.employees.length === 0) {
                res.status(400).json({
                    success: false,
                    error: { message: 'No employee attendance sections found in file.' },
                });
                return;
            }
            const reqMonth = req.body?.month ? Number(req.body.month) : null;
            const reqYear = req.body?.year ? Number(req.body.year) : null;
            const availablePeriods = parsed.availablePeriods || [];
            const requestedExists = reqMonth &&
                reqYear &&
                availablePeriods.some((p) => p.month === reqMonth && p.year === reqYear);
            const fallbackPeriod = availablePeriods.length > 0
                ? availablePeriods[availablePeriods.length - 1]
                : {
                    month: parsed.detectedMonth || new Date().getMonth() + 1,
                    year: parsed.detectedYear || new Date().getFullYear(),
                };
            const month = requestedExists ? reqMonth : fallbackPeriod.month;
            const year = requestedExists ? reqYear : fallbackPeriod.year;
            const { employees: periodEmployees } = (0, biometricExcelParser_service_1.filterParsedWorkbookByPeriod)(parsed, month, year);
            if (!allowOverwrite) {
                const existingBatch = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "createdAt"
           FROM "AttendanceImportBatch"
           WHERE "companyAdminId" = $1 AND "fileHash" = $2 AND "month" = $3 AND "year" = $4
           LIMIT 1`, companyAdminId, fileHash, month, year);
                if (existingBatch.length > 0) {
                    res.status(409).json({
                        success: false,
                        error: {
                            message: 'This exact punching sheet was already imported for this period. Enable "Overwrite existing records" to re-import safely.',
                        },
                    });
                    return;
                }
            }
            const companyEmployees = await getScopedCompanyEmployees(companyAdminId);
            const employeeById = new Map(companyEmployees.map((e) => [e.id, e]));
            const employeeByDeviceId = new Map();
            for (const emp of companyEmployees) {
                const normalized = (0, ensureAttendanceSchema_1.normalizeDeviceEmployeeId)(emp.deviceEmployeeId);
                if (normalized) {
                    employeeByDeviceId.set(normalized, emp);
                }
            }
            const resolvedSections = [];
            const unresolvedIds = [];
            for (const sec of periodEmployees) {
                const normalizedId = (0, ensureAttendanceSchema_1.normalizeDeviceEmployeeId)(sec.deviceEmployeeId);
                if (!normalizedId)
                    continue;
                let targetUser = employeeByDeviceId.get(normalizedId);
                let assignedNewMapping = false;
                if (!targetUser && manualMappings[normalizedId]) {
                    const mappedUserId = String(manualMappings[normalizedId]).trim();
                    const candidate = employeeById.get(mappedUserId);
                    if (!candidate) {
                        res.status(403).json({
                            success: false,
                            error: {
                                message: `Invalid employee mapping for Employee ID "${normalizedId}": user does not belong to your company.`,
                            },
                        });
                        return;
                    }
                    targetUser = candidate;
                    assignedNewMapping = true;
                }
                if (!targetUser) {
                    unresolvedIds.push(normalizedId);
                    continue;
                }
                resolvedSections.push({ section: sec, targetUser, assignedNewMapping });
            }
            if (unresolvedIds.length > 0 && !skipUnmatched) {
                res.status(400).json({
                    success: false,
                    error: {
                        message: `${unresolvedIds.length} Employee ID(s) in the sheet are unmatched (${unresolvedIds.slice(0, 5).join(', ')}). Map them or confirm skipping unmatched records.`,
                    },
                });
                return;
            }
            if (resolvedSections.length === 0) {
                res.status(400).json({
                    success: false,
                    error: { message: 'No matched employees to import.' },
                });
                return;
            }
            const batchId = (0, crypto_1.randomUUID)();
            let committedRecordsCount = 0;
            let manualPunchCount = 0;
            let flaggedRowsCount = 0;
            let totalWorkedMinutes = 0;
            let totalOvertimeMinutes = 0;
            const impactedUserMonths = new Set();
            await prisma_1.prisma.$transaction(async (tx) => {
                for (const item of resolvedSections) {
                    totalWorkedMinutes += item.section.summary.totalWorkedMinutes;
                    totalOvertimeMinutes += item.section.summary.totalOvertimeMinutes;
                    manualPunchCount += item.section.summary.manualPunchCount;
                    flaggedRowsCount += item.section.summary.flaggedRowsCount;
                }
                await tx.$executeRawUnsafe(`INSERT INTO "AttendanceImportBatch" (
            "id", "companyAdminId", "uploadedById", "fileName", "fileHash", "month", "year",
            "totalEmployeesInSheet", "matchedEmployeesCount", "unmatchedEmployeesCount",
            "totalRecordsCount", "manualPunchCount", "flaggedRowsCount",
            "totalWorkedMinutes", "totalOvertimeMinutes", "status", "summaryJson", "createdAt"
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10,
            $11, $12, $13,
            $14, $15, 'COMMITTED', $16::jsonb, NOW()
          )`, batchId, companyAdminId, authUser.userId, req.file.originalname, fileHash, month, year, periodEmployees.length, resolvedSections.length, unresolvedIds.length, resolvedSections.reduce((acc, s) => acc + s.section.records.length, 0), manualPunchCount, flaggedRowsCount, totalWorkedMinutes, totalOvertimeMinutes, JSON.stringify({
                    sheetName: parsed.sheetName,
                    unresolvedIds,
                    matchedUserIds: resolvedSections.map((r) => r.targetUser.id),
                }));
                const recordsToUpsert = [];
                for (const { section, targetUser, assignedNewMapping } of resolvedSections) {
                    if (assignedNewMapping) {
                        await tx.$executeRawUnsafe(`UPDATE "User" SET "deviceEmployeeId" = $1, "updatedAt" = NOW() WHERE "id" = $2`, section.deviceEmployeeId, targetUser.id);
                    }
                    for (const rec of section.records) {
                        recordsToUpsert.push({
                            recId: (0, crypto_1.randomUUID)(),
                            userId: targetUser.id,
                            deviceEmployeeId: section.deviceEmployeeId,
                            rec,
                        });
                        committedRecordsCount++;
                        impactedUserMonths.add(`${targetUser.id}|${rec.year}|${rec.month}`);
                    }
                }
                // Bulk upsert AttendanceRecord in chunks of 200 rows to avoid per-row round-trips and transaction timeouts
                const CHUNK_SIZE = 200;
                for (let offset = 0; offset < recordsToUpsert.length; offset += CHUNK_SIZE) {
                    const chunk = recordsToUpsert.slice(offset, offset + CHUNK_SIZE);
                    const valuesSql = [];
                    const params = [];
                    for (const item of chunk) {
                        const base = params.length;
                        valuesSql.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, ` +
                            `$${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, ` +
                            `$${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, ` +
                            `$${base + 14}, $${base + 15}, $${base + 16}, $${base + 17}, ` +
                            `$${base + 18}, $${base + 19}, $${base + 20}, $${base + 21}::jsonb, ` +
                            `$${base + 22}, $${base + 23}, $${base + 24}::jsonb, $${base + 25}, ` +
                            `$${base + 26}, $${base + 27}, NOW(), NOW())`);
                        params.push(item.recId, companyAdminId, item.userId, batchId, item.deviceEmployeeId, item.rec.attendanceDate, item.rec.month, item.rec.year, item.rec.shift, item.rec.inTime, item.rec.inDevice, item.rec.outTime, item.rec.outDevice, item.rec.totalMinutes, item.rec.totalHrsFormatted, item.rec.overtimeMinutes, item.rec.overtimeHrsFormatted, item.rec.rawStatus, item.rec.normalizedStatus, item.rec.isManualPunch, JSON.stringify(item.rec.manualPunchFields), item.rec.missingInPunch, item.rec.missingOutPunch, JSON.stringify(item.rec.punchEvents), item.rec.rowCountForDate, item.rec.needsReview, item.rec.reviewReason);
                    }
                    await tx.$executeRawUnsafe(`INSERT INTO "AttendanceRecord" (
              "id", "companyAdminId", "userId", "batchId", "deviceEmployeeId",
              "attendanceDate", "month", "year", "shift",
              "inTime", "inDevice", "outTime", "outDevice",
              "totalMinutes", "totalHrsFormatted", "overtimeMinutes", "overtimeHrsFormatted",
              "rawStatus", "normalizedStatus", "isManualPunch", "manualPunchFields",
              "missingInPunch", "missingOutPunch", "punchEventsJson", "rowCountForDate",
              "needsReview", "reviewReason", "createdAt", "updatedAt"
            ) VALUES ${valuesSql.join(', ')}
            ON CONFLICT ("userId", "attendanceDate")
            DO UPDATE SET
              "batchId" = EXCLUDED."batchId",
              "deviceEmployeeId" = EXCLUDED."deviceEmployeeId",
              "shift" = EXCLUDED."shift",
              "inTime" = EXCLUDED."inTime",
              "inDevice" = EXCLUDED."inDevice",
              "outTime" = EXCLUDED."outTime",
              "outDevice" = EXCLUDED."outDevice",
              "totalMinutes" = EXCLUDED."totalMinutes",
              "totalHrsFormatted" = EXCLUDED."totalHrsFormatted",
              "overtimeMinutes" = EXCLUDED."overtimeMinutes",
              "overtimeHrsFormatted" = EXCLUDED."overtimeHrsFormatted",
              "rawStatus" = EXCLUDED."rawStatus",
              "normalizedStatus" = EXCLUDED."normalizedStatus",
              "isManualPunch" = EXCLUDED."isManualPunch",
              "manualPunchFields" = EXCLUDED."manualPunchFields",
              "missingInPunch" = EXCLUDED."missingInPunch",
              "missingOutPunch" = EXCLUDED."missingOutPunch",
              "punchEventsJson" = EXCLUDED."punchEventsJson",
              "rowCountForDate" = EXCLUDED."rowCountForDate",
              "needsReview" = EXCLUDED."needsReview",
              "reviewReason" = EXCLUDED."reviewReason",
              "updatedAt" = NOW()`, ...params);
                }
                // Recompute monthly SalaryRecord totals from persisted AttendanceRecord rows + month holidays
                const holidaysByPeriodCache = new Map();
                for (const key of impactedUserMonths) {
                    const [userId, yrStr, moStr] = key.split('|');
                    const recYear = Number(yrStr);
                    const recMonth = Number(moStr);
                    const emp = employeeById.get(userId);
                    if (!emp)
                        continue;
                    const periodKey = `${recYear}|${recMonth}`;
                    let monthHolidays = holidaysByPeriodCache.get(periodKey);
                    if (!monthHolidays) {
                        monthHolidays = await (0, salaryCalculation_service_1.getHolidaysForMonth)(recMonth, recYear, tx);
                        holidaysByPeriodCache.set(periodKey, monthHolidays);
                    }
                    const attendanceRows = (await tx.$queryRawUnsafe(`SELECT "attendanceDate", "totalMinutes", "overtimeMinutes", "normalizedStatus", "rawStatus", "inTime", "outTime"
             FROM "AttendanceRecord"
             WHERE "userId" = $1 AND "month" = $2 AND "year" = $3`, userId, recMonth, recYear));
                    const existingSalRows = await tx.$queryRawUnsafe(`SELECT "otherDeduction", "bonus", "status", "remarks", "basicSalary", "dailyHours"
             FROM "SalaryRecord"
             WHERE "userId" = $1 AND "month" = $2 AND "year" = $3
             LIMIT 1`, userId, recMonth, recYear);
                    const existingSal = existingSalRows[0];
                    const basicSalary = Number(emp.basicSalary) > 0
                        ? Number(emp.basicSalary)
                        : Number(existingSal?.basicSalary) || 0;
                    const dailyHours = Number(emp.dailyHours) > 0
                        ? Number(emp.dailyHours)
                        : Number(existingSal?.dailyHours) || 8;
                    const calc = (0, salaryCalculation_service_1.calculateMonthlySalaryWithHolidays)({
                        month: recMonth,
                        year: recYear,
                        basicSalary,
                        dailyHours,
                        attendanceRecords: attendanceRows,
                        holidays: monthHolidays,
                        otherDeduction: Number(existingSal?.otherDeduction || 0),
                        bonus: Number(existingSal?.bonus || 0),
                    });
                    const salId = (0, crypto_1.randomUUID)();
                    const status = existingSal?.status === 'PAID' ? 'PAID' : 'PENDING';
                    await tx.$executeRawUnsafe(`INSERT INTO "SalaryRecord" (
              "id", "userId", "adminId", "month", "year",
              "basicSalary", "dailyHours", "monthlyHours", "workedHours", "sheetUploaded", "perHourRate",
              "overtimeHours", "overtimePay",
              "fullLeaveDays", "halfDays", "lessHours", "otherDeduction", "totalDeduction",
              "bonus", "netSalary", "status", "remarks", "createdAt", "updatedAt"
            ) VALUES (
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
              "updatedAt" = NOW()`, salId, userId, emp.adminId || companyAdminId, recMonth, recYear, calc.basicSalary, calc.dailyHours, calc.monthlyHours, calc.workedHours, calc.perHourRate, calc.overtimeHours, calc.overtimePay, calc.fullLeaveDays, calc.halfDays, calc.lessHours, calc.otherDeduction, calc.totalDeduction, calc.bonus, calc.netSalary, status, existingSal?.remarks || null);
                }
            }, { maxWait: 15000, timeout: 60000 });
            await audit_service_1.AuditService.log({
                actorId: authUser.userId,
                action: 'ATTENDANCE_SHEET_COMMITTED',
                entityType: 'ATTENDANCE_IMPORT',
                entityId: batchId,
                metadata: {
                    fileName: req.file.originalname,
                    month,
                    year,
                    matchedEmployees: resolvedSections.length,
                    skippedUnmatched: unresolvedIds.length,
                    committedRecordsCount,
                    manualPunchCount,
                    totalOvertimeMinutes,
                },
                req,
            });
            res.status(201).json({
                success: true,
                data: {
                    batchId,
                    matchedCount: resolvedSections.length,
                    skippedUnmatchedCount: unresolvedIds.length,
                    committedRecordsCount,
                    manualPunchCount,
                    totalWorkedMinutes,
                    totalWorkedFormatted: (0, biometricExcelParser_service_1.formatMinutesToHHMM)(totalWorkedMinutes),
                    totalOvertimeMinutes,
                    totalOvertimeFormatted: (0, biometricExcelParser_service_1.formatMinutesToHHMM)(totalOvertimeMinutes),
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * DELETE /api/attendance-import/period?month=10&year=2026
     * Removes mistakenly uploaded punching sheet data (AttendanceRecord + AttendanceImportBatch)
     * for the authenticated admin's company and resets unpaid SalaryRecord sheet fields.
     */
    static async removeImportedPeriod(req, res, next) {
        try {
            await (0, salary_controller_1.ensureSalaryTable)();
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const authUser = req.user;
            const companyAdminId = resolveCompanyAdminId(req);
            const month = Number(req.query.month || req.body?.month);
            const year = Number(req.query.year || req.body?.year);
            if (!month || month < 1 || month > 12 || !year || year < 2000 || year > 2100) {
                res.status(400).json({
                    success: false,
                    error: { message: 'Valid month (1-12) and year are required.' },
                });
                return;
            }
            let deletedRecordsCount = 0;
            let deletedBatchesCount = 0;
            let resetSalaryCount = 0;
            let preservedPaidCount = 0;
            await prisma_1.prisma.$transaction(async (tx) => {
                const deletedRecords = await tx.$queryRawUnsafe(`DELETE FROM "AttendanceRecord"
           WHERE "companyAdminId" = $1 AND "month" = $2 AND "year" = $3
           RETURNING "id"`, companyAdminId, month, year);
                deletedRecordsCount = deletedRecords.length;
                const deletedBatches = await tx.$queryRawUnsafe(`DELETE FROM "AttendanceImportBatch"
           WHERE "companyAdminId" = $1 AND "month" = $2 AND "year" = $3
           RETURNING "id"`, companyAdminId, month, year);
                deletedBatchesCount = deletedBatches.length;
                // Reset sheet-derived fields on SalaryRecord for this company & period
                const salaryRows = await tx.$queryRawUnsafe(`SELECT sr."id", sr."userId", sr."basicSalary", sr."dailyHours",
                  sr."otherDeduction", sr."bonus", sr."status", sr."sheetUploaded"
           FROM "SalaryRecord" sr
           JOIN "User" u ON u."id" = sr."userId"
           WHERE COALESCE(u."adminId", u."id") = $1
             AND sr."month" = $2
             AND sr."year" = $3
             AND sr."sheetUploaded" = true`, companyAdminId, month, year);
                for (const row of salaryRows) {
                    if (row.status === 'PAID') {
                        preservedPaidCount++;
                        continue;
                    }
                    const calc = (0, salaryCalculation_service_1.calculateSalaryFields)({
                        month,
                        year,
                        basicSalary: Number(row.basicSalary) || 0,
                        dailyHours: Number(row.dailyHours) || 8,
                        workedHours: null,
                        overtimeHours: 0,
                        fullLeaveDays: 0,
                        halfDays: 0,
                        lessHours: 0,
                        otherDeduction: Number(row.otherDeduction) || 0,
                        bonus: Number(row.bonus) || 0,
                    });
                    await tx.$executeRawUnsafe(`UPDATE "SalaryRecord"
             SET "workedHours" = NULL,
                 "sheetUploaded" = false,
                 "overtimeHours" = 0,
                 "overtimePay" = 0,
                 "fullLeaveDays" = 0,
                 "halfDays" = 0,
                 "lessHours" = 0,
                 "totalDeduction" = $1,
                 "netSalary" = $2,
                 "updatedAt" = NOW()
             WHERE "id" = $3`, calc.totalDeduction, calc.netSalary, row.id);
                    resetSalaryCount++;
                }
            }, { maxWait: 15000, timeout: 60000 });
            await audit_service_1.AuditService.log({
                actorId: authUser.userId,
                action: 'ATTENDANCE_SHEET_REMOVED',
                entityType: 'ATTENDANCE_IMPORT',
                entityId: `${year}-${month}`,
                metadata: {
                    month,
                    year,
                    deletedRecordsCount,
                    deletedBatchesCount,
                    resetSalaryCount,
                    preservedPaidCount,
                },
                req,
            });
            res.json({
                success: true,
                data: {
                    month,
                    year,
                    deletedRecordsCount,
                    deletedBatchesCount,
                    resetSalaryCount,
                    preservedPaidCount,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * GET /api/attendance-import/batches
     */
    static async listBatches(req, res, next) {
        try {
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const authUser = req.user;
            const companyAdminId = authUser.userId;
            const batches = await prisma_1.prisma.$queryRawUnsafe(`SELECT "id", "fileName", "month", "year", "totalEmployeesInSheet",
                "matchedEmployeesCount", "unmatchedEmployeesCount", "totalRecordsCount",
                "manualPunchCount", "flaggedRowsCount", "totalWorkedMinutes", "totalOvertimeMinutes",
                "status", "createdAt"
         FROM "AttendanceImportBatch"
         WHERE "companyAdminId" = $1
         ORDER BY "createdAt" DESC
         LIMIT 25`, companyAdminId);
            res.json({ success: true, data: { batches } });
        }
        catch (error) {
            next(error);
        }
    }
    /**
     * GET /api/attendance-import/records
     */
    static async listRecords(req, res, next) {
        try {
            await (0, ensureAttendanceSchema_1.ensureAttendanceSchema)();
            const authUser = req.user;
            const month = Number(req.query.month) || new Date().getMonth() + 1;
            const year = Number(req.query.year) || new Date().getFullYear();
            const requestedUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
            const isAdmin = authUser.role === client_1.Role.ADMIN || authUser.isSuperAdmin;
            const targetUserId = isAdmin ? requestedUserId : authUser.userId;
            const params = [month, year];
            let whereSql = `ar."month" = $1 AND ar."year" = $2`;
            if (!authUser.isSuperAdmin) {
                const companyAdminId = isAdmin ? authUser.userId : authUser.adminId || '__NONE__';
                params.push(companyAdminId);
                whereSql += ` AND ar."companyAdminId" = $${params.length}`;
            }
            if (targetUserId) {
                params.push(targetUserId);
                whereSql += ` AND ar."userId" = $${params.length}`;
            }
            const records = await prisma_1.prisma.$queryRawUnsafe(`SELECT ar."id", ar."userId", ar."deviceEmployeeId", ar."attendanceDate",
                ar."shift", ar."inTime", ar."inDevice", ar."outTime", ar."outDevice",
                ar."totalMinutes", ar."totalHrsFormatted",
                ar."overtimeMinutes", ar."overtimeHrsFormatted",
                ar."rawStatus", ar."normalizedStatus",
                ar."isManualPunch", ar."manualPunchFields",
                ar."missingInPunch", ar."missingOutPunch",
                ar."rowCountForDate", ar."needsReview", ar."reviewReason",
                u."fullName", u."userCode", u."department"
         FROM "AttendanceRecord" ar
         JOIN "User" u ON u."id" = ar."userId"
         WHERE ${whereSql}
         ORDER BY ar."attendanceDate" ASC, u."fullName" ASC`, ...params);
            const monthHolidays = await (0, salaryCalculation_service_1.getHolidaysForMonth)(month, year);
            const holidayByDate = new Map(monthHolidays.map((h) => [h.holidayDate, h]));
            const annotatedRecords = records.map((rec) => {
                const h = holidayByDate.get(rec.attendanceDate);
                if (!h)
                    return rec;
                const punchedIn = (0, salaryCalculation_service_1.hasEmployeePunchedIn)(rec);
                return {
                    ...rec,
                    holiday: {
                        id: h.id,
                        reason: h.reason,
                        isPaid: h.isPaid,
                    },
                    effectiveStatus: h.isPaid
                        ? 'Paid Holiday'
                        : punchedIn
                            ? 'Present'
                            : 'Unpaid Holiday',
                };
            });
            res.json({ success: true, data: { records: annotatedRecords, holidays: monthHolidays } });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.AttendanceImportController = AttendanceImportController;
