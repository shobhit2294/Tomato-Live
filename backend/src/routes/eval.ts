import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { signToken } from '../auth/jwt.js';
import type { TomatoDatabase } from '../db/database.js';
import { AppError } from '../middleware/errorHandler.js';
import { validateBody } from '../middleware/validate.js';
import type { PaymentWebhookService } from '../payments/webhook.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180)
  }),
  rider_capacity: z.number().int().min(1).max(20).optional().default(2)
});

const demoPaySchema = z.object({
  order_id: z.string().trim().min(1),
  amount: z.number().finite().positive(),
  event_id: z.string().trim().min(1).optional()
});

function offsetCoords(lat: number, lng: number, index: number, radiusDeg: number, startAtZero = false) {
  if (startAtZero && index === 0) {
    return { lat, lng };
  }
  const angle = (index * 137.508 * Math.PI) / 180;
  const dist = radiusDeg * (0.35 + ((index % 7) / 10));
  return {
    lat: Number((lat + Math.cos(angle) * dist).toFixed(6)),
    lng: Number((lng + Math.sin(angle) * dist).toFixed(6))
  };
}

export function createEvalRouter(
  db: TomatoDatabase,
  jwtSecret: string,
  paymentService: PaymentWebhookService,
  webhookSecret: string,
  enableEvalHooks: boolean
): Router {
  const router = Router();

  router.use((_req, _res, next) => {
    if (!enableEvalHooks) {
      next(new AppError(404, 'NOT_FOUND', 'Eval hooks are disabled on this deployment'));
      return;
    }
    next();
  });

  router.post('/actors', validateBody(evalActorsSchema), (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof evalActorsSchema>;
      const now = Date.now();
      const batchTag = crypto.randomUUID().replace(/-/g, '').slice(0, 6);

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string; location: { lat: number; lng: number } }> = [];
      const customers: Array<{ id: string; token: string; location: { lat: number; lng: number } }> = [];

      const insertUser = db.db.prepare(
        `INSERT INTO users (id, role, name, email, default_lat, default_lng, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      const insertRider = db.db.prepare(
        `INSERT INTO riders (id, capacity, active_orders_count, status, updated_at)
         VALUES (?, ?, 0, 'OFFLINE', ?)`
      );

      db.withImmediateTx(() => {
        for (let i = 0; i < body.riders; i++) {
          const id = `rider_${batchTag}_${i + 1}`;
          const name = `Rider ${batchTag}-${i + 1}`;
          insertUser.run(id, 'rider', name, `${id}@eval.tomato.local`, body.near.lat, body.near.lng, now);
          insertRider.run(id, body.rider_capacity, now);
          riders.push({
            id,
            token: signToken({ sub: id, role: 'rider', name }, jwtSecret),
            capacity: body.rider_capacity
          });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const id = `rest_${batchTag}_${i + 1}`;
          const name = `Kitchen ${batchTag}-${i + 1}`;
          const loc = offsetCoords(body.near.lat, body.near.lng, i, 0.004, true);
          insertUser.run(id, 'restaurant', name, `${id}@eval.tomato.local`, loc.lat, loc.lng, now);
          restaurants.push({
            id,
            token: signToken({ sub: id, role: 'restaurant', name }, jwtSecret),
            location: loc
          });
        }

        for (let i = 0; i < body.customers; i++) {
          const id = `cust_${batchTag}_${i + 1}`;
          const name = `Customer ${batchTag}-${i + 1}`;
          const loc = offsetCoords(body.near.lat, body.near.lng, i + 1, 0.012, false);
          insertUser.run(id, 'customer', name, `${id}@eval.tomato.local`, loc.lat, loc.lng, now);
          customers.push({
            id,
            token: signToken({ sub: id, role: 'customer', name }, jwtSecret),
            location: loc
          });
        }
      });

      res.status(201).json({ riders, restaurants, customers });
    } catch (err) {
      next(err);
    }
  });

  // Convenience endpoint for the built-in interactive frontend console to simulate a signed provider webhook
  router.post('/demo-pay', validateBody(demoPaySchema), (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof demoPaySchema>;
      const event = {
        id: body.event_id ?? `evt_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
        type: 'payment.succeeded' as const,
        data: {
          order_id: body.order_id,
          amount: body.amount
        }
      };
      const raw = Buffer.from(JSON.stringify(event), 'utf8');
      const t = Math.floor(Date.now() / 1000);
      const v1 = crypto.createHmac('sha256', webhookSecret).update(`${t}.${raw.toString('utf8')}`).digest('hex');
      const result = paymentService.processWebhook(raw, `t=${t},v1=${v1}`, event);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
