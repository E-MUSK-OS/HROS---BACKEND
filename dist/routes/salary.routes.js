"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const salary_controller_1 = require("../controllers/salary.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const upsertSalarySchema = zod_1.z.object({
    month: zod_1.z.number().int().min(1).max(12),
    year: zod_1.z.number().int().min(2000).max(2100),
    basicSalary: zod_1.z.number().min(0),
    dailyHours: zod_1.z.number().min(0.5).max(24).default(8),
    monthlyHours: zod_1.z.number().min(1).max(744).optional(),
    workedHours: zod_1.z.number().min(0).max(744).optional().nullable(),
    overtimeHours: zod_1.z.number().min(0).max(500).default(0),
    fullLeaveDays: zod_1.z.number().min(0).max(31).default(0),
    halfDays: zod_1.z.number().min(0).max(62).default(0),
    lessHours: zod_1.z.number().min(0).max(744).default(0),
    otherDeduction: zod_1.z.number().min(0).default(0),
    bonus: zod_1.z.number().min(0).default(0),
    status: zod_1.z.enum(['PENDING', 'PAID']).default('PENDING'),
    remarks: zod_1.z.string().max(500).optional().nullable(),
});
const importSheetSchema = zod_1.z.object({
    month: zod_1.z.number().int().min(1).max(12),
    year: zod_1.z.number().int().min(2000).max(2100),
    rows: zod_1.z
        .array(zod_1.z.object({
        identifier: zod_1.z.string().min(1),
        workedHours: zod_1.z.number().min(0).max(744).optional(),
        overtimeHours: zod_1.z.number().min(0).optional(),
        fullLeaveDays: zod_1.z.number().min(0).optional(),
        halfDays: zod_1.z.number().min(0).optional(),
        lessHours: zod_1.z.number().min(0).optional(),
        otherDeduction: zod_1.z.number().min(0).optional(),
        bonus: zod_1.z.number().min(0).optional(),
        remarks: zod_1.z.string().max(500).optional().nullable(),
    }))
        .min(1),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', salary_controller_1.SalaryController.listSalaries);
router.post('/import-sheet', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: importSheetSchema }), salary_controller_1.SalaryController.importPunchingSheet);
router.put('/:userId', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: upsertSalarySchema }), salary_controller_1.SalaryController.upsertSalary);
exports.default = router;
