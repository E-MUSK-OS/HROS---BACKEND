"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.requireAdmin = requireAdmin;
exports.requireAdminOrSupervisor = requireAdminOrSupervisor;
exports.requireRole = requireRole;
exports.requireSuperAdmin = requireSuperAdmin;
const client_1 = require("@prisma/client");
function requireAdmin(req, res, next) {
    if (!req.user) {
        res.status(401).json({
            success: false,
            error: { message: 'Authentication required' },
        });
        return;
    }
    if (req.user.role !== client_1.Role.ADMIN) {
        res.status(403).json({
            success: false,
            error: { message: 'Access denied. Administrator privileges required.' },
        });
        return;
    }
    next();
}
function requireAdminOrSupervisor(req, res, next) {
    if (!req.user) {
        res.status(401).json({
            success: false,
            error: { message: 'Authentication required' },
        });
        return;
    }
    if (req.user.role !== client_1.Role.ADMIN && !req.user.isSupervisor) {
        res.status(403).json({
            success: false,
            error: { message: 'Access denied. Administrator or Department Supervisor privileges required.' },
        });
        return;
    }
    next();
}
function requireRole(allowedRoles) {
    return (req, res, next) => {
        if (!req.user) {
            res.status(401).json({
                success: false,
                error: { message: 'Authentication required' },
            });
            return;
        }
        if (!allowedRoles.includes(req.user.role)) {
            res.status(403).json({
                success: false,
                error: { message: 'Access denied. Insufficient permissions.' },
            });
            return;
        }
        next();
    };
}
function requireSuperAdmin(req, res, next) {
    if (!req.user) {
        res.status(401).json({
            success: false,
            error: { message: 'Authentication required' },
        });
        return;
    }
    const isSuper = !!req.user.isSuperAdmin;
    if (!isSuper) {
        res.status(403).json({
            success: false,
            error: { message: 'Access denied. Master Administrator (Super Admin) privileges required.' },
        });
        return;
    }
    next();
}
