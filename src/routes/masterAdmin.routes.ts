import { Router } from 'express';
import { MasterAdminController } from '../controllers/masterAdmin.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireSuperAdmin } from '../middlewares/role.middleware';

const router = Router();

// ==========================================
// Public Master Admin Portal Auth Routes
// ==========================================
router.post('/auth/login', MasterAdminController.masterLogin);
router.get('/auth/status', MasterAdminController.getMasterAdminStatus);
router.post('/auth/setup', MasterAdminController.setupMasterAdmin);

// ==========================================
// Protected Sovereign Master Admin Routes
// (Guarded by JWT authentication and SuperAdmin role)
// ==========================================
router.use(requireAuth);
router.use(requireSuperAdmin);

// Overview statistics
router.get('/overview', MasterAdminController.getOverview);

// Admins directory & user hierarchy
router.get('/admins', MasterAdminController.getAdmins);
router.get('/admins/:id/workspace', MasterAdminController.getAdminWorkspaceDetails);

// Pending admin approval requests
router.get('/requests', MasterAdminController.getPendingRequests);
router.get('/requests/history', MasterAdminController.getRequestHistory);
router.post('/requests/:id/approve', MasterAdminController.approveRequest);
router.post('/requests/:id/reject', MasterAdminController.rejectRequest);

// Manage sub-admin account status (activate/suspend)
router.patch('/admins/:id/status', MasterAdminController.updateAdminStatus);

// Reassign user to work under an admin
router.patch('/users/:userId/assign-admin', MasterAdminController.assignUserToAdmin);

// Master Admin Accounts Management (Create, Elevate & Transfer)
router.get('/master-admins', MasterAdminController.getMasterAdmins);
router.post('/create-master-admin', MasterAdminController.createMasterAdmin);
router.post('/promote-master-admin', MasterAdminController.promoteToMasterAdmin);
router.post('/transfer-ownership', MasterAdminController.transferOwnership);

// Global system activities
router.get('/activities', MasterAdminController.getActivities);

// Live System Watch Deck (Read-only monitoring of all projects & tasks)
router.get('/watch', MasterAdminController.getWatchDeck);

// All Platform Users Directory
router.get('/all-users', MasterAdminController.getAllUsers);
router.patch('/users/:id/status', MasterAdminController.updateUserStatus);
router.delete('/users/:id', MasterAdminController.deleteUser);

// Platform Announcements Broadcast
router.get('/announcements', MasterAdminController.listBroadcastAnnouncements);
router.post('/announcements/broadcast', MasterAdminController.broadcastPlatformAnnouncement);

export default router;
