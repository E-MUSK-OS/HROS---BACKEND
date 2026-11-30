"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const attendanceImport_controller_1 = require("../controllers/attendanceImport.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const role_middleware_1 = require("../middlewares/role.middleware");
const router = (0, express_1.Router)();
const uploadExcel = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        const name = file.originalname.toLowerCase();
        if (name.endsWith('.xls') || name.endsWith('.xlsx')) {
            cb(null, true);
        }
        else {
            cb(new Error('Only .xls and .xlsx punching sheet files are supported.'));
        }
    },
});
router.use(auth_middleware_1.requireAuth);
router.post('/preview', role_middleware_1.requireAdmin, uploadExcel.single('file'), attendanceImport_controller_1.AttendanceImportController.previewImport);
router.post('/commit', role_middleware_1.requireAdmin, uploadExcel.single('file'), attendanceImport_controller_1.AttendanceImportController.commitImport);
router.delete('/period', role_middleware_1.requireAdmin, attendanceImport_controller_1.AttendanceImportController.removeImportedPeriod);
router.get('/batches', role_middleware_1.requireAdmin, attendanceImport_controller_1.AttendanceImportController.listBatches);
router.get('/records', attendanceImport_controller_1.AttendanceImportController.listRecords);
exports.default = router;
