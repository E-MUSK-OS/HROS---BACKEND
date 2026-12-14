"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const user_controller_1 = require("../controllers/user.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const updateProfileSchema = zod_1.z.object({
    fullName: zod_1.z.string().min(2).optional(),
    phone: zod_1.z.string().regex(/^\d{10}$/, 'Phone number must be exactly 10 digits').optional().nullable().or(zod_1.z.literal('')),
    department: zod_1.z.string().optional().nullable(),
    jobTitle: zod_1.z.string().optional().nullable(),
    timezone: zod_1.z.string().optional(),
    avatarUrl: zod_1.z.string().optional().nullable(),
    notificationPreferences: zod_1.z.any().optional(),
    userCodePrefix: zod_1.z.string().optional().nullable(),
    dateOfBirth: zod_1.z.string().optional().nullable().refine((val) => {
        if (!val)
            return true;
        const d = new Date(val);
        return !isNaN(d.getTime()) && d <= new Date();
    }, 'Date of Birth must be a valid date and cannot be in the future'),
    showBirthdayToTeam: zod_1.z.boolean().optional(),
});
const updateStatusSchema = zod_1.z.object({
    status: zod_1.z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']),
});
const updateMemberSchema = zod_1.z.object({
    role: zod_1.z.enum(['ADMIN', 'USER']).optional(),
    isSupervisor: zod_1.z.boolean().optional(),
    department: zod_1.z.string().optional().nullable(),
    jobTitle: zod_1.z.string().optional().nullable(),
    basicSalary: zod_1.z.number().min(0).optional(),
    dailyHours: zod_1.z.number().min(0.5).max(24).optional(),
    deviceEmployeeId: zod_1.z.string().max(50).optional().nullable(),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', role_middleware_1.requireAdmin, user_controller_1.UserController.listMembers);
router.get('/select', user_controller_1.UserController.listActiveMembersForSelect);
router.put('/profile', (0, validation_middleware_1.validateRequest)({ body: updateProfileSchema }), user_controller_1.UserController.updateOwnProfile);
router.get('/:id', user_controller_1.UserController.getMember);
router.patch('/:id', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: updateMemberSchema }), user_controller_1.UserController.updateMember);
router.patch('/:id/status', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: updateStatusSchema }), user_controller_1.UserController.updateMemberStatus);
router.delete('/:id', role_middleware_1.requireAdmin, user_controller_1.UserController.deleteMember);
exports.default = router;
