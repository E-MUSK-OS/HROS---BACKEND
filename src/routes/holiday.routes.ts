import { Router } from 'express';
import { HolidayController } from '../controllers/holiday.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrPermission } from '../middlewares/role.middleware';

const router = Router();

router.use(requireAuth);

// All authenticated roles (Admin, Supervisor, User) can view holidays
router.get('/', HolidayController.listHolidays);

// Admin only: create, edit, delete holidays
router.post('/', requireAdminOrPermission('manage_holidays'), HolidayController.createHolidays);
router.put('/:id', requireAdminOrPermission('manage_holidays'), HolidayController.updateHoliday);
router.delete('/:id', requireAdminOrPermission('manage_holidays'), HolidayController.deleteHoliday);

export default router;
