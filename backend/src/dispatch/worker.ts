import crypto from 'node:crypto';
import type { TomatoDatabase } from '../db/database.js';
import {
  angularDiffDegrees,
  bearingDegrees,
  haversineMeters,
  type GeoLocationStore
} from '../geo/locationStore.js';
import { AppError } from '../middleware/errorHandler.js';
import { OrderService, type OrderRow, type OrderView } from '../orders/service.js';
import { computeOrderEta, type RealtimeGateway } from '../realtime/gateway.js';
import { DispatchQueue } from './queue.js';

export interface OfferView {
  offer_id: string;
  order_id: string;
  restaurant_id: string;
  status: string;
  distance_meters: number;
  batched: boolean;
  surge_multiplier: number;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  expires_at: string;
  created_at: string;
}

interface RiderDbRow {
  id: string;
  capacity: number;
  active_orders_count: number;
}

interface ActiveOrderRouteRow {
  id: string;
  assigned_rider_id: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
}

interface OfferDbRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  attempt_number: number;
  distance_meters: number;
  batched: number;
  surge_multiplier: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
}

/**
 * Asynchronous dispatch worker handling rider matching, 30s offer timeouts,
 * parallel-safe atomic assignment, route batching, and surge-aware prioritization.
 */
export class DispatchWorker {
  public readonly queue: DispatchQueue;
  private readonly offerTimers = new Map<string, NodeJS.Timeout>();
  private readonly cycleExclusions = new Map<string, Set<string>>();
  private timeoutSweepTimer: NodeJS.Timeout | null = null;
  private totalOffersCreated = 0;
  private totalOffersAccepted = 0;
  private totalOffersExpired = 0;
  private totalBatchedAssignments = 0;

  constructor(
    private readonly db: TomatoDatabase,
    private readonly geo: GeoLocationStore,
    private readonly orderService: OrderService,
    private readonly realtime: RealtimeGateway,
    private readonly offerTimeoutMs: number,
    private readonly dispatchRadiusMeters: number
  ) {
    this.queue = new DispatchQueue(async (job) => {
      this.dispatchOrder(job.orderId);
    });

    this.orderService.setDispatchHooks({
      onOrderReady: (orderId) => this.enqueueOrder(orderId),
      onRiderFreed: () => this.requeueWaitingOrders(),
      onOfferCancel: (offerId) => this.clearOfferTimer(offerId)
    });
  }

  public start(): void {
    this.recoverStateOnBoot();
    if (!this.timeoutSweepTimer) {
      this.timeoutSweepTimer = setInterval(() => this.sweepExpiredOffers(), 500);
      this.timeoutSweepTimer.unref();
    }
  }

  public stop(): void {
    if (this.timeoutSweepTimer) {
      clearInterval(this.timeoutSweepTimer);
      this.timeoutSweepTimer = null;
    }
    for (const timer of this.offerTimers.values()) {
      clearTimeout(timer);
    }
    this.offerTimers.clear();
    this.queue.clearAll();
  }

  private recoverStateOnBoot(): void {
    const now = Date.now();
    const pendingOffers = this.db.db
      .prepare("SELECT id, expires_at FROM dispatch_offers WHERE status = 'PENDING'")
      .all() as Array<{ id: string; expires_at: number }>;

    for (const offer of pendingOffers) {
      const remaining = Math.max(0, offer.expires_at - now);
      this.scheduleOfferTimeout(offer.id, remaining);
    }

    this.requeueWaitingOrders();
  }

  public enqueueOrder(orderId: string): void {
    const row = this.db.db
      .prepare('SELECT id, surge_multiplier, ready_at, placed_at FROM orders WHERE id = ?')
      .get(orderId) as { id: string; surge_multiplier: number; ready_at: number | null; placed_at: number } | undefined;
    if (!row) return;
    const priority = Math.round((row.surge_multiplier ?? 1) * 100);
    this.queue.enqueue(orderId, priority, row.ready_at ?? row.placed_at);
  }

