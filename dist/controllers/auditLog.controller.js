"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuditLogController = void 0;
const prisma_1 = require("../database/prisma");
class AuditLogController {
    // Admin: List audit logs (Company Admin scoped to their company actions)
    static async listLogs(req, res, next) {
        try {
            const user = req.user;
            const page = parseInt(req.query.page) || 1;
            const limit = parseInt(req.query.limit) || 30;
            const entityType = req.query.entityType;
            const action = req.query.action;
            const andConditions = [];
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
            const where = andConditions.length > 0 ? { AND: andConditions } : {};
            const [total, logs] = await Promise.all([
                prisma_1.prisma.auditLog.count({ where }),
                prisma_1.prisma.auditLog.findMany({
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
        }
        catch (error) {
            next(error);
        }
    }
}
exports.AuditLogController = AuditLogController;
