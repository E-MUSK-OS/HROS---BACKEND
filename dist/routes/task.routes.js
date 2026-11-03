"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const task_controller_1 = require("../controllers/task.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const validation_middleware_1 = require("../middlewares/validation.middleware");
const zod_1 = require("zod");
const router = (0, express_1.Router)();
const createTaskSchema = zod_1.z.object({
    title: zod_1.z.string().min(2),
    description: zod_1.z.string().optional().nullable(),
    projectId: zod_1.z.string().optional().nullable(),
    assigneeId: zod_1.z.string().optional().nullable(),
    priority: zod_1.z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
    dueDate: zod_1.z.string().optional().nullable(),
    startDate: zod_1.z.string().optional().nullable(),
    checklists: zod_1.z.array(zod_1.z.object({ title: zod_1.z.string().min(1) })).optional(),
});
const updateTaskSchema = zod_1.z.object({
    title: zod_1.z.string().min(2).optional(),
    description: zod_1.z.string().optional().nullable(),
    projectId: zod_1.z.string().optional().nullable(),
    assigneeId: zod_1.z.string().optional().nullable(),
    priority: zod_1.z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
    status: zod_1.z.enum(['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW', 'COMPLETED', 'CANCELLED']).optional(),
    dueDate: zod_1.z.string().optional().nullable(),
    startDate: zod_1.z.string().optional().nullable(),
    progress: zod_1.z.number().min(0).max(100).optional(),
});
const forwardTaskSchema = zod_1.z.object({
    toUserId: zod_1.z.string().uuid(),
    reason: zod_1.z.string().optional(),
});
router.use(auth_middleware_1.requireAuth);
router.get('/', task_controller_1.TaskController.listTasks);
router.get('/:id', task_controller_1.TaskController.getTask);
router.post('/', role_middleware_1.requireAdmin, (0, validation_middleware_1.validateRequest)({ body: createTaskSchema }), task_controller_1.TaskController.createTask);
router.put('/:id', (0, validation_middleware_1.validateRequest)({ body: updateTaskSchema }), task_controller_1.TaskController.updateTask);
router.post('/:id/start', task_controller_1.TaskController.startTask);
router.post('/:id/undo-start', task_controller_1.TaskController.undoStartTask);
router.post('/:id/forward', (0, validation_middleware_1.validateRequest)({ body: forwardTaskSchema }), task_controller_1.TaskController.forwardTask);
router.patch('/checklists/:itemId', task_controller_1.TaskController.toggleChecklistItem);
router.patch('/:id/checklists/toggle-all', task_controller_1.TaskController.toggleAllChecklistItems);
router.post('/:id/comments', task_controller_1.TaskController.addComment);
router.delete('/:id', task_controller_1.TaskController.deleteTask);
exports.default = router;
