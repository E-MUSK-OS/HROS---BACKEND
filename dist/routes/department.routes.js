"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const department_controller_1 = require("../controllers/department.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const router = (0, express_1.Router)();
// All department endpoints require admin authentication
router.use(auth_middleware_1.requireAuth);
router.use(role_middleware_1.requireAdmin);
router.get('/', department_controller_1.DepartmentController.listDepartments);
router.post('/', department_controller_1.DepartmentController.createDepartment);
router.patch('/:id/status', department_controller_1.DepartmentController.updateStatus);
router.delete('/:id', department_controller_1.DepartmentController.deleteDepartment);
exports.default = router;
