import type { NextFunction, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth/jwt.js';
import { AppError } from './errorHandler.js';

interface Bucket {
  timestamps: number[];
}

export interface RateLimitOptions {
  enabled: boolean;
  windowMs: number;
  maxRequests: number;
  keyPrefix?: string;
  keyGenerator?: (req: AuthenticatedRequest) => string;
}

/**
 * In-memory sliding-window rate limiter keyed by authenticated actor ID (or IP for anonymous requests).
 * Emits standard X-RateLimit-* headers and 429 Retry-After responses on overflow.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, Bucket>();

  // Periodic cleanup of expired buckets so memory remains bounded
  const cleanup = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.timestamps.length === 0 || bucket.timestamps[bucket.timestamps.length - 1] < cutoff) {
        buckets.delete(key);
      }
    }
  }, Math.max(options.windowMs, 10_000));
  cleanup.unref();

  return function rateLimitMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    if (!options.enabled) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - options.windowMs;
    const rawKey = options.keyGenerator
      ? options.keyGenerator(req)
      : req.user?.sub
        ? `user:${req.user.sub}`
        : `ip:${req.ip || 'unknown'}`;
    const key = `${options.keyPrefix ?? 'global'}:${rawKey}`;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      buckets.set(key, bucket);
    }

    // Evict timestamps outside the sliding window
    while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
      bucket.timestamps.shift();
    }

    const remainingBefore = Math.max(0, options.maxRequests - bucket.timestamps.length);
    const resetSec = Math.ceil(((bucket.timestamps[0] ?? now) + options.windowMs - now) / 1000);

    res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, remainingBefore - 1)));
    res.setHeader('X-RateLimit-Reset', String(Math.max(1, resetSec)));

    if (bucket.timestamps.length >= options.maxRequests) {
      res.setHeader('Retry-After', String(Math.max(1, resetSec)));
      next(
        new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests, please retry after cooldown', {
          limit: options.maxRequests,
          window_ms: options.windowMs,
          retry_after_seconds: Math.max(1, resetSec)
        })
      );
      return;
    }

    bucket.timestamps.push(now);
    next();
  };
}

export function createKeyedRateLimitChecker(windowMs: number) {
  const buckets = new Map<string, number[]>();
  return function check(key: string, maxRequests: number): { allowed: boolean; remaining: number; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - windowMs;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    while (list.length > 0 && list[0] <= cutoff) {
      list.shift();
    }
    if (list.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((list[0] + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }
    list.push(now);
    return { allowed: true, remaining: maxRequests - list.length, retryAfterSec: 0 };
  };
}
