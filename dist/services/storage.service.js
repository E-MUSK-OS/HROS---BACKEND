"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.StorageService = void 0;
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
const stream_1 = require("stream");
const cloudinary_1 = require("cloudinary");
const config_1 = require("../config");
// In serverless environments (Vercel / AWS Lambda), the filesystem is read-only except /tmp
const UPLOAD_DIR = process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? path_1.default.join('/tmp', 'uploads')
    : path_1.default.resolve(__dirname, '../../uploads');
// Ensure local upload directory exists for fallback if needed (wrapped in try-catch for serverless safety)
try {
    if (!fs_1.default.existsSync(UPLOAD_DIR)) {
        fs_1.default.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
}
catch (err) {
    console.warn('[StorageService] Read-only filesystem detected, skipping local upload dir creation:', err.message);
}
// Configure Cloudinary SDK
if (config_1.config.cloudinary.url) {
    cloudinary_1.v2.config({
        cloudinary_url: config_1.config.cloudinary.url,
    });
}
else if (config_1.config.cloudinary.cloudName && config_1.config.cloudinary.apiKey && config_1.config.cloudinary.apiSecret) {
    cloudinary_1.v2.config({
        cloud_name: config_1.config.cloudinary.cloudName,
        api_key: config_1.config.cloudinary.apiKey,
        api_secret: config_1.config.cloudinary.apiSecret,
        secure: true,
    });
}
class StorageService {
    /**
     * Check whether Cloudinary credentials are fully configured
     */
    static isCloudinaryConfigured() {
        return Boolean(config_1.config.cloudinary.url ||
            (config_1.config.cloudinary.cloudName && config_1.config.cloudinary.apiKey && config_1.config.cloudinary.apiSecret));
    }
    /**
     * Save uploaded file: uploads to Cloudinary when configured, with safe local fallback
     */
    static async saveFile(file) {
        if (this.isCloudinaryConfigured()) {
            return this.uploadToCloudinary(file);
        }
        return this.saveFileLocally(file);
    }
    /**
     * Upload file stream to Cloudinary
     */
    static async uploadToCloudinary(file) {
        return new Promise((resolve, reject) => {
            const cleanOriginalName = path_1.default.parse(file.originalname).name.replace(/[^a-zA-Z0-9_-]/g, '_');
            const uniquePublicId = `${cleanOriginalName}-${Date.now()}`;
            const uploadStream = cloudinary_1.v2.uploader.upload_stream({
                folder: 'hros-workspace',
                public_id: uniquePublicId,
                resource_type: 'auto',
            }, (error, result) => {
                if (error || !result) {
                    return reject(error || new Error('Failed to upload file to Cloudinary'));
                }
                resolve({
                    fileKey: result.public_id,
                    fileName: file.originalname,
                    fileSize: result.bytes || file.size,
                    mimeType: file.mimetype,
                    fileUrl: result.secure_url,
                });
            });
            if (file.buffer) {
                stream_1.Readable.from(file.buffer).pipe(uploadStream);
            }
            else if (file.path) {
                fs_1.default.createReadStream(file.path).pipe(uploadStream);
            }
            else {
                reject(new Error('No file buffer or path provided for upload'));
            }
        });
    }
    /**
     * Save file to local directory fallback
     */
    static async saveFileLocally(file) {
        const fileExt = path_1.default.extname(file.originalname).toLowerCase();
        const uniqueKey = `${Date.now()}-${crypto_1.default.randomBytes(16).toString('hex')}${fileExt}`;
        const destinationPath = path_1.default.join(UPLOAD_DIR, uniqueKey);
        if (file.buffer) {
            await fs_1.default.promises.writeFile(destinationPath, file.buffer);
        }
        else if (file.path) {
            await fs_1.default.promises.copyFile(file.path, destinationPath);
            try {
                await fs_1.default.promises.unlink(file.path);
            }
            catch {
                // ignore
            }
        }
        const fileUrl = `${config_1.config.backendUrl}/api/v1/uploads/${uniqueKey}`;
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
    static getFilePath(fileKey) {
        const safeKey = path_1.default.basename(fileKey);
        const fullPath = path_1.default.join(UPLOAD_DIR, safeKey);
        if (fs_1.default.existsSync(fullPath)) {
            return fullPath;
        }
        return null;
    }
    /**
     * Delete file from Cloudinary or local storage
     */
    static async deleteFile(fileKey) {
        if (this.isCloudinaryConfigured()) {
            try {
                const res = await cloudinary_1.v2.uploader.destroy(fileKey, { resource_type: 'auto' });
                return res.result === 'ok';
            }
            catch {
                return false;
            }
        }
        const fullPath = this.getFilePath(fileKey);
        if (fullPath) {
            try {
                await fs_1.default.promises.unlink(fullPath);
                return true;
            }
            catch {
                return false;
            }
        }
        return false;
    }
}
exports.StorageService = StorageService;
