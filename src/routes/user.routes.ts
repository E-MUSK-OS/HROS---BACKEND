import { Router } from 'express';
import { UserController } from '../controllers/user.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const updateProfileSchema = z.object({
  fullName: z.string().min(2).optional(),
  phone: z.string().regex(/^\d{10}$/, 'Phone number must be exactly 10 digits').optional().nullable().or(z.literal('')),
  department: z.string().optional().nullable(),
  jobTitle: z.string().optional().nullable(),
  timezone: z.string().optional(),
  avatarUrl: z.string().optional().nullable(),
  notificationPreferences: z.any().optional(),
  userCodePrefix: z.string().optional().nullable(),
  dateOfBirth: z.string().optional().nullable().refine((val) => {
    if (!val) return true;
    const d = new Date(val);
    return !isNaN(d.getTime()) && d <= new Date();
  }, 'Date of Birth must be a valid date and cannot be in the future'),
  showBirthdayToTeam: z.boolean().optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']),
});

const updateMemberSchema = z.object({
  role: z.enum(['ADMIN', 'USER']).optional(),
  isSupervisor: z.boolean().optional(),
  department: z.string().optional().nullable(),
  jobTitle: z.string().optional().nullable(),
  basicSalary: z.number().min(0).optional(),
  dailyHours: z.number().min(0.5).max(24).optional(),
  deviceEmployeeId: z.string().max(50).optional().nullable(),
});

router.use(requireAuth);

router.get('/', requireAdmin, UserController.listMembers);
router.get('/select', UserController.listActiveMembersForSelect);
router.put('/profile', validateRequest({ body: updateProfileSchema }), UserController.updateOwnProfile);
router.get('/:id', UserController.getMember);
router.patch('/:id', requireAdmin, validateRequest({ body: updateMemberSchema }), UserController.updateMember);
router.patch('/:id/status', requireAdmin, validateRequest({ body: updateStatusSchema }), UserController.updateMemberStatus);
router.delete('/:id', requireAdmin, UserController.deleteMember);

export default router;
