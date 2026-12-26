import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { createAuthMiddleware, signToken, type AuthenticatedRequest, type UserRole } from '../auth/jwt.js';
import type { TomatoDatabase } from '../db/database.js';
import { AppError } from '../middleware/errorHandler.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';

const registerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(150),
  password: z.string().min(6).max(100),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']),
  capacity: z.number().int().min(1).max(10).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional()
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1)
});

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(derived, expectedBuf);
}

export function createAuthRouter(
  db: TomatoDatabase,
  jwtSecret: string,
  rateLimitEnabled: boolean
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(jwtSecret);
  const authRateLimit = createRateLimiter({
    enabled: rateLimitEnabled,
    windowMs: 60_000,
    maxRequests: 60,
    keyPrefix: 'auth'
  });

  router.post('/register', authRateLimit, validateBody(registerSchema), (req, res, next) => {
    try {
      const { name, email, password, role, capacity, lat, lng } = req.body as z.infer<typeof registerSchema>;
      const normalizedEmail = email.toLowerCase();
      const existing = db.db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
      if (existing) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }

      const prefix = role === 'customer' ? 'cust' : role === 'restaurant' ? 'rest' : role === 'rider' ? 'rider' : 'adm';
      const userId = `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const now = Date.now();
      const passwordHash = hashPassword(password);

      db.withImmediateTx(() => {
        db.db
          .prepare(
            `INSERT INTO users (id, role, name, email, password_hash, default_lat, default_lng, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(userId, role, name, normalizedEmail, passwordHash, lat ?? 12.9716, lng ?? 77.5946, now);

        if (role === 'rider') {
          db.db
            .prepare(
              `INSERT INTO riders (id, capacity, active_orders_count, status, updated_at)
               VALUES (?, ?, 0, 'OFFLINE', ?)`
            )
            .run(userId, capacity ?? 2, now);
        }
      });

      const token = signToken({ sub: userId, role, name }, jwtSecret);
      res.status(201).json({
        user: { id: userId, name, email: normalizedEmail, role },
        token
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/login', authRateLimit, validateBody(loginSchema), (req, res, next) => {
    try {
      const { email, password } = req.body as z.infer<typeof loginSchema>;
      const row = db.db
        .prepare('SELECT id, role, name, email, password_hash FROM users WHERE email = ?')
        .get(email.toLowerCase()) as
        | { id: string; role: UserRole; name: string; email: string; password_hash: string | null }
        | undefined;

      if (!row || !row.password_hash || !verifyPassword(password, row.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const token = signToken({ sub: row.id, role: row.role, name: row.name }, jwtSecret);
      res.json({
        user: { id: row.id, name: row.name, email: row.email, role: row.role },
        token
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/me', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const user = db.db
        .prepare('SELECT id, role, name, email, default_lat, default_lng, created_at FROM users WHERE id = ?')
        .get(req.user!.sub) as Record<string, unknown> | undefined;
      if (!user) {
        throw new AppError(404, 'USER_NOT_FOUND', 'User account not found');
      }
      res.json({ user });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