  public requeueWaitingOrders(): void {
    const waitingOrders = this.db.db
      .prepare(
        `SELECT o.id, o.surge_multiplier, o.ready_at, o.placed_at
         FROM orders o
         WHERE o.status = 'READY'
           AND o.assigned_rider_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_offers d WHERE d.order_id = o.id AND d.status = 'PENDING'
           )
         ORDER BY o.surge_multiplier DESC, COALESCE(o.ready_at, o.placed_at) ASC`
      )
      .all() as Array<{ id: string; surge_multiplier: number; ready_at: number | null; placed_at: number }>;

    for (const row of waitingOrders) {
      this.queue.enqueue(row.id, Math.round((row.surge_multiplier ?? 1) * 100), row.ready_at ?? row.placed_at);
    }
  }

  /**
   * Attempts to offer a READY, unassigned order to the best eligible nearby rider.
   * All state checks and offer creation happen inside one serialized BEGIN IMMEDIATE transaction.
   */
  public dispatchOrder(orderId: string): void {
    let createdOffer: { offerId: string; order: OrderRow; riderId: string; expiresAt: number } | null = null;
    let shouldRetryLater = false;
    let retryPriority = 100;
    let retryReadyAt = Date.now();

    this.db.withImmediateTx(() => {
      const order = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
      if (!order || order.status !== 'READY' || order.assigned_rider_id !== null) {
        this.cycleExclusions.delete(orderId);
        return;
      }

      const activeOffer = this.db.db
        .prepare("SELECT id, expires_at FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'")
        .get(orderId) as { id: string; expires_at: number } | undefined;

      if (activeOffer) {
        if (activeOffer.expires_at > Date.now()) {
          return;
        }
        // Expire stale pending offer immediately before selecting next rider
        this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?")
          .run(Date.now(), activeOffer.id);
      }

      const now = Date.now();
      const surge = this.orderService.computeZoneSurgeMultiplier(order.pickup_lat, order.pickup_lng);
      const effectiveRadius =
        surge >= 1.5
          ? Math.round(this.dispatchRadiusMeters * 1.5)
          : this.dispatchRadiusMeters;

      const nearby = this.geo.findNearestWithinRadius(
        order.pickup_lat,
        order.pickup_lng,
        effectiveRadius,
        now
      );

      if (nearby.length === 0) {
        this.db.db
          .prepare(
            `UPDATE orders SET dispatch_state = 'NO_RIDERS_AVAILABLE', surge_multiplier = ?, delay_reason = 'NO_RIDERS_AVAILABLE', updated_at = ? WHERE id = ?`
          )
          .run(surge, now, orderId);
        shouldRetryLater = true;
        retryPriority = Math.round(surge * 100);
        retryReadyAt = order.ready_at ?? order.placed_at;
        return;
      }

      const excluded = this.cycleExclusions.get(orderId) ?? new Set<string>();

      const riderRows = this.db.db
        .prepare('SELECT id, capacity, active_orders_count FROM riders WHERE active_orders_count < capacity')
        .all() as unknown as RiderDbRow[];
      const riderCapacityMap = new Map(riderRows.map((r) => [r.id, r]));

      const pendingCountsRows = this.db.db
        .prepare("SELECT rider_id, COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'PENDING' AND expires_at > ? GROUP BY rider_id")
        .all(now) as Array<{ rider_id: string; cnt: number }>;
      const pendingOffersMap = new Map(pendingCountsRows.map((r) => [r.rider_id, r.cnt]));

      const activeOrderRows = this.db.db
        .prepare(
          `SELECT id, assigned_rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
           FROM orders
           WHERE assigned_rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')`
        )
        .all() as unknown as ActiveOrderRouteRow[];
      const activeOrdersByRider = new Map<string, ActiveOrderRouteRow[]>();
      for (const ao of activeOrderRows) {
        const list = activeOrdersByRider.get(ao.assigned_rider_id) ?? [];
        list.push(ao);
        activeOrdersByRider.set(ao.assigned_rider_id, list);
      }

      interface ScoredCandidate {
        riderId: string;
        distanceMeters: number;
        score: number;
        batchedWithOrderId: string | null;
      }

      const candidates: ScoredCandidate[] = [];
      const newBearing = bearingDegrees(order.pickup_lat, order.pickup_lng, order.dropoff_lat, order.dropoff_lng);

      for (const match of nearby) {
        const riderRow = riderCapacityMap.get(match.riderId);
        if (!riderRow) continue; // At capacity or does not exist
        if (excluded.has(match.riderId)) continue;

        const pendingCount = pendingOffersMap.get(match.riderId) ?? 0;
        let score = match.distanceMeters;
        let batchedWithOrderId: string | null = null;

        // Spread concurrent offers across distinct free riders before stacking pending offers
        if (pendingCount > 0) {
          score += 25_000 * pendingCount;
        }

        // Batching check: rider has capacity >= 2 and 1 active order on a compatible route
        const activeList = activeOrdersByRider.get(match.riderId) ?? [];
        if (riderRow.capacity >= 2 && activeList.length === 1) {
          const existing = activeList[0];
          const pickupGapM = haversineMeters(existing.pickup_lat, existing.pickup_lng, order.pickup_lat, order.pickup_lng);
          const dropoffGapM = haversineMeters(existing.dropoff_lat, existing.dropoff_lng, order.dropoff_lat, order.dropoff_lng);
          const existingBearing = bearingDegrees(
            existing.pickup_lat,
            existing.pickup_lng,
            existing.dropoff_lat,
            existing.dropoff_lng
          );
          const angleDiff = angularDiffDegrees(existingBearing, newBearing);

          if (pickupGapM <= 1500 && (dropoffGapM <= 2500 || angleDiff <= 50)) {
            batchedWithOrderId = existing.id;
            // Under surge or close pickups, batching gets a meaningful priority bonus
            score -= surge >= 1.25 ? 800 : 450;
          } else {
            // Incompatible detour for an already-busy rider
            score += 3_000;
          }
        } else if (activeList.length > 0) {
          score += 2_000 * activeList.length;
        }

        candidates.push({
          riderId: match.riderId,
          distanceMeters: match.distanceMeters,
          score,
          batchedWithOrderId
        });
      }

      if (candidates.length === 0) {
        if (excluded.size > 0) {
          // Every currently free online rider in radius timed out or declined; reset cycle and retry shortly
          this.cycleExclusions.delete(orderId);
        }
        this.db.db
          .prepare(
            `UPDATE orders SET dispatch_state = 'RETRYING', surge_multiplier = ?, delay_reason = 'RIDER_TIMEOUT_CASCADE', updated_at = ? WHERE id = ?`
          )
          .run(surge, now, orderId);
        shouldRetryLater = true;
        retryPriority = Math.round(surge * 100);
        retryReadyAt = order.ready_at ?? order.placed_at;
        return;
      }

      candidates.sort((a, b) => a.score - b.score || a.distanceMeters - b.distanceMeters);
      const best = candidates[0];

      const attemptRow = this.db.db
        .prepare('SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE order_id = ?')
        .get(orderId) as { cnt: number };
      const attemptNumber = (attemptRow?.cnt ?? 0) + 1;
      const offerId = `off_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const expiresAt = now + this.offerTimeoutMs;

      this.db.db
        .prepare(
          `INSERT INTO dispatch_offers (
            id, order_id, rider_id, status, attempt_number, distance_meters,
            batched, surge_multiplier, created_at, expires_at
          ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          offerId,
          orderId,
          best.riderId,
          attemptNumber,
          Math.round(best.distanceMeters),
          best.batchedWithOrderId ? 1 : 0,
          surge,
          now,
          expiresAt
        );

      this.db.db
        .prepare(
          `UPDATE orders SET dispatch_state = 'OFFERED', surge_multiplier = ?, updated_at = ? WHERE id = ?`
        )
        .run(surge, now, orderId);

      this.orderService.appendOrderEvent(orderId, 'DISPATCH_OFFER_CREATED', best.riderId, 'system', {
        offer_id: offerId,
        attempt_number: attemptNumber,
        distance_meters: Math.round(best.distanceMeters),
        batched: Boolean(best.batchedWithOrderId),
        surge_multiplier: surge,
        expires_at: new Date(expiresAt).toISOString()
      });

      this.totalOffersCreated++;
      createdOffer = { offerId, order, riderId: best.riderId, expiresAt };
    });

    if (createdOffer) {
      const offer = createdOffer as { offerId: string; order: OrderRow; riderId: string; expiresAt: number };
      this.scheduleOfferTimeout(offer.offerId, this.offerTimeoutMs);
      this.realtime.publishOpsEvent({
        type: 'OFFER_CREATED',
        order_id: offer.order.id,
        offer_id: offer.offerId,
        rider_id: offer.riderId,
        expires_at: new Date(offer.expiresAt).toISOString(),
        timestamp: new Date().toISOString()
      });
    } else if (shouldRetryLater) {
      this.queue.enqueueDelayed(orderId, 2500, retryPriority, retryReadyAt);
    }
  }

