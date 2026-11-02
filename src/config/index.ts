import dotenv from 'dotenv';
import path from 'path';

// Load .env from backend folder
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const config = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '5000', 10),
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
  backendUrl: process.env.BACKEND_URL || 'http://localhost:5000',
  
  // Database
  databaseUrl: process.env.DATABASE_URL || '',
  directUrl: process.env.DIRECT_URL || '',

  // Auth & Security
  jwtSecret: process.env.JWT_SECRET || 'hros-super-secure-production-ready-jwt-secret-key-32chars',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  cookieSecret: process.env.COOKIE_SECRET || 'hros-cookie-secret-key-32chars',

  // Email
  emailProvider: process.env.EMAIL_PROVIDER || 'smtp', // 'smtp' | 'resend' | 'log'
  emailFrom: process.env.EMAIL_FROM || 'HROS Workspace <notifications@hros.workspace>',
  resendApiKey: process.env.RESEND_API_KEY || '',
  resendFrom: process.env.RESEND_FROM || 'HROS Workspace <onboarding@resend.dev>',
  smtp: {
    host: process.env.SMTP_HOST || 'localhost',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER || '',
    password: process.env.SMTP_PASSWORD || '',
    secure: process.env.SMTP_SECURE === 'true',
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
  vapidPublicKey:
    process.env.VAPID_PUBLIC_KEY ||
    'BDTEfrzIdjrCoJgZteDhbuIVaqYAk1kfUOeOKoUcGdu1HSXzjr9QEb5g8gqZdRQVeLBtzfkuOg-4xBEhqFBgI8U',
  vapidPrivateKey:
    process.env.VAPID_PRIVATE_KEY || 'NvToEzXlhYcssBDEhPpX7KfVXBHHZB-oHJKMgIP6A7w',
  vapidSubject: process.env.VAPID_SUBJECT || 'mailto:0107hros@gmail.com',
};

/**
 * Validates whether an incoming HTTP or WebSocket origin is permitted.
 * Automatically supports localhost, any *.vercel.app domain, *.onrender.com domain,
 * and explicitly configured FRONTEND_URL or CORS_ORIGINS.
 */
export const isAllowedOrigin = (origin: string | undefined): boolean => {
  if (!origin) return true; // server-to-server, curl, mobile, health checks
  if (config.env === 'development') return true;
  if (origin.includes('localhost') || origin.includes('127.0.0.1')) return true;
  if (config.corsOrigins.includes(origin) || config.corsOrigins.includes('*')) return true;
  if (config.frontendUrl && (origin === config.frontendUrl || origin === config.frontendUrl.replace(/\/$/, ''))) return true;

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
  } catch {
    // ignore parse errors
  }

  return false;
};

