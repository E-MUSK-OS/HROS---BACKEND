"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AuditService = void 0;
const prisma_1 = require("../database/prisma");
class AuditService {
    static async log({ actorId, action, entityType, entityId, metadata, req, }) {
        try {
            const ipAddress = req
                ? req.headers['x-forwarded-for'] || req.socket.remoteAddress || null
                : null;
            const userAgent = req ? req.headers['user-agent'] || null : null;
            await prisma_1.prisma.auditLog.create({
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
        }
        catch (error) {
            // Don't crash request if audit logging encounters a database hiccup, but log to console
            console.error('[AuditService Error]: Failed to write audit log:', error);
        }
    }
}
exports.AuditService = AuditService;
