"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const leave_controller_1 = require("../controllers/leave.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const createLeaveSchema = zod_1.z.object({
    applicantName: zod_1.z.string().optional(),
    leaveType: zod_1.z.string().optional().default('Holiday'),
    startDate: zod_1.z.string().min(1, 'Start date is required'),
    endDate: zod_1.z.string().optional(),
    reason: zod_1.z.string().min(3, 'Reason must be at least 3 characters'),
});
const rejectLeaveSchema = zod_1.z.object({
    rejectionReason: zod_1.z.string().min(3, 'A reason for rejecting the leave is compulsory'),
});
const cancelRequestSchema = zod_1.z.object({
    cancelReason: zod_1.z.string().min(3, 'Please provide a reason for cancelling the leave'),
    cancelDates: zod_1.z.array(zod_1.z.string()).optional(),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', leave_controller_1.LeaveController.listLeaves);
router.post('/', (0, validation_middleware_1.validateRequest)({ body: createLeaveSchema }), leave_controller_1.LeaveController.createLeave);
router.post('/:id/cancel-request', (0, validation_middleware_1.validateRequest)({ body: cancelRequestSchema }), leave_controller_1.LeaveController.requestCancellation);
router.patch('/:id/approve', role_middleware_1.requireAdmin, leave_controller_1.LeaveController.approveLeave);
router.patch('/:id/reject', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: rejectLeaveSchema }), leave_controller_1.LeaveController.rejectLeave);
router.patch('/:id/approve-cancel', role_middleware_1.requireAdmin, leave_controller_1.LeaveController.approveCancellation);
router.patch('/:id/decline-cancel', role_middleware_1.requireAdmin, leave_controller_1.LeaveController.declineCancellation);
router.delete('/:id', leave_controller_1.LeaveController.deleteLeave);
exports.default = router;
