import dotenv from 'dotenv';
import path from 'path';
import crypto from 'crypto';

// Load .env from backend folder or environment
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const env = process.env.NODE_ENV || 'development';
const isProduction = env === 'production';

if (isProduction && !process.env.DATABASE_URL) {
  throw new Error('FATAL: DATABASE_URL environment variable is required in production.');
}
if (isProduction && !process.env.JWT_SECRET) {
  throw new Error('FATAL: JWT_SECRET environment variable is required in production.');
}

// Ephemeral fallback secrets for local dev/test only (never hardcoded)
const devFallbackJwtSecret = crypto.randomBytes(32).toString('hex');
const devFallbackCookieSecret = crypto.randomBytes(32).toString('hex');

export const config = {
  env,
  port: parseInt(process.env.PORT || '5000', 10),
  frontendUrl:
    process.env.FRONTEND_URL ||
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
  emailFrom:
    process.env.EMAIL_FROM ||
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
export const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true; // server-to-server, curl, health checks
  const normalizedOrigin = origin.replace(/\/$/, '');

  if (config.env === 'development' || config.env === 'test') {
    if (normalizedOrigin.includes('localhost') || normalizedOrigin.includes('127.0.0.1')) {
      return true;
    }
  }

  if (config.corsOrigins.includes(normalizedOrigin)) {
    return true;
  }

  if (config.frontendUrl && normalizedOrigin === config.frontendUrl.replace(/\/$/, '')) {
    return true;
  }

  return false;
};

export function getAuthCookieOptions() {
  const isProd = config.env === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: (isProd ? 'none' : 'lax') as 'none' | 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

