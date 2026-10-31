import { prisma } from '../database/prisma';
import { Request } from 'express';

interface AuditLogParams {
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: any;
  req?: Request;
}

export class AuditService {
  static async log({
    actorId,
    action,
    entityType,
    entityId,
    metadata,
    req,
  }: AuditLogParams): Promise<void> {
    try {
      const ipAddress = req
        ? (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || null
        : null;
      const userAgent = req ? req.headers['user-agent'] || null : null;

      await prisma.auditLog.create({
        data: {
          actorId: actorId || null,
          action,
          entityType,
          entityId: entityId || null,
          metadata: metadata || undefined,
          ipAddress,
          userAgent,
        },
      });
    } catch (error) {
      // Don't crash request if audit logging encounters a database hiccup, but log to console
      console.error('[AuditService Error]: Failed to write audit log:', error);
    }
  }
}
