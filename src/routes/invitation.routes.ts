import { Router } from 'express';
import { InvitationController } from '../controllers/invitation.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin, requireAdminOrSupervisor } from '../middlewares/role.middleware';
import { invitationLimiter, authLimiter } from '../middlewares/rateLimiter.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const createInvitationSchema = z.object({
  email: z.string().email(),
  department: z.string().optional(),
  jobTitle: z.string().optional(),
  userCode: z.string().optional(),
  deviceEmployeeId: z.string().max(50).optional().nullable(),
  isSupervisor: z.boolean().optional(),
});

const validateTokenSchema = z.object({
  token: z.string().min(10),
});

const acceptInvitationSchema = z.object({
  token: z.string().min(10),
  fullName: z.string().min(2),
  password: z.string().min(8),
  phone: z.string().regex(/^\d{10}$/, 'Phone number must be exactly 10 digits'),
  department: z.string().optional(),
  jobTitle: z.string().optional(),
  timezone: z.string().optional(),
  dateOfBirth: z.string().optional().refine((val) => {
    if (!val) return true;
    const d = new Date(val);
    return !isNaN(d.getTime()) && d <= new Date();
  }, 'Date of Birth must be a valid date and cannot be in the future'),
});

// Admin & Supervisor endpoints
router.post(
  '/',
  requireAuth,
  requireAdminOrSupervisor,
  invitationLimiter,
  validateRequest({ body: createInvitationSchema }),
  InvitationController.createInvitation
);

router.get('/next-code', requireAuth, requireAdminOrSupervisor, InvitationController.getNextCode);
router.get('/', requireAuth, requireAdminOrSupervisor, InvitationController.listInvitations);
router.post('/:id/resend', requireAuth, requireAdminOrSupervisor, invitationLimiter, InvitationController.resendInvitation);
router.post('/:id/cancel', requireAuth, requireAdminOrSupervisor, InvitationController.cancelInvitation);
router.delete('/:id', requireAuth, requireAdminOrSupervisor, InvitationController.deleteInvitation);

// Public endpoints for recipient onboarding
router.post(
  '/validate',
  authLimiter,
  validateRequest({ body: validateTokenSchema }),
  InvitationController.validateInvitationToken
);

router.post(
  '/accept',
  authLimiter,
  validateRequest({ body: acceptInvitationSchema }),
  InvitationController.acceptInvitation
);

export default router;
