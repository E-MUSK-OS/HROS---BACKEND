import { Router } from 'express';
import { ReportController } from '../controllers/report.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const submitReportSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().min(2),
  description: z.string().min(5),
  progressReported: z.number().min(0).max(100).optional(),
  evidence: z
    .array(
      z.object({
        fileKey: z.string(),
        fileName: z.string(),
        fileSize: z.number().optional(),
        mimeType: z.string().optional(),
        fileUrl: z.string(),
      })
    )
    .optional(),
});

const reviewReportSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED']),
  feedback: z.string().optional().nullable(),
});

router.use(requireAuth);

router.get('/', ReportController.listReports);
router.get('/user-summaries', ReportController.getUserSummaries);
router.get('/user-summaries/:userId', ReportController.getUserReportDetail);
router.get('/:id', ReportController.getReport);
router.post('/', validateRequest({ body: submitReportSchema }), ReportController.submitReport);
router.post('/:id/review', requireAdmin, validateRequest({ body: reviewReportSchema }), ReportController.reviewReport);

export default router;
