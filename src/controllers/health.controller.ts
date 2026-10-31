import { Request, Response } from 'express';
import { checkDatabaseConnection } from '../database/prisma';
import { config } from '../config';

export class HealthController {
  static async check(req: Request, res: Response): Promise<void> {
    const dbCheck = await checkDatabaseConnection();
    const isHealthy = dbCheck.ok;

    const statusCode = isHealthy ? 200 : 503;

    res.status(statusCode).json({
      status: isHealthy ? 'healthy' : 'unhealthy',
      app: 'HROS API Service',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: config.env,
      database: {
        connected: dbCheck.ok,
        error: isHealthy ? undefined : dbCheck.error,
      },
    });
  }
}
