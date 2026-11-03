"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const announcement_controller_1 = require("../controllers/announcement.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const createAnnouncementSchema = zod_1.z.object({
    title: zod_1.z.string().min(2),
    content: zod_1.z.string().min(5),
    priority: zod_1.z.enum(['NORMAL', 'URGENT']).optional(),
    scheduledFor: zod_1.z.string().optional().nullable(),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', announcement_controller_1.AnnouncementController.listAnnouncements);
router.post('/', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: createAnnouncementSchema }), announcement_controller_1.AnnouncementController.createAnnouncement);
router.post('/:id/read', announcement_controller_1.AnnouncementController.markRead);
router.delete('/:id', role_middleware_1.requireAdmin, announcement_controller_1.AnnouncementController.deleteAnnouncement);
exports.default = router;