  public getOffersForRider(riderId: string): OfferView[] {
    // Expire any timed-out offers for this rider first so GET never returns expired offers
    this.sweepExpiredOffers();

    const now = Date.now();
    const rows = this.db.db
      .prepare(
        `SELECT d.id, d.order_id, d.status, d.distance_meters, d.batched, d.surge_multiplier,
                d.created_at, d.expires_at, o.restaurant_id, o.pickup_lat, o.pickup_lng,
                o.dropoff_lat, o.dropoff_lng
         FROM dispatch_offers d
         JOIN orders o ON o.id = d.order_id
         WHERE d.rider_id = ? AND d.status = 'PENDING' AND d.expires_at > ? AND o.status = 'READY'
         ORDER BY d.created_at ASC`
      )
      .all(riderId, now) as Array<{
      id: string;
      order_id: string;
      status: string;
      distance_meters: number;
      batched: number;
      surge_multiplier: number;
      created_at: number;
      expires_at: number;
      restaurant_id: string;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
    }>;

    return rows.map((r) => ({
      offer_id: r.id,
      order_id: r.order_id,
      restaurant_id: r.restaurant_id,
      status: r.status,
      distance_meters: r.distance_meters,
      batched: r.batched === 1,
      surge_multiplier: r.surge_multiplier,
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
      dropoff: { lat: r.dropoff_lat, lng: r.dropoff_lng },
      expires_at: new Date(r.expires_at).toISOString(),
      created_at: new Date(r.created_at).toISOString()
    }));
  }

