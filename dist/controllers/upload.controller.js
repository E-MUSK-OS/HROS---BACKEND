"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.UploadController = void 0;
const storage_service_1 = require("../services/storage.service");
const prisma_1 = require("../database/prisma");
const client_1 = require("@prisma/client");
const path_1 = __importDefault(require("path"));
class UploadController {
    // Upload a single file
    static async uploadFile(req, res, next) {
        try {
            if (!req.file) {
                res.status(400).json({ success: false, error: { message: 'No file uploaded' } });
                return;
            }
            const entityType = req.body.entityType || client_1.AttachmentEntityType.GENERAL;
            const entityId = req.body.entityId || null;
            const stored = await storage_service_1.StorageService.saveFile(req.file);
            // Save attachment metadata to database
            const attachment = await prisma_1.prisma.attachment.create({
                data: {
                    fileKey: stored.fileKey,
                    fileName: stored.fileName,
                    fileSize: stored.fileSize,
                    mimeType: stored.mimeType,
                    fileUrl: stored.fileUrl,
                    uploaderId: req.user.userId,
                    entityType,
                    entityId,
                },
            });
            res.status(201).json({
                success: true,
                data: {
                    attachment,
                },
            });
        }
        catch (error) {
            next(error);
        }
    }
    // Serve stored file
    static async serveFile(req, res, next) {
        try {
            const fileKey = req.params.fileKey;
            const attachment = await prisma_1.prisma.attachment.findFirst({
                where: { fileKey },
            });
            const filePath = storage_service_1.StorageService.getFilePath(fileKey);
            if (filePath) {
                res.setHeader('X-Content-Type-Options', 'nosniff');
                const safeInlineImages = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
                const ext = path_1.default.extname(filePath).toLowerCase();
                if (!safeInlineImages.has(ext)) {
                    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(attachment?.fileName || path_1.default.basename(filePath))}"`);
                }
                res.sendFile(filePath);
                return;
            }
            // If uploaded to Cloudinary, redirect to Cloudinary CDN URL
            if (attachment?.fileUrl) {
                res.redirect(attachment.fileUrl);
                return;
            }
            res.status(404).json({ success: false, error: { message: 'File not found' } });
        }
        catch (error) {
            next(error);
        }
    }
}
exports.UploadController = UploadController;
