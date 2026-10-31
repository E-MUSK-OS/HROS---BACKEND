import { Router } from 'express';
import { TaskController } from '../controllers/task.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const createTaskSchema = z.object({
  title: z.string().min(2),
  description: z.string().optional().nullable(),
  projectId: z.string().optional().nullable(),
  assigneeId: z.string().optional().nullable(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  dueDate: z.string().optional().nullable(),
  startDate: z.string().optional().nullable(),
  checklists: z.array(z.object({ title: z.string().min(1) })).optional(),
});

const updateTaskSchema = z.object({
  title: z.string().min(2).optional(),
  description: z.string().optional().nullable(),
  projectId: z.string().optional().nullable(),
  assigneeId: z.string().optional().nullable(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  status: z.enum(['TODO', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW', 'COMPLETED', 'CANCELLED']).optional(),
  dueDate: z.string().optional().nullable(),
  startDate: z.string().optional().nullable(),
  progress: z.number().min(0).max(100).optional(),
});

const forwardTaskSchema = z.object({
  toUserId: z.string().uuid(),
  reason: z.string().optional(),
});

router.use(requireAuth);

router.get('/', TaskController.listTasks);
router.get('/:id', TaskController.getTask);
router.post('/', requireAdmin, validateRequest({ body: createTaskSchema }), TaskController.createTask);
router.put('/:id', validateRequest({ body: updateTaskSchema }), TaskController.updateTask);
router.post('/:id/start', TaskController.startTask);
router.post('/:id/undo-start', TaskController.undoStartTask);
router.post('/:id/forward', validateRequest({ body: forwardTaskSchema }), TaskController.forwardTask);
router.patch('/checklists/:itemId', TaskController.toggleChecklistItem);
router.patch('/:id/checklists/toggle-all', TaskController.toggleAllChecklistItems);
router.post('/:id/comments', TaskController.addComment);
router.delete('/:id', TaskController.deleteTask);

export default router;
