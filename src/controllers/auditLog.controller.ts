import { Request, Response, NextFunction } from 'express';
import { prisma } from '../database/prisma';

export class AuditLogController {
  // Admin: List audit logs (Company Admin scoped to their company actions)
  static async listLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const user = req.user!;
      const page = parseInt(req.query.page as string) || 1;
      const limit = parseInt(req.query.limit as string) || 30;
      const entityType = req.query.entityType as string | undefined;
      const action = req.query.action as string | undefined;

      const andConditions: any[] = [];

      // Multi-tenant Company Isolation
      if (!user.isSuperAdmin) {
        andConditions.push({
          OR: [
            { actorId: user.userId },
            { actor: { adminId: user.userId } },
          ],
        });
      }

      if (entityType && entityType !== 'undefined' && entityType !== 'ALL' && entityType.trim()) {
        andConditions.push({ entityType: entityType.trim() });
      }
      if (action && action !== 'undefined' && action !== 'ALL' && action.trim()) {
        andConditions.push({ action: { contains: action.trim(), mode: 'insensitive' } });
      }

      const where: any = andConditions.length > 0 ? { AND: andConditions } : {};

      const [total, logs] = await Promise.all([
        prisma.auditLog.count({ where }),
        prisma.auditLog.findMany({
          where,
          include: {
            actor: {
              select: { id: true, fullName: true, email: true, avatarUrl: true },
            },
          },
          orderBy: { createdAt: 'desc' },
          skip: (page - 1) * limit,
          take: limit,
        }),
      ]);

      res.json({
        success: true,
        data: {
          logs,
          pagination: {
            page,
            limit,
            total,
            pages: Math.ceil(total / limit),
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }
}
