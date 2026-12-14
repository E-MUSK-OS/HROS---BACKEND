"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isAllowedOrigin = exports.config = void 0;
const dotenv_1 = __importDefault(require("dotenv"));
const path_1 = __importDefault(require("path"));
const crypto_1 = __importDefault(require("crypto"));
// Load .env from backend folder or environment
dotenv_1.default.config();
dotenv_1.default.config({ path: path_1.default.resolve(__dirname, '../../.env') });
const env = process.env.NODE_ENV || 'development';
const isProduction = env === 'production';
if (isProduction && !process.env.DATABASE_URL) {
    throw new Error('FATAL: DATABASE_URL environment variable is required in production.');
}
if (isProduction && !process.env.JWT_SECRET) {
    throw new Error('FATAL: JWT_SECRET environment variable is required in production.');
}
// Ephemeral fallback secrets for local dev/test only (never hardcoded)
const devFallbackJwtSecret = crypto_1.default.randomBytes(32).toString('hex');
const devFallbackCookieSecret = crypto_1.default.randomBytes(32).toString('hex');
exports.config = {
    env,
    port: parseInt(process.env.PORT || '5000', 10),
    frontendUrl: process.env.FRONTEND_URL ||
        (isProduction ? '' : 'http://localhost:3000'),
    backendUrl: process.env.BACKEND_URL || 'http://localhost:5000',
    // Database
    databaseUrl: process.env.DATABASE_URL || '',
    directUrl: process.env.DIRECT_URL || '',
    // Auth & Security
    jwtSecret: process.env.JWT_SECRET || devFallbackJwtSecret,
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
    cookieSecret: process.env.COOKIE_SECRET || devFallbackCookieSecret,
    // Email
    emailProvider: process.env.EMAIL_PROVIDER || (process.env.SMTP_USER ? 'smtp' : 'log'),
    emailFrom: process.env.EMAIL_FROM ||
        (process.env.SMTP_USER ? `HROS Workspace <${process.env.SMTP_USER}>` : ''),
    smtp: {
        host: process.env.SMTP_HOST || 'smtp.gmail.com',
        port: parseInt(process.env.SMTP_PORT || '465', 10),
        user: process.env.SMTP_USER || '',
        password: process.env.SMTP_PASSWORD || '',
        secure: process.env.SMTP_SECURE !== 'false',
    },
    // Cloudinary Storage
    cloudinary: {
        cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
        apiKey: process.env.CLOUDINARY_API_KEY || '',
        apiSecret: process.env.CLOUDINARY_API_SECRET || '',
        url: process.env.CLOUDINARY_URL || '',
    },
    // CORS
    corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:3000')
        .split(',')
        .map((o) => o.trim().replace(/\/$/, ''))
        .filter((o) => o && o !== '*'),
    // Web Push (VAPID)
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
    vapidSubject: process.env.VAPID_SUBJECT || '',
};
/**
 * Validates whether an incoming HTTP or WebSocket origin is permitted.
 * In production, only explicitly configured FRONTEND_URL or CORS_ORIGINS are allowed.
 */
const isAllowedOrigin = (origin) => {
    if (!origin)
        return true; // server-to-server, curl, health checks
    const normalizedOrigin = origin.replace(/\/$/, '');
    if (exports.config.env === 'development' || exports.config.env === 'test') {
        if (normalizedOrigin.includes('localhost') || normalizedOrigin.includes('127.0.0.1')) {
            return true;
        }
    }
    if (exports.config.corsOrigins.includes(normalizedOrigin)) {
        return true;
    }
    if (exports.config.frontendUrl && normalizedOrigin === exports.config.frontendUrl.replace(/\/$/, '')) {
        return true;
    }
    // Allow Vercel preview & production deployments for this project
    if (/^https:\/\/hros-frontend(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(normalizedOrigin)) {
        return true;
    }
    return false;
};
exports.isAllowedOrigin = isAllowedOrigin;
