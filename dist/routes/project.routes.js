"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const project_controller_1 = require("../controllers/project.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const createProjectSchema = zod_1.z.object({
    name: zod_1.z.string().min(2),
    description: zod_1.z.string().optional().nullable(),
    status: zod_1.z.enum(['PLANNING', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED']).optional(),
    startDate: zod_1.z.string().optional().nullable(),
    targetEndDate: zod_1.z.string().optional().nullable(),
    ownerId: zod_1.z.string().optional().nullable(),
    memberIds: zod_1.z.array(zod_1.z.string()).optional(),
});
const updateProjectSchema = zod_1.z.object({
    name: zod_1.z.string().min(2).optional(),
    description: zod_1.z.string().optional().nullable(),
    status: zod_1.z.enum(['PLANNING', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED']).optional(),
    startDate: zod_1.z.string().optional().nullable(),
    targetEndDate: zod_1.z.string().optional().nullable(),
    ownerId: zod_1.z.string().optional().nullable(),
});
const updateMembersSchema = zod_1.z.object({
    userIds: zod_1.z.array(zod_1.z.string()),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', project_controller_1.ProjectController.listProjects);
router.get('/:id', project_controller_1.ProjectController.getProject);
router.post('/', role_middleware_1.requireAdminOrSupervisor, (0, validation_middleware_1.validateRequest)({ body: createProjectSchema }), project_controller_1.ProjectController.createProject);
router.put('/:id', role_middleware_1.requireAdminOrSupervisor, (0, validation_middleware_1.validateRequest)({ body: updateProjectSchema }), project_controller_1.ProjectController.updateProject);
router.put('/:id/members', role_middleware_1.requireAdminOrSupervisor, (0, validation_middleware_1.validateRequest)({ body: updateMembersSchema }), project_controller_1.ProjectController.updateProjectMembers);
router.delete('/:id', role_middleware_1.requireAdminOrSupervisor, project_controller_1.ProjectController.deleteProject);
exports.default = router;
