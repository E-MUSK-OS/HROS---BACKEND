import { Router } from 'express';
import { DepartmentController } from '../controllers/department.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrPermission } from '../middlewares/role.middleware';

const router = Router();

// All department endpoints require admin authentication
router.use(requireAuth);
router.use(requireAdminOrPermission('manage_departments'));

router.get('/', DepartmentController.listDepartments);
router.post('/', DepartmentController.createDepartment);
router.patch('/:id/status', DepartmentController.updateStatus);
router.delete('/:id', DepartmentController.deleteDepartment);

export default router;

