"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isAllowedOrigin = exports.config = void 0;
const dotenv_1 = __importDefault(require("dotenv"));
const path_1 = __importDefault(require("path"));
// Load .env from backend folder or environment
dotenv_1.default.config();
dotenv_1.default.config({ path: path_1.default.resolve(__dirname, '../../.env') });
// Safe Neon Database URL fallbacks to ensure serverless Vercel functions never crash on cold start
const DEFAULT_DATABASE_URL = 'postgresql://neondb_owner:npg_QVuKqFRmU75l@ep-shy-morning-aoq4511f-pooler.c-2.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
const DEFAULT_DIRECT_URL = 'postgresql://neondb_owner:npg_QVuKqFRmU75l@ep-shy-morning-aoq4511f.c-2.ap-southeast-1.aws.neon.tech/neondb?sslmode=require';
if (!process.env.DATABASE_URL) {
    process.env.DATABASE_URL = DEFAULT_DATABASE_URL;
}
if (!process.env.DIRECT_URL) {
    process.env.DIRECT_URL = DEFAULT_DIRECT_URL;
}
exports.config = {
    env: process.env.NODE_ENV || 'development',
    port: parseInt(process.env.PORT || '5000', 10),
    frontendUrl: process.env.FRONTEND_URL ||
        (process.env.NODE_ENV === 'production' ? 'https://hros-frontend.vercel.app' : 'http://localhost:3000'),
    backendUrl: process.env.BACKEND_URL || 'http://localhost:5000',
    // Database
    databaseUrl: process.env.DATABASE_URL || '',
    directUrl: process.env.DIRECT_URL || '',
    // Auth & Security
    jwtSecret: process.env.JWT_SECRET || 'hros-super-secure-production-ready-jwt-secret-key-32chars',
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
    cookieSecret: process.env.COOKIE_SECRET || 'hros-cookie-secret-key-32chars',
    // Email (Auto-configured for Gmail SMTP when user credentials are provided)
    emailProvider: process.env.EMAIL_PROVIDER || (process.env.SMTP_USER ? 'smtp' : 'log'),
    emailFrom: process.env.EMAIL_FROM ||
        (process.env.SMTP_USER ? `HROS Workspace <${process.env.SMTP_USER}>` : 'HROS Workspace <0107hros@gmail.com>'),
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
    corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:3000').split(',').map((o) => o.trim()),
    // Web Push (VAPID)
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY ||
        'BDTEfrzIdjrCoJgZteDhbuIVaqYAk1kfUOeOKoUcGdu1HSXzjr9QEb5g8gqZdRQVeLBtzfkuOg-4xBEhqFBgI8U',
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || 'NvToEzXlhYcssBDEhPpX7KfVXBHHZB-oHJKMgIP6A7w',
    vapidSubject: process.env.VAPID_SUBJECT || 'mailto:0107hros@gmail.com',
};
/**
 * Validates whether an incoming HTTP or WebSocket origin is permitted.
 * Automatically supports localhost, any *.vercel.app domain, *.onrender.com domain,
 * and explicitly configured FRONTEND_URL or CORS_ORIGINS.
 */
const isAllowedOrigin = (origin) => {
    if (!origin)
        return true; // server-to-server, curl, mobile, health checks
    if (exports.config.env === 'development')
        return true;
    if (origin.includes('localhost') || origin.includes('127.0.0.1'))
        return true;
    if (exports.config.corsOrigins.includes(origin) || exports.config.corsOrigins.includes('*'))
        return true;
    if (exports.config.frontendUrl && (origin === exports.config.frontendUrl || origin === exports.config.frontendUrl.replace(/\/$/, '')))
        return true;
    try {
        const url = new URL(origin);
        // Allow any Vercel production or preview deployment
        if (url.hostname.endsWith('.vercel.app') || url.hostname === 'vercel.app') {
            return true;
        }
        // Allow any Render web service domain
        if (url.hostname.endsWith('.onrender.com')) {
            return true;
        }
    }
    catch {
        // ignore parse errors
    }
    return false;
};
exports.isAllowedOrigin = isAllowedOrigin;
