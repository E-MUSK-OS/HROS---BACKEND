import { Router } from 'express';
import { AnalyticsController } from '../controllers/analytics.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';

const router = Router();

router.use(requireAuth);

router.get('/admin', requireAdmin, AnalyticsController.getAdminDashboard);
router.get('/user', AnalyticsController.getUserDashboard);

export default router;
