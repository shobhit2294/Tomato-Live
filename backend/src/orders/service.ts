import crypto from 'node:crypto';
import type { AuthPayload } from '../auth/jwt.js';
import type { TomatoDatabase } from '../db/database.js';
import { haversineMeters, type GeoLocationStore } from '../geo/locationStore.js';
import { AppError } from '../middleware/errorHandler.js';
import {
  computeOrderEta,
  type OrderStatus,
  type RealtimeGateway,
  type TrackingPayload
} from '../realtime/gateway.js';
import { assertLegalOrderTransition, type OrderStateRecord } from './stateMachine.js';

export interface OrderItemInput {
  item_id?: string;
  name: string;
  quantity: number;
  price: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItemInput[];
  totalOverride?: number;
  pickup?: { lat: number; lng: number };
  dropoff?: { lat: number; lng: number };
  currency?: string;
}

export interface OrderRow extends OrderStateRecord {
  batched_with_order_id: string | null;
  total: number;
  currency: string;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_seconds: number | null;
  eta_updated_at: number | null;
  surge_multiplier: number;
  delay_reason: string | null;
  cancel_reason: string | null;
  dispatch_state: string;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  updated_at: number;
}

export interface OrderView {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  batched_with_order_id: string | null;
  status: OrderStatus;
  payment_status: string;
  total: number;
  currency: string;
  items: OrderItemInput[];
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  eta_seconds: number | null;
  eta_updated_at: string | null;
  surge_multiplier: number;
  delay_reason: string | null;
  cancel_reason: string | null;
  dispatch_state: string;
  rider_location: {
    lat: number;
    lng: number;
    heading: number | null;
    speed_kmh: number | null;
    status: 'ONLINE' | 'OFFLINE';
    updated_at: string;
  } | null;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  updated_at: string;
}

function isoOrNull(ms: number | null): string | null {
  return ms !== null && ms !== undefined ? new Date(ms).toISOString() : null;
}

export class OrderService {
  private onOrderReadyCallback?: (orderId: string) => void;
  private onRiderFreedCallback?: (riderId: string) => void;
  private onOfferCancelCallback?: (offerId: string) => void;

  constructor(
    private readonly db: TomatoDatabase,
    private readonly geo: GeoLocationStore,
    private readonly realtime: RealtimeGateway
  ) {}

  public setDispatchHooks(hooks: {
    onOrderReady: (orderId: string) => void;
    onRiderFreed: (riderId: string) => void;
    onOfferCancel: (offerId: string) => void;
  }): void {
    this.onOrderReadyCallback = hooks.onOrderReady;
    this.onRiderFreedCallback = hooks.onRiderFreed;
    this.onOfferCancelCallback = hooks.onOfferCancel;
  }

  public computeZoneSurgeMultiplier(lat: number, lng: number): number {
    const activeOrders = this.db.db
      .prepare(
        `SELECT pickup_lat, pickup_lng FROM orders
         WHERE status IN ('ACCEPTED', 'READY') AND assigned_rider_id IS NULL`
      )
      .all() as Array<{ pickup_lat: number; pickup_lng: number }>;

    let nearbyDemand = 0;
    for (const row of activeOrders) {
      if (haversineMeters(lat, lng, row.pickup_lat, row.pickup_lng) <= 5000) {
        nearbyDemand++;
      }
    }
    const nearbyRiders = this.geo.findNearestWithinRadius(lat, lng, 5000);
    let freeSupply = 0;
    if (nearbyRiders.length > 0) {
      const riderRows = this.db.db
        .prepare(`SELECT id, capacity, active_orders_count FROM riders`)
        .all() as Array<{ id: string; capacity: number; active_orders_count: number }>;
      const freeIds = new Set(
        riderRows.filter((r) => r.active_orders_count < r.capacity).map((r) => r.id)
      );
      for (const m of nearbyRiders) {
        if (freeIds.has(m.riderId)) freeSupply++;
      }
    }

    if (nearbyDemand === 0) return 1.0;
    const ratio = nearbyDemand / Math.max(freeSupply, 1);
    if (ratio <= 1.2) return 1.0;
    if (ratio <= 2.0) return 1.25;
    if (ratio <= 3.5) return 1.5;
    return 1.8;
  }

