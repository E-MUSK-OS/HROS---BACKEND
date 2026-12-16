import { Request, Response, NextFunction } from 'express';
import { AuthService, TokenPayload } from '../services/auth.service';
import { prisma } from '../database/prisma';
import { getUserSupervisorMap } from '../database/ensureSupervisorSchema';
import { getUserPermissionsMap } from '../database/ensurePermissionsSchema';

declare global {
  namespace Express {
    interface Request {
      user?: TokenPayload;
    }
  }
}

// In-memory cache for user authentication to prevent redundant DB roundtrips on rapid API calls
interface CachedUserSession {
  user: {
    id: string;
    email: string;
    fullName: string;
    role: any;
    status: string;
    isSuperAdmin: boolean;
    isSupervisor: boolean;
    permissions: string[];
    department?: string | null;
    adminId?: string | null;
  };
  cachedAt: number;
}

const userSessionCache = new Map<string, CachedUserSession>();
const CACHE_TTL_MS = 30 * 1000; // 30 seconds

export function invalidateUserAuthCache(userId?: string): void {
  if (userId) {
    userSessionCache.delete(userId);
  } else {
    userSessionCache.clear();
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    let token: string | undefined;

    // Check Authorization header
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7);
    } else if (req.cookies?.token) {
      token = req.cookies.token;
    }

    if (!token) {
      res.status(401).json({
        success: false,
        error: { message: 'Authentication required. Please log in.' },
      });
      return;
    }

    const payload = AuthService.verifyToken(token);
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
      const dbUser = await prisma.user.findUnique({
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

      if (
        !dbUser ||
        dbUser.isDeleted ||
        dbUser.status !== 'ACTIVE' ||
        (!dbUser.isApproved && !dbUser.isSuperAdmin) ||
        (dbUser.lockoutUntil && dbUser.lockoutUntil > new Date())
      ) {
        userSessionCache.delete(payload.userId);
        res.status(403).json({
          success: false,
          error: { message: 'Account is deactivated, locked, or not authorized.' },
        });
        return;
      }

      const [supervisorMap, permissionsMap] = await Promise.all([
        getUserSupervisorMap([dbUser.id]),
        getUserPermissionsMap([dbUser.id]),
      ]);
      user = {
        id: dbUser.id,
        email: dbUser.email,
        fullName: dbUser.fullName,
        role: dbUser.role,
        status: dbUser.status,
        isSuperAdmin: !!dbUser.isSuperAdmin,
        isSupervisor: supervisorMap.get(dbUser.id) ?? false,
        permissions: permissionsMap.get(dbUser.id) ?? [],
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
      permissions: user.permissions ?? [],
      department: user.department,
      adminId: user.adminId,
    };

    next();
  } catch (error) {
    next(error);
  }
}
