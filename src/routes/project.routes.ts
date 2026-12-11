import { Router } from 'express';
import { ProjectController } from '../controllers/project.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin, requireAdminOrSupervisor } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const createProjectSchema = z.object({
  name: z.string().min(2),
  description: z.string().optional().nullable(),
  status: z.enum(['PLANNING', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED']).optional(),
  startDate: z.string().optional().nullable(),
  targetEndDate: z.string().optional().nullable(),
  ownerId: z.string().optional().nullable(),
  memberIds: z.array(z.string()).optional(),
});

const updateProjectSchema = z.object({
  name: z.string().min(2).optional(),
  description: z.string().optional().nullable(),
  status: z.enum(['PLANNING', 'ACTIVE', 'ON_HOLD', 'COMPLETED', 'ARCHIVED']).optional(),
  startDate: z.string().optional().nullable(),
  targetEndDate: z.string().optional().nullable(),
  ownerId: z.string().optional().nullable(),
});

const updateMembersSchema = z.object({
  userIds: z.array(z.string()),
});

router.use(requireAuth);

router.get('/', ProjectController.listProjects);
router.get('/:id', ProjectController.getProject);
router.post('/', requireAdminOrSupervisor, validateRequest({ body: createProjectSchema }), ProjectController.createProject);
router.put('/:id', requireAdminOrSupervisor, validateRequest({ body: updateProjectSchema }), ProjectController.updateProject);
router.put('/:id/members', requireAdminOrSupervisor, validateRequest({ body: updateMembersSchema }), ProjectController.updateProjectMembers);
router.delete('/:id', requireAdminOrSupervisor, ProjectController.deleteProject);

export default router;
