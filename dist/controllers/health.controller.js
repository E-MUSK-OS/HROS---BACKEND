"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.HealthController = void 0;
const prisma_1 = require("../database/prisma");
const config_1 = require("../config");
class HealthController {
    static async check(req, res) {
        const dbCheck = await (0, prisma_1.checkDatabaseConnection)();
        const isHealthy = dbCheck.ok;
        const statusCode = isHealthy ? 200 : 503;
        res.status(statusCode).json({
            status: isHealthy ? 'healthy' : 'unhealthy',
            app: 'HROS API Service',
            version: '1.0.0',
            timestamp: new Date().toISOString(),
            uptime: process.uptime(),
            environment: config_1.config.env,
            database: {
                connected: dbCheck.ok,
                error: isHealthy ? undefined : dbCheck.error,
            },
        });
    }
}
exports.HealthController = HealthController;
