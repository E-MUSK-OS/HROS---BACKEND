import { Router } from 'express';
import healthRoutes from './health.routes';
import authRoutes from './auth.routes';
import invitationRoutes from './invitation.routes';
import userRoutes from './user.routes';
import projectRoutes from './project.routes';
import taskRoutes from './task.routes';
import reportRoutes from './report.routes';
import conversationRoutes from './conversation.routes';
import notificationRoutes from './notification.routes';
import announcementRoutes from './announcement.routes';
import analyticsRoutes from './analytics.routes';
import auditLogRoutes from './auditLog.routes';
import uploadRoutes from './upload.routes';
import masterAdminRoutes from './masterAdmin.routes';
import calendarRoutes from './calendar.routes';
import leaveRoutes from './leave.routes';

const router = Router();

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/invitations', invitationRoutes);
router.use('/users', userRoutes);
router.use('/projects', projectRoutes);
router.use('/tasks', taskRoutes);
router.use('/reports', reportRoutes);
router.use('/conversations', conversationRoutes);
router.use('/notifications', notificationRoutes);
router.use('/announcements', announcementRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/audit-logs', auditLogRoutes);
router.use('/uploads', uploadRoutes);
router.use('/master-admin', masterAdminRoutes);
router.use('/calendar', calendarRoutes);
router.use('/leaves', leaveRoutes);

export default router;
