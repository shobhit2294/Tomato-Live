import { Router } from 'express';
import { z } from 'zod';
import { createAuthMiddleware, requireRoles, type AuthenticatedRequest } from '../auth/jwt.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';
import type { SupportAgent } from '../support/agent.js';

const supportAskSchema = z
  .object({
    order_id: z.string().trim().min(1).optional(),
    orderId: z.string().trim().min(1).optional(),
    question: z.string().trim().min(1).max(1000).optional(),
    message: z.string().trim().min(1).max(1000).optional(),
    query: z.string().trim().min(1).max(1000).optional(),
    prompt: z.string().trim().min(1).max(1000).optional()
  })
  .superRefine((val, ctx) => {
    if (!val.question && !val.message && !val.query && !val.prompt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A question (or message/query) field is required',
        path: ['question']
      });
    }
  });

export function createSupportRouter(
  supportAgent: SupportAgent,
  jwtSecret: string,
  rateLimitEnabled: boolean
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(jwtSecret);
  const supportRateLimit = createRateLimiter({
    enabled: rateLimitEnabled,
    windowMs: 60_000,
    maxRequests: 90,
    keyPrefix: 'support_ask'
  });

  router.post(
    '/ask',
    requireAuth,
    supportRateLimit,
    validateBody(supportAskSchema),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const body = req.body as z.infer<typeof supportAskSchema>;
        const question = (body.question ?? body.message ?? body.query ?? body.prompt)!;
        const orderId = body.order_id ?? body.orderId;
        const result = await supportAgent.ask(question, orderId, req.user!);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/delays', requireAuth, requireRoles('admin', 'restaurant'), (_req, res, next) => {
    try {
      const summary = supportAgent.getOpsDelaySummary();
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
