import { Request, Response, NextFunction } from 'express';
import { v2 as cloudinary } from 'cloudinary';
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
      const ext = path.extname(req.file.originalname || '').toLowerCase();
      const safeMime =
        ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)
          ? 'text/plain'
          : stored.mimeType;

      // Save attachment metadata to database
      const attachment = await prisma.attachment.create({
        data: {
          fileKey: stored.fileKey,
          fileName: stored.fileName,
          fileSize: stored.fileSize,
          mimeType: safeMime,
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

  // Proxy Cloudinary files so PDFs and documents open inline or download with original filename
  static async proxyFile(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rawUrl = String(req.query.url || '').trim();
      const fileName = String(req.query.name || 'document').trim() || 'document';
      const requestedMime = String(req.query.mime || '').trim();
      const disposition = req.query.disposition === 'attachment' ? 'attachment' : 'inline';

      if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
        res.status(400).json({ success: false, error: { message: 'Valid file URL is required' } });
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        res.status(400).json({ success: false, error: { message: 'Invalid URL' } });
        return;
      }

      const allowedHosts = ['res.cloudinary.com'];
      if (!allowedHosts.some((h) => parsedUrl.hostname === h || parsedUrl.hostname.endsWith(`.${h}`))) {
        res.status(403).json({ success: false, error: { message: 'Host not allowed for proxy' } });
        return;
      }

      let upstream = await fetch(rawUrl);

      // If Cloudinary blocks unsigned delivery (401/403 on PDF/ZIP), sign the URL with API secret
      if (!upstream.ok && (upstream.status === 401 || upstream.status === 403)) {
        const match = parsedUrl.pathname.match(/\/(image|raw|video)\/upload\/(?:v\d+\/)?(.+)$/);
        if (match) {
          const resourceType = match[1] as 'image' | 'raw' | 'video';
          const fullPath = decodeURIComponent(match[2]);
          const dotIdx = fullPath.lastIndexOf('.');
          const publicId = dotIdx > 0 && resourceType !== 'raw' ? fullPath.slice(0, dotIdx) : fullPath;
          const format = dotIdx > 0 && resourceType !== 'raw' ? fullPath.slice(dotIdx + 1) : '';
          const signedUrl = cloudinary.utils.private_download_url(publicId, format, {
            resource_type: resourceType,
            type: 'upload',
            expires_at: Math.floor(Date.now() / 1000) + 300,
          });
          upstream = await fetch(signedUrl);
        }
      }

      if (!upstream.ok) {
        res.status(upstream.status).json({
          success: false,
          error: { message: `Unable to retrieve file (${upstream.status})` },
        });
        return;
      }

      const arrayBuffer = await upstream.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      const ext = path.extname(fileName).toLowerCase();
      const contentType =
        requestedMime ||
        (ext === '.pdf' ? 'application/pdf' : upstream.headers.get('content-type') || 'application/octet-stream');

      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        `${disposition}; filename="${encodeURIComponent(fileName)}"`
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  }
}
