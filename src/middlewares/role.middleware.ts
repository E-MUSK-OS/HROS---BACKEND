import { Request, Response, NextFunction } from 'express';
import { Role } from '@prisma/client';

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: { message: 'Authentication required' },
    });
    return;
  }

  if (req.user.role !== Role.ADMIN) {
    res.status(403).json({
      success: false,
      error: { message: 'Access denied. Administrator privileges required.' },
    });
    return;
  }

  next();
}

export function requireAdminOrSupervisor(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: { message: 'Authentication required' },
    });
    return;
  }

  if (req.user.role !== Role.ADMIN && !req.user.isSupervisor) {
    res.status(403).json({
      success: false,
      error: { message: 'Access denied. Administrator or Department Supervisor privileges required.' },
    });
    return;
  }

  next();
}

export function requireRole(allowedRoles: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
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

export function requireSuperAdmin(req: Request, res: Response, next: NextFunction): void {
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

export function hasUserPermission(user: Express.Request['user'], permission: string): boolean {
  if (!user) return false;
  if (user.role === Role.ADMIN || user.isSuperAdmin) return true;
  return Array.isArray(user.permissions) && user.permissions.includes(permission);
}

export function requireAdminOrPermission(permission: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: { message: 'Authentication required' },
      });
      return;
    }

    if (hasUserPermission(req.user, permission)) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      error: { message: 'Access denied. Administrator privileges or specific feature access required.' },
    });
  };
}

export function requireAdminOrSupervisorOrPermission(permission: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        error: { message: 'Authentication required' },
      });
      return;
    }

    if (req.user.role === Role.ADMIN || req.user.isSupervisor || hasUserPermission(req.user, permission)) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      error: { message: 'Access denied. Insufficient privileges.' },
    });
  };
}
