"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.invalidateUserAuthCache = invalidateUserAuthCache;
exports.requireAuth = requireAuth;
const auth_service_1 = require("../services/auth.service");
const prisma_1 = require("../database/prisma");
const ensureSupervisorSchema_1 = require("../database/ensureSupervisorSchema");
const userSessionCache = new Map();
const CACHE_TTL_MS = 30 * 1000; // 30 seconds
function invalidateUserAuthCache(userId) {
    if (userId) {
        userSessionCache.delete(userId);
    }
    else {
        userSessionCache.clear();
    }
}
async function requireAuth(req, res, next) {
    try {
        let token;
        // Check Authorization header
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            token = authHeader.substring(7);
        }
        else if (req.cookies?.token) {
            token = req.cookies.token;
        }
        if (!token) {
            res.status(401).json({
                success: false,
                error: { message: 'Authentication required. Please log in.' },
            });
            return;
        }
        const payload = auth_service_1.AuthService.verifyToken(token);
        if (!payload) {
            res.status(401).json({
                success: false,
                error: { message: 'Session expired or invalid. Please log in again.' },
            });
            return;
        }
        // Check fast in-memory cache first
        const cached = userSessionCache.get(payload.userId);
        let user = cached && (Date.now() - cached.cachedAt < CACHE_TTL_MS) ? cached.user : null;
        if (!user) {
            // Query active, approved, non-deleted, non-locked user from database
            const dbUser = await prisma_1.prisma.user.findUnique({
                where: { id: payload.userId },
                select: {
                    id: true,
                    email: true,
                    fullName: true,
                    role: true,
                    status: true,
                    isSuperAdmin: true,
                    department: true,
                    isApproved: true,
                    isDeleted: true,
                    lockoutUntil: true,
                    adminId: true,
                },
            });
            if (!dbUser ||
                dbUser.isDeleted ||
                dbUser.status !== 'ACTIVE' ||
                (!dbUser.isApproved && !dbUser.isSuperAdmin) ||
                (dbUser.lockoutUntil && dbUser.lockoutUntil > new Date())) {
                userSessionCache.delete(payload.userId);
                res.status(403).json({
                    success: false,
                    error: { message: 'Account is deactivated, locked, or not authorized.' },
                });
                return;
            }
            const supervisorMap = await (0, ensureSupervisorSchema_1.getUserSupervisorMap)([dbUser.id]);
            user = {
                id: dbUser.id,
                email: dbUser.email,
                fullName: dbUser.fullName,
                role: dbUser.role,
                status: dbUser.status,
                isSuperAdmin: !!dbUser.isSuperAdmin,
                isSupervisor: supervisorMap.get(dbUser.id) ?? false,
                department: dbUser.department,
                adminId: dbUser.adminId,
            };
            userSessionCache.set(payload.userId, {
                user,
                cachedAt: Date.now(),
            });
        }
        req.user = {
            userId: user.id,
            email: user.email,
            fullName: user.fullName,
            role: user.role,
            isSuperAdmin: !!user.isSuperAdmin,
            isSupervisor: !!user.isSupervisor,
            department: user.department,
            adminId: user.adminId,
        };
        next();
    }
    catch (error) {
        next(error);
    }
}
