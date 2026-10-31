import express from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from './config';
import apiRouter from './routes';
import { errorHandler } from './middlewares/error.middleware';
import { SocketService } from './services/socket.service';
import { SchedulerService } from './services/scheduler.service';
import { EmailService } from './services/email.service';
import { checkDatabaseConnection, prisma } from './database/prisma';

export const app = express();
export const server = http.createServer(app);

// Security Headers
app.use(
  helmet({
    contentSecurityPolicy: false, // Managed by Next.js frontend or production reverse proxy
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// CORS
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);
      if (
        config.corsOrigins.includes(origin) ||
        config.env === 'development' ||
        origin.includes('localhost')
      ) {
        return callback(null, true);
      }
      return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
  })
);

// Body parsers & cookies
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser(config.cookieSecret));

// Request logging in development
if (config.env === 'development') {
  app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
  });
}

// Mount REST API
app.use('/api/v1', apiRouter);

// Centralized error handling
app.use(errorHandler);

// Initialize Real-time WebSockets
SocketService.init(server);

// Start server if not in test mode
if (process.env.NODE_ENV !== 'test') {
  const PORT = config.port;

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

    // Verify Live Email Service Connectivity
    await EmailService.verifyConnection();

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
