import { Router } from 'express';
import { CalendarController } from '../controllers/calendar.controller';
import { requireAuth } from '../middlewares/auth.middleware';

const router = Router();

router.use(requireAuth);

router.get('/', CalendarController.listEvents);
router.post('/', CalendarController.createEvent);
router.put('/:id', CalendarController.updateEvent);
router.patch('/:id/toggle-complete', CalendarController.toggleComplete);
router.delete('/:id', CalendarController.deleteEvent);

export default router;

