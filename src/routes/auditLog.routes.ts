import { Router } from 'express';
import { AuditLogController } from '../controllers/auditLog.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';

const router = Router();

router.use(requireAuth, requireAdmin);

router.get('/', AuditLogController.listLogs);

export default router;
