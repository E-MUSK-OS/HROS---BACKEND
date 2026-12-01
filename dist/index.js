"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.server = exports.app = void 0;
const express_1 = __importDefault(require("express"));
const http_1 = __importDefault(require("http"));
const cors_1 = __importDefault(require("cors"));
const helmet_1 = __importDefault(require("helmet"));
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const compression_1 = __importDefault(require("compression"));
const config_1 = require("./config");
const routes_1 = __importDefault(require("./routes"));
const error_middleware_1 = require("./middlewares/error.middleware");
const rateLimiter_middleware_1 = require("./middlewares/rateLimiter.middleware");
const socket_service_1 = require("./services/socket.service");
const scheduler_service_1 = require("./services/scheduler.service");
const email_service_1 = require("./services/email.service");
const prisma_1 = require("./database/prisma");
exports.app = (0, express_1.default)();
exports.server = http_1.default.createServer(exports.app);
// Trust first proxy (Render / Vercel / Nginx) so rate limiters see real client IPs
exports.app.set('trust proxy', 1);
// Security Headers
exports.app.use((0, helmet_1.default)({
    contentSecurityPolicy: false, // Managed by Next.js frontend or production reverse proxy
    crossOriginResourcePolicy: { policy: 'cross-origin' },
}));
// CORS with automatic Vercel & Render support
exports.app.use((0, cors_1.default)({
    origin: (origin, callback) => {
        if ((0, config_1.isAllowedOrigin)(origin)) {
            return callback(null, true);
        }
        return callback(new Error(`CORS blocked for origin: ${origin}`));
    },
    credentials: true,
    maxAge: 86400, // Cache CORS preflight responses for 24 hours
}));
// Response compression for high-throughput fast data loading
exports.app.use((0, compression_1.default)());
// Body parsers & cookies
exports.app.use(express_1.default.json({ limit: '10mb' }));
exports.app.use(express_1.default.urlencoded({ extended: true, limit: '10mb' }));
exports.app.use((0, cookie_parser_1.default)(config_1.config.cookieSecret));
// Request logging in development
if (config_1.config.env === 'development') {
    exports.app.use((req, res, next) => {
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
        next();
    });
}
// Root Health & Ping Endpoints for Render / Cloud Probes
exports.app.get('/', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'HROS Backend API', version: '1.0.0' });
});
exports.app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'healthy', uptime: process.uptime(), timestamp: new Date().toISOString() });
});
// Mount REST API with global rate limiter
exports.app.use('/api/v1', rateLimiter_middleware_1.apiLimiter, routes_1.default);
// 404 handler for undefined endpoints
exports.app.use((req, res) => {
    res.status(404).json({
        status: 404,
        error: 'Route not found',
        path: req.originalUrl || req.url,
    });
});
// Centralized error handling
exports.app.use(error_middleware_1.errorHandler);
// Initialize Real-time WebSockets only in long-running container environments (Render/Local), not on Vercel Serverless
if (!process.env.VERCEL) {
    socket_service_1.SocketService.init(exports.server);
}
// Start server if not in test mode and not in Vercel serverless environment
if (process.env.NODE_ENV !== 'test' && !process.env.VERCEL) {
    const PORT = config_1.config.port;
    exports.server.listen(PORT, async () => {
        console.log(`\n======================================================`);
        console.log(`  🚀 HROS Backend Service Running on Port ${PORT}`);
        console.log(`  Environment: ${config_1.config.env}`);
        console.log(`  API Base URL: ${config_1.config.backendUrl}/api/v1`);
        console.log(`  Frontend URL: ${config_1.config.frontendUrl}`);
        console.log(`======================================================\n`);
        // Check Database Connectivity
        const dbStatus = await (0, prisma_1.checkDatabaseConnection)();
        if (dbStatus.ok) {
            console.log('✔ Neon PostgreSQL Database: CONNECTED');
        }
        else {
            console.warn('⚠ Neon PostgreSQL Database: NOT CONNECTED ->', dbStatus.error);
            console.warn('  Please configure DATABASE_URL in backend/.env to connect to your Neon instance.');
        }
        // Verify Live Email Service Connectivity asynchronously (non-blocking for fast port binding)
        email_service_1.EmailService.verifyConnection().catch((err) => {
            console.warn('⚠ Email Service verification error:', err.message);
        });
        // Initialize Scheduler
        scheduler_service_1.SchedulerService.init();
    });
    // Graceful shutdown
    const shutdown = async (signal) => {
        console.log(`\n[HROS] Received ${signal}. Gracefully shutting down...`);
        exports.server.close(async () => {
            try {
                await prisma_1.prisma.$disconnect();
                console.log('[HROS] Database disconnected. Service exited gracefully.');
                process.exit(0);
            }
            catch (err) {
                console.error('[HROS] Error during shutdown:', err);
                process.exit(1);
            }
        });
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}
exports.default = exports.app;
