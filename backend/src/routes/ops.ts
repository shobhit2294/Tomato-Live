import { Router } from 'express';
import type { TomatoDatabase } from '../db/database.js';
import type { DispatchWorker } from '../dispatch/worker.js';
import type { GeoLocationStore } from '../geo/locationStore.js';
import type { OrderRow, OrderService } from '../orders/service.js';
import type { RealtimeGateway } from '../realtime/gateway.js';
import type { SupportAgent } from '../support/agent.js';

export function createOpsRouter(
  db: TomatoDatabase,
  geo: GeoLocationStore,
  orderService: OrderService,
  dispatchWorker: DispatchWorker,
  realtime: RealtimeGateway,
  supportAgent: SupportAgent
): Router {
  const router = Router();

  function buildSnapshot() {
    const orderRows = db.db
      .prepare('SELECT * FROM orders ORDER BY placed_at DESC LIMIT 100')
      .all() as unknown as OrderRow[];

    const riderDbRows = db.db
      .prepare(
        `SELECT r.id, r.capacity, r.active_orders_count, u.name
         FROM riders r JOIN users u ON u.id = r.id`
      )
      .all() as Array<{ id: string; capacity: number; active_orders_count: number; name: string }>;

    const now = Date.now();
    const riders = riderDbRows.map((r) => {
      const loc = geo.getRiderLocation(r.id, now);
      return {
        id: r.id,
        name: r.name,
        capacity: r.capacity,
        active_orders_count: r.active_orders_count,
        status: loc?.status ?? 'OFFLINE',
        lat: loc?.lat ?? null,
        lng: loc?.lng ?? null,
        heading: loc?.heading ?? null,
        speed_kmh: loc?.speedKmh ?? null,
        last_ping_at: loc?.lastPingAt ? new Date(loc.lastPingAt).toISOString() : null
      };
    });

    const pendingOffers = db.db
      .prepare(
        `SELECT d.id AS offer_id, d.order_id, d.rider_id, d.distance_meters, d.batched, d.expires_at,
                o.pickup_lat, o.pickup_lng
         FROM dispatch_offers d
         JOIN orders o ON o.id = d.order_id
         WHERE d.status = 'PENDING' AND d.expires_at > ?`
      )
      .all(now) as Array<{
      offer_id: string;
      order_id: string;
      rider_id: string;
      distance_meters: number;
      batched: number;
      expires_at: number;
      pickup_lat: number;
      pickup_lng: number;
    }>;

    const restaurants = db.db
      .prepare("SELECT id, name, default_lat AS lat, default_lng AS lng FROM users WHERE role = 'restaurant' LIMIT 50")
      .all();

    return {
      orders: orderRows.map((r) => orderService.rowToView(r)),
      riders,
      restaurants,
      pending_offers: pendingOffers.map((p) => ({
        ...p,
        batched: p.batched === 1,
        expires_at: new Date(p.expires_at).toISOString()
      })),
      location_stats: geo.getStats(),
      dispatch_stats: dispatchWorker.getStats(),
      realtime_stats: realtime.getStats(),
      delays: supportAgent.getOpsDelaySummary()
    };
  }

  router.get('/snapshot', (_req, res) => {
    res.json(buildSnapshot());
  });

  router.get('/stream', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    realtime.subscribeOps(res, buildSnapshot());
  });

  return router;
}
