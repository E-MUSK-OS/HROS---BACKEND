"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const masterAdmin_controller_1 = require("../controllers/masterAdmin.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const router = (0, express_1.Router)();
// ==========================================
// Public Master Admin Portal Auth Routes
// ==========================================
router.post('/auth/login', masterAdmin_controller_1.MasterAdminController.masterLogin);
router.get('/auth/status', masterAdmin_controller_1.MasterAdminController.getMasterAdminStatus);
router.post('/auth/setup', masterAdmin_controller_1.MasterAdminController.setupMasterAdmin);
// ==========================================
// Protected Sovereign Master Admin Routes
// (Guarded by JWT authentication and SuperAdmin role)
// ==========================================
router.use(auth_middleware_1.requireAuth);
router.use(role_middleware_1.requireSuperAdmin);
// Overview statistics
router.get('/overview', masterAdmin_controller_1.MasterAdminController.getOverview);
// Admins directory & user hierarchy
router.get('/admins', masterAdmin_controller_1.MasterAdminController.getAdmins);
router.get('/admins/:id/workspace', masterAdmin_controller_1.MasterAdminController.getAdminWorkspaceDetails);
// Pending admin approval requests
router.get('/requests', masterAdmin_controller_1.MasterAdminController.getPendingRequests);
router.get('/requests/history', masterAdmin_controller_1.MasterAdminController.getRequestHistory);
router.post('/requests/:id/approve', masterAdmin_controller_1.MasterAdminController.approveRequest);
router.post('/requests/:id/reject', masterAdmin_controller_1.MasterAdminController.rejectRequest);
// Manage sub-admin account status (activate/suspend)
router.patch('/admins/:id/status', masterAdmin_controller_1.MasterAdminController.updateAdminStatus);
// Reassign user to work under an admin
router.patch('/users/:userId/assign-admin', masterAdmin_controller_1.MasterAdminController.assignUserToAdmin);
// Master Admin Accounts Management (Create, Elevate & Transfer)
router.get('/master-admins', masterAdmin_controller_1.MasterAdminController.getMasterAdmins);
router.post('/create-master-admin', masterAdmin_controller_1.MasterAdminController.createMasterAdmin);
router.post('/promote-master-admin', masterAdmin_controller_1.MasterAdminController.promoteToMasterAdmin);
router.post('/transfer-ownership', masterAdmin_controller_1.MasterAdminController.transferOwnership);
// Global system activities
router.get('/activities', masterAdmin_controller_1.MasterAdminController.getActivities);
// Live System Watch Deck (Read-only monitoring of all projects & tasks)
router.get('/watch', masterAdmin_controller_1.MasterAdminController.getWatchDeck);
// All Platform Users Directory
router.get('/all-users', masterAdmin_controller_1.MasterAdminController.getAllUsers);
router.patch('/users/:id/status', masterAdmin_controller_1.MasterAdminController.updateUserStatus);
router.delete('/users/:id', masterAdmin_controller_1.MasterAdminController.deleteUser);
// Platform Announcements Broadcast
router.get('/announcements', masterAdmin_controller_1.MasterAdminController.listBroadcastAnnouncements);
router.post('/announcements/broadcast', masterAdmin_controller_1.MasterAdminController.broadcastPlatformAnnouncement);
exports.default = router;
