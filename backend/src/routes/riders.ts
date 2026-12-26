import { Router } from 'express';
import { z } from 'zod';
import { createAuthMiddleware, type AuthenticatedRequest } from '../auth/jwt.js';
import type { TomatoDatabase } from '../db/database.js';
import type { DispatchWorker } from '../dispatch/worker.js';
import type { GeoLocationStore } from '../geo/locationStore.js';
import { AppError } from '../middleware/errorHandler.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { validateBody } from '../middleware/validate.js';
import type { OrderRow, OrderService } from '../orders/service.js';
import type { RealtimeGateway } from '../realtime/gateway.js';

const locationPingSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(150).optional()
});

function assertRiderOrAdmin(req: AuthenticatedRequest, riderId: string): void {
  const user = req.user!;
  if (user.role === 'admin') return;
  if (user.role === 'rider' && user.sub === riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You cannot access or act on behalf of another rider');
}

export function createRidersRouter(
  db: TomatoDatabase,
  geo: GeoLocationStore,
  orderService: OrderService,
  dispatchWorker: DispatchWorker,
  realtime: RealtimeGateway,
  jwtSecret: string,
  rateLimitEnabled: boolean
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(jwtSecret);
  const locationPingRateLimit = createRateLimiter({
    enabled: rateLimitEnabled,
    windowMs: 60_000,
    maxRequests: 120,
    keyPrefix: 'rider_ping',
    keyGenerator: (req) => `rider:${String(req.params.id)}`
  });

  router.post(
    '/:id/location',
    requireAuth,
    locationPingRateLimit,
    validateBody(locationPingSchema),
    (req: AuthenticatedRequest, res, next) => {
      try {
        const riderId = String(req.params.id);
        assertRiderOrAdmin(req, riderId);

        const riderExists = db.db
          .prepare('SELECT id, capacity, active_orders_count FROM riders WHERE id = ?')
          .get(riderId) as { id: string; capacity: number; active_orders_count: number } | undefined;

        if (!riderExists) {
          throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
        }

        const prevEntry = geo.getRiderLocation(riderId);
        const wasOffline = !prevEntry || prevEntry.status === 'OFFLINE';

        const body = req.body as z.infer<typeof locationPingSchema>;
        const entry = geo.updatePing(riderId, body.lat, body.lng, {
          heading: body.heading ?? null,
          speedKmh: body.speed_kmh ?? null
        });

        // Fan out realtime location + updated ETA to orders currently assigned to this rider
        const activeOrders = db.db
          .prepare(
            `SELECT * FROM orders WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`
          )
          .all(riderId) as unknown as OrderRow[];

        for (const orderRow of activeOrders) {
          const payload = orderService.buildTrackingPayload(orderRow, 'RIDER_LOCATION');
          db.db
            .prepare('UPDATE orders SET eta_seconds = ?, eta_updated_at = ? WHERE id = ?')
            .run(payload.eta_seconds, Date.now(), orderRow.id);
          realtime.publishOrderUpdate(payload);
        }

        realtime.publishOpsEvent({
          type: 'RIDER_PING',
          rider_id: riderId,
          lat: entry.lat,
          lng: entry.lng,
          status: entry.status,
          timestamp: new Date(entry.lastPingAt).toISOString()
        });

        if (wasOffline && riderExists.active_orders_count < riderExists.capacity) {
          dispatchWorker.requeueWaitingOrders();
        }

        res.json({
          rider_id: entry.riderId,
          status: entry.status,
          lat: entry.lat,
          lng: entry.lng,
          speed_kmh: entry.speedKmh,
          heading: entry.heading,
          last_ping_at: new Date(entry.lastPingAt).toISOString()
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get('/:id/offers', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      assertRiderOrAdmin(req, riderId);

      const riderExists = db.db.prepare('SELECT id FROM riders WHERE id = ?').get(riderId);
      if (!riderExists) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
      }

      const offers = dispatchWorker.getOffersForRider(riderId);
      res.json({ offers });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/offers/:offerId/accept', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);
      assertRiderOrAdmin(req, riderId);

      const result = dispatchWorker.acceptOffer(riderId, offerId, req.user!.role);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/offers/:offerId/decline', requireAuth, (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);
      assertRiderOrAdmin(req, riderId);

      const result = dispatchWorker.declineOffer(riderId, offerId, req.user!.role);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
