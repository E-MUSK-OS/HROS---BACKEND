import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import { config, isAllowedOrigin } from './config';
import apiRouter from './routes';
import { errorHandler } from './middlewares/error.middleware';
import { apiLimiter } from './middlewares/rateLimiter.middleware';
import { SocketService } from './services/socket.service';
import { SchedulerService } from './services/scheduler.service';
import { EmailService } from './services/email.service';
import { checkDatabaseConnection, prisma } from './database/prisma';
import { requireAuth } from './middlewares/auth.middleware';
import { NotificationController } from './controllers/notification.controller';

export const app = express();
export const server = http.createServer(app);

// Trust first proxy (Render / Vercel / Nginx) so rate limiters see real client IPs
app.set('trust proxy', 1);

// Security Headers
app.use(
  helmet({
    contentSecurityPolicy: false, // Managed by Next.js frontend or production reverse proxy
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// CORS with automatic Vercel & Render support
app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
    maxAge: 86400, // Cache CORS preflight responses for 24 hours
  })
);

// Response compression for high-throughput fast data loading
app.use(compression());

// Body parsers & cookies
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser(config.cookieSecret));

// Temporary performance timing middleware (Step 1: Measure First)
app.use('/api', (req, res, next) => {
  const startNs = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startNs) / 1e6;
    if (durationMs >= 150 || req.originalUrl.includes('/conversations')) {
      console.log(
        `[PERF][API] ${req.method} ${req.originalUrl} status=${res.statusCode} duration=${durationMs.toFixed(1)}ms`
      );
    }
  });
  next();
});

// Request logging in development
if (config.env === 'development') {
  app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
  });
}

// Root Health & Ping Endpoints for Render / Cloud Probes
app.get('/', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'HROS Backend API', version: '1.0.0' });
});

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'healthy', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() });
});

// Mount REST API with global rate limiter
app.use('/api/v1', apiLimiter, apiRouter);

// Direct Web Push subscribe/unsubscribe/test endpoints (cookie-authenticated)
app.post('/api/push/subscribe', apiLimiter, requireAuth, NotificationController.subscribePush);
app.post('/api/push/unsubscribe', apiLimiter, requireAuth, NotificationController.unsubscribePush);
app.post('/api/push/test', apiLimiter, requireAuth, NotificationController.sendTestPush);

// 404 handler for undefined endpoints
app.use((req, res) => {
  res.status(404).json({
    status: 404,
    error: 'Route not found',
    path: req.originalUrl || req.url,
  });
});

// Centralized error handling
app.use(errorHandler);

// Initialize Real-time WebSockets only in long-running container environments (Render/Local), not on Vercel Serverless
if (!process.env.VERCEL) {
  SocketService.init(server);
}

// Start server if not in test mode and not in Vercel serverless environment
if (process.env.NODE_ENV !== 'test' && !process.env.VERCEL) {
  const PORT = config.port;

  process.on('unhandledRejection', (reason) => {
    console.error('[HROS] Unhandled Promise Rejection (kept server alive):', reason);
  });

  process.on('uncaughtException', (err: any) => {
    console.error('[HROS] Uncaught Exception:', err);
    if (err?.code === 'EADDRINUSE') {
      process.exit(1);
    }
  });

  server.on('error', (err: any) => {
    if (err?.code === 'EADDRINUSE') {
      console.error(`[HROS] Port ${PORT} is already in use. Stop the existing process and retry.`);
      process.exit(1);
    }
    console.error('[HROS] HTTP Server Error:', err);
  });

  server.listen(PORT, async () => {
    console.log(`\n======================================================`);
    console.log(`  🚀 HROS Backend Service Running on Port ${PORT}`);
    console.log(`  Environment: ${config.env}`);
    console.log(`  API Base URL: ${config.backendUrl}/api/v1`);
    console.log(`  Frontend URL: ${config.frontendUrl}`);
    console.log(`======================================================\n`);

    // Check Database Connectivity
    const dbStatus = await checkDatabaseConnection();
    if (dbStatus.ok) {
      console.log('✔ Neon PostgreSQL Database: CONNECTED');
    } else {
      console.warn('⚠ Neon PostgreSQL Database: NOT CONNECTED ->', dbStatus.error);
      console.warn('  Please configure DATABASE_URL in backend/.env to connect to your Neon instance.');
    }

    // Verify Live Email Service Connectivity asynchronously (non-blocking for fast port binding)
    EmailService.verifyConnection().catch((err: any) => {
      console.warn('⚠ Email Service verification error:', err.message);
    });

    // Initialize Scheduler
    SchedulerService.init();
  });

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n[HROS] Received ${signal}. Gracefully shutting down...`);
    server.close(async () => {
      try {
        await prisma.$disconnect();
        console.log('[HROS] Database disconnected. Service exited gracefully.');
        process.exit(0);
      } catch (err) {
        console.error('[HROS] Error during shutdown:', err);
        process.exit(1);
      }
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export default app;
