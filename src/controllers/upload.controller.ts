import { Request, Response, NextFunction } from 'express';
import { StorageService } from '../services/storage.service';
import { prisma } from '../database/prisma';
import { AttachmentEntityType } from '@prisma/client';
import path from 'path';

export class UploadController {
  // Upload a single file
  static async uploadFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({ success: false, error: { message: 'No file uploaded' } });
        return;
      }

      const entityType = (req.body.entityType as AttachmentEntityType) || AttachmentEntityType.GENERAL;
      const entityId = req.body.entityId || null;

      const stored = await StorageService.saveFile(req.file);

      // Save attachment metadata to database
      const attachment = await prisma.attachment.create({
        data: {
          fileKey: stored.fileKey,
          fileName: stored.fileName,
          fileSize: stored.fileSize,
          mimeType: stored.mimeType,
          fileUrl: stored.fileUrl,
          uploaderId: req.user!.userId,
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
    } catch (error) {
      next(error);
    }
  }

  // Serve stored file
  static async serveFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const fileKey = req.params.fileKey as string;
      const attachment = await prisma.attachment.findFirst({
        where: { fileKey },
      });

      const filePath = StorageService.getFilePath(fileKey);

      if (filePath) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const safeInlineImages = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
        const ext = path.extname(filePath).toLowerCase();
        if (!safeInlineImages.has(ext)) {
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="${encodeURIComponent(attachment?.fileName || path.basename(filePath))}"`
          );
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
    } catch (error) {
      next(error);
    }
  }
}
