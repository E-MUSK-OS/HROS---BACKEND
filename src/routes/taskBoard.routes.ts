import { Router } from 'express';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrSupervisor } from '../middlewares/role.middleware';
import { TaskBoardController } from '../controllers/taskBoard.controller';

const router = Router();

router.use(requireAuth);

router.get('/titles', TaskBoardController.listTitles);
router.get('/assignees', TaskBoardController.listAssignees);
router.get('/settings', requireAdminOrSupervisor, TaskBoardController.getSettings);
router.put('/settings', requireAdminOrSupervisor, TaskBoardController.updateSettings);
router.get('/tasks', TaskBoardController.listTasks);
router.get('/tasks/:id', TaskBoardController.getTask);
router.post('/tasks', TaskBoardController.createTask);
router.post('/tasks/:id/reports', TaskBoardController.submitReport);
router.patch('/tasks/:id/reports/:reportId', TaskBoardController.updateReport);
router.delete('/tasks/:id/reports/:reportId', TaskBoardController.deleteReport);
router.patch('/tasks/:id', TaskBoardController.updateTask);
router.delete('/tasks/:id', TaskBoardController.deleteTask);

export default router;
