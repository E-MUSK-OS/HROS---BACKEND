import { Request, Response, NextFunction } from 'express';
import { AuthService, TokenPayload } from '../services/auth.service';
import { prisma } from '../database/prisma';

declare global {
  namespace Express {
    interface Request {
      user?: TokenPayload;
    }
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

    // Verify user is active in database
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { id: true, email: true, fullName: true, role: true, status: true, isSuperAdmin: true, adminId: true },
    });

    if (!user || user.status !== 'ACTIVE') {
      res.status(403).json({
        success: false,
        error: { message: 'Account is deactivated or not found.' },
      });
      return;
    }

    req.user = {
      userId: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      isSuperAdmin: !!user.isSuperAdmin,
      adminId: user.adminId,
    };

    next();
  } catch (error) {
    next(error);
  }
}
