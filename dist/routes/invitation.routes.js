"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const invitation_controller_1 = require("../controllers/invitation.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const rateLimiter_middleware_1 = require("../middlewares/rateLimiter.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const createInvitationSchema = zod_1.z.object({
    email: zod_1.z.string().email(),
    department: zod_1.z.string().optional(),
    jobTitle: zod_1.z.string().optional(),
    userCode: zod_1.z.string().optional(),
    deviceEmployeeId: zod_1.z.string().max(50).optional().nullable(),
    isSupervisor: zod_1.z.boolean().optional(),
});
const validateTokenSchema = zod_1.z.object({
    token: zod_1.z.string().min(10),
});
const acceptInvitationSchema = zod_1.z.object({
    token: zod_1.z.string().min(10),
    fullName: zod_1.z.string().min(2),
    password: zod_1.z.string().min(8),
    phone: zod_1.z.string().regex(/^\d{10}$/, 'Phone number must be exactly 10 digits'),
    department: zod_1.z.string().optional(),
    jobTitle: zod_1.z.string().optional(),
    timezone: zod_1.z.string().optional(),
    dateOfBirth: zod_1.z.string().optional().refine((val) => {
        if (!val)
            return true;
        const d = new Date(val);
        return !isNaN(d.getTime()) && d <= new Date();
    }, 'Date of Birth must be a valid date and cannot be in the future'),
});
// Admin & Supervisor endpoints
router.post('/', auth_middleware_1.requireAuth, role_middleware_1.requireAdminOrSupervisor, rateLimiter_middleware_1.invitationLimiter, (0, validation_middleware_1.validateRequest)({ body: createInvitationSchema }), invitation_controller_1.InvitationController.createInvitation);
router.get('/next-code', auth_middleware_1.requireAuth, role_middleware_1.requireAdminOrSupervisor, invitation_controller_1.InvitationController.getNextCode);
router.get('/', auth_middleware_1.requireAuth, role_middleware_1.requireAdminOrSupervisor, invitation_controller_1.InvitationController.listInvitations);
router.post('/:id/resend', auth_middleware_1.requireAuth, role_middleware_1.requireAdminOrSupervisor, rateLimiter_middleware_1.invitationLimiter, invitation_controller_1.InvitationController.resendInvitation);
router.post('/:id/cancel', auth_middleware_1.requireAuth, role_middleware_1.requireAdminOrSupervisor, invitation_controller_1.InvitationController.cancelInvitation);
router.delete('/:id', auth_middleware_1.requireAuth, role_middleware_1.requireAdminOrSupervisor, invitation_controller_1.InvitationController.deleteInvitation);
// Public endpoints for recipient onboarding
router.post('/validate', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: validateTokenSchema }), invitation_controller_1.InvitationController.validateInvitationToken);
router.post('/accept', rateLimiter_middleware_1.authLimiter, (0, validation_middleware_1.validateRequest)({ body: acceptInvitationSchema }), invitation_controller_1.InvitationController.acceptInvitation);
exports.default = router;
