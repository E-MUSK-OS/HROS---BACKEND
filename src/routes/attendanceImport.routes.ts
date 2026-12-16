import { Router } from 'express';
import multer from 'multer';
import { AttendanceImportController } from '../controllers/attendanceImport.controller';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireAdminOrPermission } from '../middlewares/role.middleware';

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

router.post('/preview', requireAdminOrPermission('manage_salary'), uploadExcel.single('file'), AttendanceImportController.previewImport);
router.post('/commit', requireAdminOrPermission('manage_salary'), uploadExcel.single('file'), AttendanceImportController.commitImport);
router.delete('/period', requireAdminOrPermission('manage_salary'), AttendanceImportController.removeImportedPeriod);
router.get('/batches', requireAdminOrPermission('manage_salary'), AttendanceImportController.listBatches);
router.get('/records', AttendanceImportController.listRecords);

export default router;

