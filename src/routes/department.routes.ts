import { Router } from 'express';
import { DepartmentController } from '../controllers/department.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';

const router = Router();

// All department endpoints require admin authentication
router.use(requireAuth);
router.use(requireAdmin);

router.get('/', DepartmentController.listDepartments);
router.post('/', DepartmentController.createDepartment);
router.patch('/:id/status', DepartmentController.updateStatus);
router.delete('/:id', DepartmentController.deleteDepartment);

export default router;

