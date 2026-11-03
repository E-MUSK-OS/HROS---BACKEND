"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const upload_controller_1 = require("../controllers/upload.controller");
const auth_middleware_1 = require("../middlewares/auth.middleware");
const router = (0, express_1.Router)();
const upload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: {
        fileSize: 25 * 1024 * 1024, // 25 MB
    },
    fileFilter: (req, file, cb) => {
        // Restrict dangerous executable files
        const dangerousExtensions = ['.exe', '.bat', '.cmd', '.sh', '.vbs', '.msi'];
        const ext = file.originalname.toLowerCase().slice(file.originalname.lastIndexOf('.'));
        if (dangerousExtensions.includes(ext)) {
            cb(new Error('Executable file uploads are prohibited for workspace security.'));
            return;
        }
        cb(null, true);
    },
});
// Upload authenticated
router.post('/', auth_middleware_1.requireAuth, upload.single('file'), upload_controller_1.UploadController.uploadFile);
// Public/safe file streaming
router.get('/:fileKey', upload_controller_1.UploadController.serveFile);
exports.default = router;
