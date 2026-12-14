"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const auth_controller_1 = require("../controllers/auth.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const rateLimiter_middleware_1 = require("../middlewares/rateLimiter.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const strongPasswordSchema = zod_1.z
    .string()
    .min(8, 'Password must be at least 8 characters long')
    .regex(/\d/, 'Password must contain at least one number')
    .regex(/[^A-Za-z0-9]/, 'Password must contain at least one special character');
const loginSchema = zod_1.z.object({
    email: zod_1.z.string().email(),
    password: strongPasswordSchema,
    otp: zod_1.z.string().trim().optional(),
});
const setupAdminSchema = zod_1.z.object({
    fullName: zod_1.z.string().min(2),
    email: zod_1.z.string().email(),
    password: strongPasswordSchema,
});
const changePasswordSchema = zod_1.z.object({
    currentPassword: zod_1.z.string().min(1),
    newPassword: strongPasswordSchema,
});
const forgotPasswordSchema = zod_1.z.object({
    email: zod_1.z.string().email(),
});
const verifyOtpSchema = zod_1.z.object({
    email: zod_1.z.string().email(),
    otp: zod_1.z.string().min(4).max(10),
});
const resetPasswordSchema = zod_1.z
    .object({
    email: zod_1.z.string().email().optional(),
    otp: zod_1.z.string().optional(),
    token: zod_1.z.string().optional(),
    newPassword: strongPasswordSchema,
})
    .refine((data) => (data.email && data.otp) || data.token, {
    message: 'Either (email and otp) or token must be provided',
});
const registerSchema = zod_1.z.object({
    fullName: zod_1.z.string().min(2, 'Full name must be at least 2 characters'),
    email: zod_1.z.string().email('Valid email address is required'),
    password: strongPasswordSchema,
    role: zod_1.z.enum(['ADMIN', 'USER', 'MASTER_ADMIN']).default('USER'),
    phone: zod_1.z.string().regex(/^\d{10}$/, 'Phone number must be exactly 10 digits').optional().nullable().or(zod_1.z.literal('')),
    department: zod_1.z.string().optional(),
    jobTitle: zod_1.z.string().optional(),
});
// Setup status check
router.get('/setup-status', auth_controller_1.AuthController.checkSetupStatus);
// First-time admin initialization
router.post('/setup-admin', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: setupAdminSchema }), auth_controller_1.AuthController.setupFirstAdmin);
// Standard auth routes
router.post('/register', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: registerSchema }), auth_controller_1.AuthController.register);
router.get('/approve-admin', auth_controller_1.AuthController.handleAdminApprovalByLink);
router.post('/login', rateLimiter_middleware_1.loginLimiter, (0, validation_middleware_1.validateRequest)({ body: loginSchema }), auth_controller_1.AuthController.login);
router.post('/logout', auth_controller_1.AuthController.logout);
router.get('/me', auth_middleware_1.requireAuth, auth_controller_1.AuthController.me);
router.post('/change-password', auth_middleware_1.requireAuth, (0, validation_middleware_1.validateRequest)({ body: changePasswordSchema }), auth_controller_1.AuthController.changePassword);
router.post('/forgot-password', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: forgotPasswordSchema }), auth_controller_1.AuthController.forgotPassword);
router.post('/verify-otp', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: verifyOtpSchema }), auth_controller_1.AuthController.verifyOtp);
router.post('/reset-password', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: resetPasswordSchema }), auth_controller_1.AuthController.resetPassword);
exports.default = router;
