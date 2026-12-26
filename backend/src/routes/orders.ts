import { Router } from 'express';
import { z } from 'zod';
import { createAuthMiddleware, type AuthenticatedRequest } from '../auth/jwt.js';
import type { TomatoDatabase } from '../db/database.js';
import { AppError } from '../middleware/errorHandler.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';
import type { OrderRow, OrderService } from '../orders/service.js';
import type { RealtimeGateway } from '../realtime/gateway.js';

const coordsSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180)
});

const orderItemSchema = z
  .object({
    item_id: z.string().trim().min(1).optional(),
    id: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    quantity: z.number().int().positive().max(100).optional(),
    qty: z.number().int().positive().max(100).optional(),
    price: z.number().finite().positive().max(100_000).optional(),
    unit_price: z.number().finite().positive().max(100_000).optional()
  })
  .superRefine((val, ctx) => {
    const q = val.quantity ?? val.qty;
    if (q === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Item quantity (quantity or qty) is required', path: ['quantity'] });
    }
  });

const createOrderSchema = z
  .object({
    restaurant_id: z.string().trim().min(1).optional(),
    restaurantId: z.string().trim().min(1).optional(),
    items: z.array(orderItemSchema).min(1).max(100).optional(),
    total: z.number().finite().positive().max(1_000_000).optional(),
    amount: z.number().finite().positive().max(1_000_000).optional(),
    pickup: coordsSchema.optional(),
    dropoff: coordsSchema.optional(),
    delivery_location: coordsSchema.optional(),
    destination: coordsSchema.optional(),
    currency: z.string().trim().min(3).max(6).optional()
  })
  .superRefine((val, ctx) => {
    if (!val.restaurant_id && !val.restaurantId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'restaurant_id is required', path: ['restaurant_id'] });
    }
    if (!val.items && val.total === undefined && val.amount === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either items or a positive total must be provided',
        path: ['items']
      });
    }
  });

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().trim().max(300).optional()
});

export function createOrdersRouter(
  db: TomatoDatabase,
  orderService: OrderService,
  realtime: RealtimeGateway,
  jwtSecret: string,
  rateLimitEnabled: boolean
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(jwtSecret);
  const orderCreateLimit = createRateLimiter({
    enabled: rateLimitEnabled,
    windowMs: 60_000,
    maxRequests: 1200,
    keyPrefix: 'orders_create'
  });

  router.post('/', requireAuth, orderCreateLimit, validateBody(createOrderSchema), (req: AuthenticatedRequest, res, next) => {
    try {
      const idempotencyHeader = req.header('idempotency-key');
      if (idempotencyHeader !== undefined && idempotencyHeader.trim().length === 0) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key header cannot be empty');
      }
      const idempotencyKey = idempotencyHeader?.trim();

      const body = req.body as z.infer<typeof createOrderSchema>;
      const restaurantId = (body.restaurant_id ?? body.restaurantId)!;
      const totalOverride = body.total ?? body.amount;

      const normalizedItems = (body.items ?? [{ name: 'Chef Special Combo', quantity: 1, price: totalOverride ?? 250 }]).map(
        (item, idx) => ({
          item_id: item.item_id ?? item.id,
          name: item.name ?? item.item_id ?? item.id ?? `Item ${idx + 1}`,
          quantity: (item.quantity ?? item.qty)!,
          price: item.price ?? item.unit_price ?? (totalOverride ? Number((totalOverride / (item.quantity ?? item.qty)!).toFixed(2)) : 150)
        })
      );

      const hasExplicitItemPrices = body.items?.some((i) => i.price !== undefined || i.unit_price !== undefined) ?? false;
      const { order, idempotentReplay } = orderService.createOrder(
        req.user!,
        {
          restaurant_id: restaurantId,
          items: normalizedItems,
          totalOverride: hasExplicitItemPrices ? undefined : totalOverride,
          pickup: body.pickup,
          dropoff: body.dropoff ?? body.delivery_location ?? body.destination,
          currency: body.currency
        },
        idempotencyKey
      );

      res.status(idempotentReplay ? 200 : 201).json(order);
    } catch (err) {
      next(err);
    }
  });

  router.get('/', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const actor = req.user!;
      const limit = Math.min(200, Math.max(1, Number(req.query.limit ?? 50)));
      let rows: OrderRow[];

      if (actor.role === 'admin') {
        rows = db.db.prepare('SELECT * FROM orders ORDER BY placed_at DESC LIMIT ?').all(limit) as unknown as OrderRow[];
      } else if (actor.role === 'customer') {
        rows = db.db
          .prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY placed_at DESC LIMIT ?')
          .all(actor.sub, limit) as unknown as OrderRow[];
      } else if (actor.role === 'restaurant') {
        rows = db.db
          .prepare('SELECT * FROM orders WHERE restaurant_id = ? ORDER BY placed_at DESC LIMIT ?')
          .all(actor.sub, limit) as unknown as OrderRow[];
      } else {
        rows = db.db
          .prepare('SELECT * FROM orders WHERE assigned_rider_id = ? ORDER BY placed_at DESC LIMIT ?')
          .all(actor.sub, limit) as unknown as OrderRow[];
      }

      res.json({ orders: rows.map((r) => orderService.rowToView(r)) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const order = orderService.getOrder(String(req.params.id), req.user!);
      res.json(order);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/status', requireAuth, validateBody(updateStatusSchema), (req: AuthenticatedRequest, res, next) => {
    try {
      const { status, reason } = req.body as z.infer<typeof updateStatusSchema>;
      const updated = orderService.transitionStatus(String(req.params.id), status, req.user!, reason);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id/track', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const orderId = String(req.params.id);
      const row = orderService.getOrderRowOrThrow(orderId);
      orderService.assertCanReadOrder(row, req.user!);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const snapshot = orderService.buildTrackingPayload(row, 'TRACKING_SNAPSHOT');
      realtime.subscribeSse(orderId, res, snapshot);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
