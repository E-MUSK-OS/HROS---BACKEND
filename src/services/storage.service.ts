import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Readable } from 'stream';
import { v2 as cloudinary, UploadApiResponse } from 'cloudinary';
import { config } from '../config';

// In serverless environments (Vercel / AWS Lambda), the filesystem is read-only except /tmp
const UPLOAD_DIR =
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? path.join('/tmp', 'uploads')
    : path.resolve(__dirname, '../../uploads');

// Ensure local upload directory exists for fallback if needed (wrapped in try-catch for serverless safety)
try {
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
} catch (err: any) {
  console.warn('[StorageService] Read-only filesystem detected, skipping local upload dir creation:', err.message);
}

// Configure Cloudinary SDK
if (config.cloudinary.url) {
  cloudinary.config({
    cloudinary_url: config.cloudinary.url,
  });
} else if (config.cloudinary.cloudName && config.cloudinary.apiKey && config.cloudinary.apiSecret) {
  cloudinary.config({
    cloud_name: config.cloudinary.cloudName,
    api_key: config.cloudinary.apiKey,
    api_secret: config.cloudinary.apiSecret,
    secure: true,
  });
}

export interface StoredFile {
  fileKey: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  fileUrl: string;
}

export class StorageService {
  /**
   * Check whether Cloudinary credentials are fully configured
   */
  static isCloudinaryConfigured(): boolean {
    return Boolean(
      config.cloudinary.url ||
      (config.cloudinary.cloudName && config.cloudinary.apiKey && config.cloudinary.apiSecret)
    );
  }

  /**
   * Save uploaded file: uploads to Cloudinary when configured, with safe local fallback
   */
  static async saveFile(file: Express.Multer.File): Promise<StoredFile> {
    if (this.isCloudinaryConfigured()) {
      return this.uploadToCloudinary(file);
    }

    return this.saveFileLocally(file);
  }

  /**
   * Upload file stream to Cloudinary
   */
  private static async uploadToCloudinary(file: Express.Multer.File): Promise<StoredFile> {
    return new Promise<StoredFile>((resolve, reject) => {
      const cleanOriginalName = path.parse(file.originalname).name.replace(/[^a-zA-Z0-9_-]/g, '_');
      const uniquePublicId = `${cleanOriginalName}-${Date.now()}`;

      const ext = path.extname(file.originalname).toLowerCase();
      const rawCodeExts = new Set([
        '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
        '.json', '.css', '.scss', '.html', '.htm', '.md', '.txt', '.csv',
        '.tsv', '.sql', '.py', '.java', '.go', '.rs', '.yml', '.yaml', '.xml', '.log',
      ]);
      const isCodeOrText = rawCodeExts.has(ext);
      const effectiveMime =
        ext === '.ts' && file.mimetype === 'video/mp2t' ? 'text/typescript' : file.mimetype;

      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: 'hros-workspace',
          public_id: uniquePublicId,
          resource_type: isCodeOrText ? 'raw' : 'auto',
        },
        (error, result?: UploadApiResponse) => {
          if (error || !result) {
            return reject(error || new Error('Failed to upload file to Cloudinary'));
          }

          resolve({
            fileKey: result.public_id,
            fileName: file.originalname,
            fileSize: result.bytes || file.size,
            mimeType: effectiveMime,
            fileUrl: result.secure_url,
          });
        }
      );

      if (file.buffer) {
        Readable.from(file.buffer).pipe(uploadStream);
      } else if (file.path) {
        fs.createReadStream(file.path).pipe(uploadStream);
      } else {
        reject(new Error('No file buffer or path provided for upload'));
      }
    });
  }

  /**
   * Save file to local directory fallback
   */
  private static async saveFileLocally(file: Express.Multer.File): Promise<StoredFile> {
    const fileExt = path.extname(file.originalname).toLowerCase();
    const uniqueKey = `${Date.now()}-${crypto.randomBytes(16).toString('hex')}${fileExt}`;
    const destinationPath = path.join(UPLOAD_DIR, uniqueKey);

    if (file.buffer) {
      await fs.promises.writeFile(destinationPath, file.buffer);
    } else if (file.path) {
      await fs.promises.copyFile(file.path, destinationPath);
      try {
        await fs.promises.unlink(file.path);
      } catch {
        // ignore
      }
    }

    const fileUrl = `${config.backendUrl}/api/v1/uploads/${uniqueKey}`;

    return {
      fileKey: uniqueKey,
      fileName: file.originalname,
      fileSize: file.size,
      mimeType: file.mimetype,
      fileUrl,
    };
  }

  /**
   * Get safe local file path if file exists locally
   */
  static getFilePath(fileKey: string): string | null {
    const safeKey = path.basename(fileKey);
    const fullPath = path.join(UPLOAD_DIR, safeKey);

    if (fs.existsSync(fullPath)) {
      return fullPath;
    }
    return null;
  }

  /**
   * Delete file from Cloudinary or local storage
   */
  static async deleteFile(fileKey: string): Promise<boolean> {
    if (this.isCloudinaryConfigured()) {
      try {
        const res = await cloudinary.uploader.destroy(fileKey, { resource_type: 'auto' });
        return res.result === 'ok';
      } catch {
        return false;
      }
    }

    const fullPath = this.getFilePath(fileKey);
    if (fullPath) {
      try {
        await fs.promises.unlink(fullPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}
