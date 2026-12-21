import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { UploadController } from '../controllers/upload.controller';
import { requireAuth } from '../middlewares/auth.middleware';

const router = Router();

const ALLOWED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.csv',
  '.tsv',
  '.txt',
  '.mp3',
  '.wav',
  '.ogg',
  '.webm',
  '.m4a',
  '.mp4',
]);

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'text/tab-separated-values',
  'text/plain',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/webm',
  'audio/mp4',
  'video/webm',
  'video/mp4',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();

    if (!ALLOWED_EXTENSIONS.has(ext) || !ALLOWED_MIME_TYPES.has(mime)) {
      cb(new Error('File type is not allowed for workspace security.'));
      return;
    }
    cb(null, true);
  },
});

// Upload authenticated
router.post('/', requireAuth, upload.single('file'), UploadController.uploadFile);

// Proxy Cloudinary / workspace files with proper Content-Type & inline/attachment disposition
router.get('/proxy', requireAuth, UploadController.proxyFile);

// Authenticated file streaming
router.get('/:fileKey', requireAuth, UploadController.serveFile);

export default router;
