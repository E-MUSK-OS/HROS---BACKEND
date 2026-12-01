import { Router } from 'express';
import { AuthController } from '../controllers/auth.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { authLimiter, loginLimiter } from '../middlewares/rateLimiter.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  otp: z.string().trim().optional(),
});

const setupAdminSchema = z.object({
  fullName: z.string().min(2),
  email: z.string().email(),
  password: z.string().min(8),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const verifyOtpSchema = z.object({
  email: z.string().email(),
  otp: z.string().min(4).max(10),
});

const resetPasswordSchema = z
  .object({
    email: z.string().email().optional(),
    otp: z.string().optional(),
    token: z.string().optional(),
    newPassword: z.string().min(6),
  })
  .refine((data) => (data.email && data.otp) || data.token, {
    message: 'Either (email and otp) or token must be provided',
  });

const registerSchema = z.object({
  fullName: z.string().min(2, 'Full name must be at least 2 characters'),
  email: z.string().email('Valid email address is required'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  role: z.enum(['ADMIN', 'USER', 'MASTER_ADMIN']).default('USER'),
  phone: z.string().regex(/^\d{10}$/, 'Phone number must be exactly 10 digits').optional().nullable().or(z.literal('')),
  department: z.string().optional(),
  jobTitle: z.string().optional(),
});

// Setup status check
router.get('/setup-status', AuthController.checkSetupStatus);

// First-time admin initialization
router.post('/setup-admin', authLimiter, validateRequest({ body: setupAdminSchema }), AuthController.setupFirstAdmin);

// Standard auth routes
router.post('/register', authLimiter, validateRequest({ body: registerSchema }), AuthController.register);
router.get('/approve-admin', AuthController.handleAdminApprovalByLink);
router.post('/login', loginLimiter, validateRequest({ body: loginSchema }), AuthController.login);
router.post('/logout', AuthController.logout);
router.get('/me', requireAuth, AuthController.me);
router.post('/change-password', requireAuth, validateRequest({ body: changePasswordSchema }), AuthController.changePassword);
router.post('/forgot-password', authLimiter, validateRequest({ body: forgotPasswordSchema }), AuthController.forgotPassword);
router.post('/verify-otp', authLimiter, validateRequest({ body: verifyOtpSchema }), AuthController.verifyOtp);
router.post('/reset-password', authLimiter, validateRequest({ body: resetPasswordSchema }), AuthController.resetPassword);

export default router;
