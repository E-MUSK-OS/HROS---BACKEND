import { requireAdmin, requireRole, requireSuperAdmin } from '../middlewares/role.middleware';
import { Role } from '@prisma/client';
import { Request, Response } from 'express';

describe('RBAC & Security Permission Guards', () => {
  let mockRequest: Partial<Request>;
  let mockResponse: Partial<Response>;
  let nextFunction: jest.Mock;

  beforeEach(() => {
    mockResponse = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    nextFunction = jest.fn();
  });

  it('should grant access to Admin users for requireAdmin', () => {
    mockRequest = {
      user: {
        userId: 'admin-1',
        email: 'admin@hros.workspace',
        role: Role.ADMIN,
        fullName: 'Admin User',
      },
    };

    requireAdmin(mockRequest as Request, mockResponse as Response, nextFunction);
    expect(nextFunction).toHaveBeenCalled();
    expect(mockResponse.status).not.toHaveBeenCalled();
  });

  it('should block regular USER from accessing requireAdmin endpoint with 403 Forbidden', () => {
    mockRequest = {
      user: {
        userId: 'user-1',
        email: 'employee@hros.workspace',
        role: Role.USER,
        fullName: 'Standard Employee',
      },
    };

    requireAdmin(mockRequest as Request, mockResponse as Response, nextFunction);
    expect(nextFunction).not.toHaveBeenCalled();
    expect(mockResponse.status).toHaveBeenCalledWith(403);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({
          message: expect.stringContaining('Administrator privileges required'),
        }),
      })
    );
  });

  it('should reject unauthenticated requests in requireRole with 401 Unauthorized', () => {
    mockRequest = {};

    const middleware = requireRole([Role.ADMIN, Role.USER]);
    middleware(mockRequest as Request, mockResponse as Response, nextFunction);

    expect(nextFunction).not.toHaveBeenCalled();
    expect(mockResponse.status).toHaveBeenCalledWith(401);
  });

  it('should grant access to Master Admin for requireSuperAdmin', () => {
    mockRequest = {
      user: {
        userId: 'super-admin-1',
        email: 'master@hros.workspace',
        role: Role.ADMIN,
        fullName: 'Master Administrator',
        isSuperAdmin: true,
      },
    };

    requireSuperAdmin(mockRequest as Request, mockResponse as Response, nextFunction);
    expect(nextFunction).toHaveBeenCalled();
    expect(mockResponse.status).not.toHaveBeenCalled();
  });

  it('should strictly block Company Admin from accessing Master Admin endpoints with 403 Forbidden', () => {
    mockRequest = {
      user: {
        userId: 'company-admin-1',
        email: 'companyadmin@hros.workspace',
        role: Role.ADMIN,
        fullName: 'Company Administrator',
        isSuperAdmin: false,
      },
    };

    requireSuperAdmin(mockRequest as Request, mockResponse as Response, nextFunction);
    expect(nextFunction).not.toHaveBeenCalled();
    expect(mockResponse.status).toHaveBeenCalledWith(403);
    expect(mockResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({
          message: expect.stringContaining('Master Administrator (Super Admin) privileges required'),
        }),
      })
    );
  });

  it('should block regular Employee from accessing Master Admin endpoints with 403 Forbidden', () => {
    mockRequest = {
      user: {
        userId: 'employee-1',
        email: 'employee@hros.workspace',
        role: Role.USER,
        fullName: 'Employee User',
        isSuperAdmin: false,
      },
    };

    requireSuperAdmin(mockRequest as Request, mockResponse as Response, nextFunction);
    expect(nextFunction).not.toHaveBeenCalled();
    expect(mockResponse.status).toHaveBeenCalledWith(403);
  });
});
