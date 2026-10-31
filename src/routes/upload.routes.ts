import { Router } from 'express';
import multer from 'multer';
import { UploadController } from '../controllers/upload.controller';
import { requireAuth } from '../middlewares/auth.middleware';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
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
router.post('/', requireAuth, upload.single('file'), UploadController.uploadFile);

// Public/safe file streaming
router.get('/:fileKey', UploadController.serveFile);

export default router;
