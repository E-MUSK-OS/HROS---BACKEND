"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const report_controller_1 = require("../controllers/report.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const submitReportSchema = zod_1.z.object({
    taskId: zod_1.z.string().min(1),
    title: zod_1.z.string().min(2),
    description: zod_1.z.string().min(5),
    progressReported: zod_1.z.number().min(0).max(100).optional(),
    evidence: zod_1.z
        .array(zod_1.z.object({
        fileKey: zod_1.z.string(),
        fileName: zod_1.z.string(),
        fileSize: zod_1.z.number().optional(),
        mimeType: zod_1.z.string().optional(),
        fileUrl: zod_1.z.string(),
    }))
        .optional(),
});
const reviewReportSchema = zod_1.z.object({
    status: zod_1.z.enum(['APPROVED', 'REJECTED', 'CHANGES_REQUESTED']),
    feedback: zod_1.z.string().optional().nullable(),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', report_controller_1.ReportController.listReports);
router.get('/user-summaries', report_controller_1.ReportController.getUserSummaries);
router.get('/user-summaries/:userId', report_controller_1.ReportController.getUserReportDetail);
router.get('/:id', report_controller_1.ReportController.getReport);
router.post('/', (0, validation_middleware_1.validateRequest)({ body: submitReportSchema }), report_controller_1.ReportController.submitReport);
router.post('/:id/review', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: reviewReportSchema }), report_controller_1.ReportController.reviewReport);
exports.default = router;
