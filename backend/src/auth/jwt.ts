import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AppError } from '../middleware/errorHandler.js';

export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthPayload {
  sub: string;
  role: UserRole;
  name?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthPayload;
  rawBody?: Buffer;
}

export function signToken(payload: AuthPayload, secret: string, expiresInSeconds = 86_400): string {
  return jwt.sign(payload, secret, { expiresIn: expiresInSeconds });
}

export function verifyToken(token: string, secret: string): AuthPayload {
  try {
    const decoded = jwt.verify(token, secret) as jwt.JwtPayload;
    if (!decoded || typeof decoded.sub !== 'string' || typeof decoded.role !== 'string') {
      throw new AppError(401, 'INVALID_TOKEN', 'Invalid JWT claims');
    }
    const role = decoded.role as UserRole;
    if (!['customer', 'restaurant', 'rider', 'admin'].includes(role)) {
      throw new AppError(401, 'INVALID_TOKEN', 'Unknown role in token');
    }
    return {
      sub: decoded.sub,
      role,
      name: typeof decoded.name === 'string' ? decoded.name : undefined
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authentication token');
  }
}

function extractBearerToken(req: Request): string | null {
  const header = req.header('authorization');
  if (header) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) return match[1].trim();
  }
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  return queryToken || null;
}

export function createAuthMiddleware(jwtSecret: string) {
  return function requireAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
    const token = extractBearerToken(req);
    if (!token) {
      next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authentication token'));
      return;
    }
    try {
      req.user = verifyToken(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function optionalAuthMiddleware(jwtSecret: string) {
  return function optionalAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
    const token = extractBearerToken(req);
    if (!token) {
      next();
      return;
    }
    try {
      req.user = verifyToken(token, jwtSecret);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRoles(...allowed: UserRole[]) {
  return function checkRoles(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!allowed.includes(req.user.role)) {
      next(
        new AppError(403, 'FORBIDDEN', `Role '${req.user.role}' is not permitted for this operation`, {
          required_roles: allowed
        })
      );
      return;
    }
    next();
  };
}
