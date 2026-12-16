import { Router } from 'express';
import { LeaveController } from '../controllers/leave.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrPermission } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const createLeaveSchema = z.object({
  applicantName: z.string().optional(),
  leaveType: z.string().optional().default('Holiday'),
  startDate: z.string().min(1, 'Start date is required'),
  endDate: z.string().optional(),
  reason: z.string().min(3, 'Reason must be at least 3 characters'),
});

const rejectLeaveSchema = z.object({
  rejectionReason: z.string().min(3, 'A reason for rejecting the leave is compulsory'),
});

const cancelRequestSchema = z.object({
  cancelReason: z.string().min(3, 'Please provide a reason for cancelling the leave'),
  cancelDates: z.array(z.string()).optional(),
});

router.use(requireAuth);

router.get('/', LeaveController.listLeaves);
router.post('/', validateRequest({ body: createLeaveSchema }), LeaveController.createLeave);
router.post('/:id/cancel-request', validateRequest({ body: cancelRequestSchema }), LeaveController.requestCancellation);
router.patch('/:id/approve', requireAdminOrPermission('approve_leaves'), LeaveController.approveLeave);
router.patch('/:id/reject', requireAdminOrPermission('approve_leaves'), validateRequest({ body: rejectLeaveSchema }), LeaveController.rejectLeave);
router.patch('/:id/approve-cancel', requireAdminOrPermission('approve_leaves'), LeaveController.approveCancellation);
router.patch('/:id/decline-cancel', requireAdminOrPermission('approve_leaves'), LeaveController.declineCancellation);
router.delete('/:id', LeaveController.deleteLeave);

export default router;

