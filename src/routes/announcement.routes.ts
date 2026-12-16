import { Router } from 'express';
import { AnnouncementController } from '../controllers/announcement.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrPermission } from '../middlewares/role.middleware';
import { validateRequest } from '../middlewares/validation.middleware';
import { z } from 'zod';

const router = Router();

const createAnnouncementSchema = z.object({
  title: z.string().min(2),
  content: z.string().min(5),
  priority: z.enum(['NORMAL', 'URGENT']).optional(),
  scheduledFor: z.string().optional().nullable(),
});

router.use(requireAuth);

router.get('/', AnnouncementController.listAnnouncements);
router.post('/', requireAdminOrPermission('post_announcements'), validateRequest({ body: createAnnouncementSchema }), AnnouncementController.createAnnouncement);
router.post('/:id/read', AnnouncementController.markRead);
router.delete('/:id', requireAdminOrPermission('post_announcements'), AnnouncementController.deleteAnnouncement);

export default router;