  public createOrder(
    actor: AuthPayload,
    input: CreateOrderInput,
    idempotencyKey?: string
  ): { order: OrderView; idempotentReplay: boolean } {
    if (actor.role !== 'customer' && actor.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'Only customers or admins can place orders');
    }

    const customer = this.db.db
      .prepare('SELECT id, default_lat, default_lng FROM users WHERE id = ?')
      .get(actor.sub) as { id: string; default_lat: number | null; default_lng: number | null } | undefined;

    if (!customer) {
      throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Customer account does not exist');
    }

    const restaurant = this.db.db
      .prepare("SELECT id, default_lat, default_lng FROM users WHERE id = ? AND role = 'restaurant'")
      .get(input.restaurant_id) as
      | { id: string; default_lat: number | null; default_lng: number | null }
      | undefined;

    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant '${input.restaurant_id}' not found`);
    }

    const pickup = input.pickup ?? {
      lat: restaurant.default_lat ?? 12.9716,
      lng: restaurant.default_lng ?? 77.5946
    };
    const dropoff = input.dropoff ?? {
      lat: customer.default_lat ?? pickup.lat + 0.012,
      lng: customer.default_lng ?? pickup.lng + 0.012
    };

    const computedItemsTotal = input.items.reduce((sum, item) => sum + item.quantity * item.price, 0);
    const total = Number((input.totalOverride ?? computedItemsTotal).toFixed(2));
    if (!Number.isFinite(total) || total <= 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Order total must be positive');
    }

    const canonicalRequest = JSON.stringify({
      restaurant_id: input.restaurant_id,
      items: input.items,
      total,
      pickup,
      dropoff,
      currency: input.currency ?? 'INR'
    });
    const requestHash = crypto.createHash('sha256').update(canonicalRequest).digest('hex');

    const result = this.db.withImmediateTx(() => {
      if (idempotencyKey) {
        const existingKey = this.db.db
          .prepare('SELECT request_hash, order_id FROM idempotency_keys WHERE actor_id = ? AND idempotency_key = ?')
          .get(actor.sub, idempotencyKey) as { request_hash: string; order_id: string } | undefined;

        if (existingKey) {
          if (existingKey.request_hash !== requestHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key was already used with a different request payload'
            );
          }
          const existingRow = this.getOrderRowOrThrow(existingKey.order_id);
          return { orderRow: existingRow, idempotentReplay: true };
        }
      }

      const now = Date.now();
      const orderId = `ord_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const surgeMultiplier = this.computeZoneSurgeMultiplier(pickup.lat, pickup.lng);
      const initialEta = computeOrderEta(
        {
          id: orderId,
          status: 'PLACED',
          pickup_lat: pickup.lat,
          pickup_lng: pickup.lng,
          dropoff_lat: dropoff.lat,
          dropoff_lng: dropoff.lng
        },
        null
      );

