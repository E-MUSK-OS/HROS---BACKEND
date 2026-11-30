import { Router } from 'express';
import multer from 'multer';
import { AttendanceImportController } from '../controllers/attendanceImport.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdmin } from '../middlewares/role.middleware';

const router = Router();

const uploadExcel = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const name = file.originalname.toLowerCase();
    if (name.endsWith('.xls') || name.endsWith('.xlsx')) {
      cb(null, true);
    } else {
      cb(new Error('Only .xls and .xlsx punching sheet files are supported.'));
    }
  },
});

router.use(requireAuth);

router.post('/preview', requireAdmin, uploadExcel.single('file'), AttendanceImportController.previewImport);
router.post('/commit', requireAdmin, uploadExcel.single('file'), AttendanceImportController.commitImport);
router.delete('/period', requireAdmin, AttendanceImportController.removeImportedPeriod);
router.get('/batches', requireAdmin, AttendanceImportController.listBatches);
router.get('/records', AttendanceImportController.listRecords);

export default router;

