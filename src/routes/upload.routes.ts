import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import { UploadController } from '../controllers/upload.controller';
import { requireAuth } from '../middlewares/auth.middleware';

const router = Router();

const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.pif',
  '.vbs',
  '.vbe',
  '.ps1',
  '.dll',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext && BLOCKED_EXTENSIONS.has(ext)) {
      cb(new Error('Executable file type is not allowed for workspace security.'));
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