  /**
   * Atomically accepts a dispatch offer inside BEGIN IMMEDIATE.
   * Guarantees zero double assignment and strict rider capacity enforcement.
   */
  public acceptOffer(
    riderId: string,
    offerId: string,
    actorRole: string
  ): { accepted: true; offer_id: string; order: OrderView } {
    type AcceptTxResult =
      | { outcome: 'NOT_FOUND' }
      | { outcome: 'FORBIDDEN' }
      | { outcome: 'EXPIRED'; orderId: string }
      | { outcome: 'NOT_PENDING'; status: string }
      | { outcome: 'ALREADY_ASSIGNED'; orderId: string }
      | { outcome: 'CAPACITY_EXCEEDED'; orderId: string }
      | { outcome: 'ACCEPTED'; orderRow: OrderRow; voidedOrderIds: string[] };

    const txResult = this.db.withImmediateTx((): AcceptTxResult => {
      const offer = this.db.db
        .prepare('SELECT * FROM dispatch_offers WHERE id = ?')
        .get(offerId) as OfferDbRow | undefined;

      if (!offer) return { outcome: 'NOT_FOUND' };
      if (actorRole !== 'admin' && offer.rider_id !== riderId) return { outcome: 'FORBIDDEN' };

      const now = Date.now();
      if (offer.status === 'PENDING' && now > offer.expires_at) {
        this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ?")
          .run(now, offerId);
        this.orderService.appendOrderEvent(offer.order_id, 'DISPATCH_OFFER_EXPIRED', offer.rider_id, 'system', {
          offer_id: offerId,
          detected_on: 'late_accept'
        });
        this.totalOffersExpired++;
        return { outcome: 'EXPIRED', orderId: offer.order_id };
      }

      if (offer.status !== 'PENDING') {
        return { outcome: 'NOT_PENDING', status: offer.status };
      }

      const riderCheck = this.db.db
        .prepare('SELECT id, capacity, active_orders_count FROM riders WHERE id = ?')
        .get(offer.rider_id) as RiderDbRow | undefined;

      if (!riderCheck || riderCheck.active_orders_count >= riderCheck.capacity) {
        this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?")
          .run(now, offerId);
        return { outcome: 'CAPACITY_EXCEEDED', orderId: offer.order_id };
      }

      const existingOrder = this.orderService.getOrderRowOrThrow(offer.order_id);
      if (existingOrder.status !== 'READY' || existingOrder.assigned_rider_id !== null) {
        this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ? WHERE id = ?")
          .run(now, offerId);
        return { outcome: 'ALREADY_ASSIGNED', orderId: offer.order_id };
      }

      const companion = this.db.db
        .prepare(
          "SELECT id FROM orders WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP') AND id != ? LIMIT 1"
        )
        .get(offer.rider_id, offer.order_id) as { id: string } | undefined;
      const batchedWithOrderId: string | null = companion?.id ?? null;

      const riderLoc = this.geo.getRiderLocation(offer.rider_id, now);
      const eta = computeOrderEta(
        { ...existingOrder, batched_with_order_id: batchedWithOrderId },
        riderLoc
      );

      // Atomic conditional order assignment (0 rows updated if another rider won)
      const orderUpdate = this.db.db
        .prepare(
          `UPDATE orders
           SET assigned_rider_id = ?, assigned_at = ?, batched_with_order_id = ?,
               dispatch_state = 'ASSIGNED', delay_reason = NULL,
               eta_seconds = ?, eta_updated_at = ?, updated_at = ?
           WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`
        )
        .run(offer.rider_id, now, batchedWithOrderId, eta.etaSeconds, now, now, offer.order_id);

      if (Number(orderUpdate.changes) !== 1) {
        this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ? WHERE id = ?")
          .run(now, offerId);
        return { outcome: 'ALREADY_ASSIGNED', orderId: offer.order_id };
      }

      // Atomic capacity check-and-increment
      const riderUpdate = this.db.db
        .prepare(
          `UPDATE riders
           SET active_orders_count = active_orders_count + 1, updated_at = ?
           WHERE id = ? AND active_orders_count < capacity`
        )
        .run(now, offer.rider_id);

      if (Number(riderUpdate.changes) !== 1) {
        throw new Error('RIDER_CAPACITY_INVARIANT_ABORT');
      }

      this.db.db
        .prepare("UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ?")
        .run(now, offerId);

      // Supersede any other offers on this order (defensive invariant)
      this.db.db
        .prepare(
          "UPDATE dispatch_offers SET status = 'SUPERSEDED', responded_at = ? WHERE order_id = ? AND id != ? AND status = 'PENDING'"
        )
        .run(now, offer.order_id, offerId);

      if (batchedWithOrderId) {
        this.totalBatchedAssignments++;
      }
      this.totalOffersAccepted++;

      this.orderService.appendOrderEvent(offer.order_id, 'RIDER_ASSIGNED', offer.rider_id, 'rider', {
        offer_id: offerId,
        batched_with_order_id: batchedWithOrderId
      });

      // If rider just reached full capacity, void any other PENDING offers held by this rider so those orders re-dispatch immediately
      const voidedOrderIds: string[] = [];
      const updatedRider = this.db.db
        .prepare('SELECT capacity, active_orders_count FROM riders WHERE id = ?')
        .get(offer.rider_id) as { capacity: number; active_orders_count: number };
      if (updatedRider.active_orders_count >= updatedRider.capacity) {
        const otherPending = this.db.db
          .prepare("SELECT id, order_id FROM dispatch_offers WHERE rider_id = ? AND status = 'PENDING'")
          .all(offer.rider_id) as Array<{ id: string; order_id: string }>;
        for (const p of otherPending) {
          this.db.db
            .prepare("UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?")
            .run(now, p.id);
          this.clearOfferTimer(p.id);
          voidedOrderIds.push(p.order_id);
        }
      }

      this.cycleExclusions.delete(offer.order_id);
      return {
        outcome: 'ACCEPTED',
        orderRow: this.orderService.getOrderRowOrThrow(offer.order_id),
        voidedOrderIds
      };
    });

    if (txResult.outcome === 'NOT_FOUND') {
      throw new AppError(404, 'OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
    }
    if (txResult.outcome === 'FORBIDDEN') {
      throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    }
    if (txResult.outcome === 'EXPIRED') {
      this.clearOfferTimer(offerId);
      const ex = this.cycleExclusions.get(txResult.orderId) ?? new Set<string>();
      ex.add(riderId);
      this.cycleExclusions.set(txResult.orderId, ex);
      this.enqueueOrder(txResult.orderId);
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired after timeout and moved to next rider');
    }
    if (txResult.outcome === 'NOT_PENDING') {
      throw new AppError(409, 'OFFER_NOT_ACTIVE', `Offer is already ${txResult.status}`);
    }
    if (txResult.outcome === 'ALREADY_ASSIGNED') {
      this.clearOfferTimer(offerId);
      throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment');
    }
    if (txResult.outcome === 'CAPACITY_EXCEEDED') {
      this.clearOfferTimer(offerId);
      this.enqueueOrder(txResult.orderId);
      throw new AppError(409, 'RIDER_CAPACITY_EXCEEDED', 'Rider is already at maximum active order capacity');
    }

    this.clearOfferTimer(offerId);
    for (const voidedId of txResult.voidedOrderIds) {
      this.enqueueOrder(voidedId);
    }

    this.realtime.publishOrderUpdate(
      this.orderService.buildTrackingPayload(txResult.orderRow, 'RIDER_ASSIGNED')
    );

    return {
      accepted: true,
      offer_id: offerId,
      order: this.orderService.rowToView(txResult.orderRow)
    };
  }

  public declineOffer(riderId: string, offerId: string, actorRole: string): { declined: true; offer_id: string } {
    type DeclineResult =
      | { outcome: 'NOT_FOUND' }
      | { outcome: 'FORBIDDEN' }
      | { outcome: 'NOT_PENDING'; status: string }
      | { outcome: 'DECLINED'; requeueOrderId: string };

    const txResult = this.db.withImmediateTx((): DeclineResult => {
      const offer = this.db.db
        .prepare('SELECT id, order_id, rider_id, status FROM dispatch_offers WHERE id = ?')
        .get(offerId) as { id: string; order_id: string; rider_id: string; status: string } | undefined;
      if (!offer) {
        return { outcome: 'NOT_FOUND' };
      }
      if (actorRole !== 'admin' && offer.rider_id !== riderId) {
        return { outcome: 'FORBIDDEN' };
      }
      if (offer.status !== 'PENDING') {
        return { outcome: 'NOT_PENDING', status: offer.status };
      }

      const now = Date.now();
      this.db.db
        .prepare("UPDATE dispatch_offers SET status = 'DECLINED', responded_at = ? WHERE id = ?")
        .run(now, offerId);
      this.orderService.appendOrderEvent(offer.order_id, 'DISPATCH_OFFER_DECLINED', offer.rider_id, 'rider', {
        offer_id: offerId
      });

      const ex = this.cycleExclusions.get(offer.order_id) ?? new Set<string>();
      ex.add(offer.rider_id);
      this.cycleExclusions.set(offer.order_id, ex);
      return { outcome: 'DECLINED', requeueOrderId: offer.order_id };
    });

    if (txResult.outcome === 'NOT_FOUND') throw new AppError(404, 'OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
    if (txResult.outcome === 'FORBIDDEN') throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
    if (txResult.outcome === 'NOT_PENDING') throw new AppError(409, 'OFFER_NOT_ACTIVE', `Offer is already ${txResult.status}`);

    this.clearOfferTimer(offerId);
    this.enqueueOrder(txResult.requeueOrderId);
    return { declined: true, offer_id: offerId };
  }

  public sweepExpiredOffers(now = Date.now()): number {
    const expiredIds: Array<{ id: string; order_id: string; rider_id: string }> = [];

    this.db.withImmediateTx(() => {
      const rows = this.db.db
        .prepare("SELECT id, order_id, rider_id FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= ?")
        .all(now) as Array<{ id: string; order_id: string; rider_id: string }>;

      for (const row of rows) {
        const res = this.db.db
          .prepare("UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'")
          .run(now, row.id);
        if (Number(res.changes) === 1) {
          this.orderService.appendOrderEvent(row.order_id, 'DISPATCH_OFFER_EXPIRED', row.rider_id, 'system', {
            offer_id: row.id,
            detected_on: 'timeout_sweep'
          });
          expiredIds.push(row);
          this.totalOffersExpired++;
        }
      }
    });

    for (const row of expiredIds) {
      this.clearOfferTimer(row.id);
      const ex = this.cycleExclusions.get(row.order_id) ?? new Set<string>();
      ex.add(row.rider_id);
      this.cycleExclusions.set(row.order_id, ex);
      this.enqueueOrder(row.order_id);
    }

    return expiredIds.length;
  }

  private scheduleOfferTimeout(offerId: string, delayMs: number): void {
    this.clearOfferTimer(offerId);
    const timer = setTimeout(() => {
      this.offerTimers.delete(offerId);
      this.sweepExpiredOffers();
    }, Math.max(10, delayMs + 5));
    timer.unref();
    this.offerTimers.set(offerId, timer);
  }

  private clearOfferTimer(offerId: string): void {
    const timer = this.offerTimers.get(offerId);
    if (timer) {
      clearTimeout(timer);
      this.offerTimers.delete(offerId);
    }
  }

  public getStats() {
    const pendingOffers = this.db.db
      .prepare("SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'PENDING'")
      .get() as { cnt: number };
    const readyUnassigned = this.db.db
      .prepare("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'READY' AND assigned_rider_id IS NULL")
      .get() as { cnt: number };
    const doubleAssignedCheck = this.db.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM (
           SELECT order_id FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING COUNT(*) > 1
         )`
      )
      .get() as { cnt: number };

    return {
      queue_depth: this.queue.size(),
      pending_offers: pendingOffers.cnt,
      ready_unassigned_orders: readyUnassigned.cnt,
      total_offers_created: this.totalOffersCreated,
      total_offers_accepted: this.totalOffersAccepted,
      total_offers_expired: this.totalOffersExpired,
      total_batched_assignments: this.totalBatchedAssignments,
      double_assignment_violations: doubleAssignedCheck.cnt
    };
  }
}
