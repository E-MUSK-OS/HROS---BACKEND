"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const holiday_controller_1 = require("../controllers/holiday.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const router = (0, express_1.Router)();
router.use(auth_middleware_1.requireAuth);
// All authenticated roles (Admin, Supervisor, User) can view holidays
router.get('/', holiday_controller_1.HolidayController.listHolidays);
// Admin only: create, edit, delete holidays
router.post('/', role_middleware_1.requireAdmin, holiday_controller_1.HolidayController.createHolidays);
router.put('/:id', role_middleware_1.requireAdmin, holiday_controller_1.HolidayController.updateHoliday);
router.delete('/:id', role_middleware_1.requireAdmin, holiday_controller_1.HolidayController.deleteHoliday);
exports.default = router;
