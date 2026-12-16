import { Router } from 'express';
import { SalaryController } from '../controllers/salary.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrPermission } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const upsertSalarySchema = z.object({
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(2000).max(2100),
  basicSalary: z.number().min(0),
  dailyHours: z.number().min(0.5).max(24).default(8),
  monthlyHours: z.number().min(1).max(744).optional(),
  workedHours: z.number().min(0).max(744).optional().nullable(),
  overtimeHours: z.number().min(0).max(500).default(0),
  fullLeaveDays: z.number().min(0).max(31).default(0),
  halfDays: z.number().min(0).max(62).default(0),
  lessHours: z.number().min(0).max(744).default(0),
  otherDeduction: z.number().min(0).default(0),
  bonus: z.number().min(0).default(0),
  status: z.enum(['PENDING', 'PAID']).default('PENDING'),
  remarks: z.string().max(500).optional().nullable(),
});

const importSheetSchema = z.object({
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(2000).max(2100),
  rows: z
    .array(
      z.object({
        identifier: z.string().min(1),
        workedHours: z.number().min(0).max(744).optional(),
        overtimeHours: z.number().min(0).optional(),
        fullLeaveDays: z.number().min(0).optional(),
        halfDays: z.number().min(0).optional(),
        lessHours: z.number().min(0).optional(),
        otherDeduction: z.number().min(0).optional(),
        bonus: z.number().min(0).optional(),
        remarks: z.string().max(500).optional().nullable(),
      })
    )
    .min(1),
});

router.use(requireAuth);

router.get('/', SalaryController.listSalaries);
router.post('/import-sheet', requireAdminOrPermission('manage_salary'), validateRequest({ body: importSheetSchema }), SalaryController.importPunchingSheet);
router.put('/:userId', requireAdminOrPermission('manage_salary'), validateRequest({ body: upsertSalarySchema }), SalaryController.upsertSalary);

export default router;