      this.db.db
        .prepare(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, status, payment_status, total, currency,
            items_json, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
            eta_seconds, eta_updated_at, surge_multiplier, dispatch_state,
            placed_at, updated_at
          ) VALUES (?, ?, ?, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'IDLE', ?, ?)`
        )
        .run(
          orderId,
          actor.sub,
          input.restaurant_id,
          total,
          input.currency ?? 'INR',
          JSON.stringify(input.items),
          pickup.lat,
          pickup.lng,
          dropoff.lat,
          dropoff.lng,
          initialEta.etaSeconds,
          now,
          surgeMultiplier,
          now,
          now
        );

      if (idempotencyKey) {
        this.db.db
          .prepare(
            `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash, order_id, created_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .run(actor.sub, idempotencyKey, requestHash, orderId, now);
      }

      this.appendOrderEvent(orderId, 'ORDER_PLACED', actor.sub, actor.role, {
        total,
        surge_multiplier: surgeMultiplier
      });

      return { orderRow: this.getOrderRowOrThrow(orderId), idempotentReplay: false };
    });

    const view = this.rowToView(result.orderRow);
    if (!result.idempotentReplay) {
      this.realtime.publishOrderUpdate(this.buildTrackingPayload(result.orderRow, 'ORDER_PLACED'));
    }
    return { order: view, idempotentReplay: result.idempotentReplay };
  }

  public getOrder(orderId: string, actor: AuthPayload): OrderView {
    const row = this.getOrderRowOrThrow(orderId);
    this.assertCanReadOrder(row, actor);
    return this.rowToView(row);
  }

  public assertCanReadOrder(row: OrderRow, actor: AuthPayload): void {
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && row.customer_id === actor.sub) return;
    if (actor.role === 'restaurant' && row.restaurant_id === actor.sub) return;
    if (actor.role === 'rider' && row.assigned_rider_id === actor.sub) return;
    // Allow assigned/offered rider to inspect order if they currently hold a pending offer
    if (actor.role === 'rider') {
      const offer = this.db.db
        .prepare("SELECT id FROM dispatch_offers WHERE order_id = ? AND rider_id = ? AND status = 'PENDING'")
        .get(row.id, actor.sub);
      if (offer) return;
    }
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  public transitionStatus(
    orderId: string,
    targetStatus: OrderStatus,
    actor: AuthPayload,
    reason?: string
  ): OrderView {
    let freedRiderId: string | null = null;
    let shouldEnqueueDispatch = false;
    const cancelledOfferIds: string[] = [];

    const updatedRow = this.db.withImmediateTx(() => {
      const order = this.getOrderRowOrThrow(orderId);
      const check = assertLegalOrderTransition(order, targetStatus, actor.role, actor.sub);
      if (check.noOp) {
        return order;
      }

      const now = Date.now();
      const riderLoc = order.assigned_rider_id
        ? this.geo.getRiderLocation(order.assigned_rider_id, now)
        : null;
      const eta = computeOrderEta({ ...order, status: targetStatus }, riderLoc);

      if (targetStatus === 'ACCEPTED') {
        this.db.db
          .prepare(
            `UPDATE orders
             SET status = 'ACCEPTED', accepted_at = COALESCE(accepted_at, ?), eta_seconds = ?, eta_updated_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(now, eta.etaSeconds, now, now, orderId);
      } else if (targetStatus === 'READY') {
        this.db.db
          .prepare(
            `UPDATE orders
             SET status = 'READY', ready_at = ?, dispatch_state = 'QUEUED', eta_seconds = ?, eta_updated_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(now, eta.etaSeconds, now, now, orderId);
        shouldEnqueueDispatch = true;
      } else if (targetStatus === 'PICKED_UP') {
        this.db.db
          .prepare(
            `UPDATE orders
             SET status = 'PICKED_UP', picked_up_at = ?, eta_seconds = ?, eta_updated_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(now, eta.etaSeconds, now, now, orderId);
      } else if (targetStatus === 'DELIVERED') {
        this.db.db
          .prepare(
            `UPDATE orders
             SET status = 'DELIVERED', delivered_at = ?, dispatch_state = 'COMPLETED', eta_seconds = 0, eta_updated_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(now, now, now, orderId);
        if (order.assigned_rider_id) {
          this.db.db
            .prepare(
              `UPDATE riders
               SET active_orders_count = MAX(0, active_orders_count - 1), updated_at = ?
               WHERE id = ?`
            )
            .run(now, order.assigned_rider_id);
          freedRiderId = order.assigned_rider_id;
        }
      } else if (targetStatus === 'CANCELLED') {
        const pendingOffers = this.db.db
          .prepare("SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING'")
          .all(orderId) as Array<{ id: string }>;
        for (const o of pendingOffers) {
          cancelledOfferIds.push(o.id);
        }
        this.db.db
          .prepare(
            `UPDATE dispatch_offers
             SET status = 'CANCELLED', responded_at = ?
             WHERE order_id = ? AND status = 'PENDING'`
          )
          .run(now, orderId);

        if (order.assigned_rider_id) {
          this.db.db
            .prepare(
              `UPDATE riders
               SET active_orders_count = MAX(0, active_orders_count - 1), updated_at = ?
               WHERE id = ?`
            )
            .run(now, order.assigned_rider_id);
          freedRiderId = order.assigned_rider_id;
        }

        this.db.db
          .prepare(
            `UPDATE orders
             SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?, dispatch_state = 'CANCELLED',
                 delay_reason = 'ORDER_CANCELLED', eta_seconds = NULL, eta_updated_at = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(now, reason ?? 'Cancelled by actor', now, now, orderId);
      }

      this.appendOrderEvent(orderId, `ORDER_${targetStatus}`, actor.sub, actor.role, {
        previous_status: order.status,
        new_status: targetStatus,
        ...(reason ? { reason } : {})
      });

      return this.getOrderRowOrThrow(orderId);
    });

    for (const offerId of cancelledOfferIds) {
      this.onOfferCancelCallback?.(offerId);
    }

    this.realtime.publishOrderUpdate(this.buildTrackingPayload(updatedRow, `ORDER_${targetStatus}`));

    if (shouldEnqueueDispatch) {
      this.onOrderReadyCallback?.(updatedRow.id);
    }
    if (freedRiderId) {
      this.onRiderFreedCallback?.(freedRiderId);
    }

    return this.rowToView(updatedRow);
  }

  public getOrderRowOrThrow(orderId: string): OrderRow {
    const row = this.db.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
    if (!row) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }
    return row;
  }

  public buildTrackingPayload(row: OrderRow, eventType: string): TrackingPayload {
    const now = Date.now();
    const riderLoc = row.assigned_rider_id ? this.geo.getRiderLocation(row.assigned_rider_id, now) : null;
    const eta = computeOrderEta(row, riderLoc);

    return {
      type: eventType,
      order_id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      assigned_rider_id: row.assigned_rider_id,
      eta_seconds: eta.etaSeconds,
      distance_remaining_meters: eta.distanceRemainingMeters,
      rider_location: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            heading: riderLoc.heading,
            speed_kmh: riderLoc.speedKmh,
            updated_at: new Date(riderLoc.lastPingAt).toISOString()
          }
        : null,
      timestamp: new Date(now).toISOString()
    };
  }

  public rowToView(row: OrderRow): OrderView {
    const now = Date.now();
    const riderLoc = row.assigned_rider_id ? this.geo.getRiderLocation(row.assigned_rider_id, now) : null;
    const liveEta = computeOrderEta(row, riderLoc);
    let items: OrderItemInput[] = [];
    try {
      items = JSON.parse(row.items_json) as OrderItemInput[];
    } catch {
      items = [];
    }

    return {
      id: row.id,
      customer_id: row.customer_id,
      restaurant_id: row.restaurant_id,
      assigned_rider_id: row.assigned_rider_id,
      batched_with_order_id: row.batched_with_order_id,
      status: row.status,
      payment_status: row.payment_status,
      total: row.total,
      currency: row.currency,
      items,
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
      dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng },
      eta_seconds: liveEta.etaSeconds ?? row.eta_seconds,
      eta_updated_at: isoOrNull(row.eta_updated_at),
      surge_multiplier: row.surge_multiplier,
      delay_reason: row.delay_reason,
      cancel_reason: row.cancel_reason,
      dispatch_state: row.dispatch_state,
      rider_location: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            heading: riderLoc.heading,
            speed_kmh: riderLoc.speedKmh,
            status: riderLoc.status,
            updated_at: new Date(riderLoc.lastPingAt).toISOString()
          }
        : null,
      placed_at: new Date(row.placed_at).toISOString(),
      accepted_at: isoOrNull(row.accepted_at),
      ready_at: isoOrNull(row.ready_at),
      assigned_at: isoOrNull(row.assigned_at),
      picked_up_at: isoOrNull(row.picked_up_at),
      delivered_at: isoOrNull(row.delivered_at),
      cancelled_at: isoOrNull(row.cancelled_at),
      updated_at: new Date(row.updated_at).toISOString()
    };
  }

  public appendOrderEvent(
    orderId: string,
    eventType: string,
    actorId: string | null,
    actorRole: string | null,
    payload: Record<string, unknown>
  ): void {
    this.db.db
      .prepare(
        `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(orderId, eventType, actorId, actorRole, JSON.stringify(payload), Date.now());
  }
}
