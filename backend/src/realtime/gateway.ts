import type { Response } from 'express';
import type { WebSocket } from 'ws';
import { haversineMeters, type RiderLocationEntry } from '../geo/locationStore.js';

export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

export interface EtaOrderInput {
  id: string;
  status: OrderStatus;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  batched_with_order_id?: string | null;
}

export interface TrackingPayload {
  type: string;
  order_id: string;
  status: OrderStatus;
  payment_status?: string;
  assigned_rider_id: string | null;
  eta_seconds: number | null;
  rider_location: {
    lat: number;
    lng: number;
    heading: number | null;
    speed_kmh: number | null;
    updated_at: string;
  } | null;
  distance_remaining_meters: number | null;
  timestamp: string;
  [key: string]: unknown;
}

const ROAD_WINDING_FACTOR = 1.35;
const DEFAULT_SPEED_KMH = 24;

/**
 * Estimates remaining delivery time in seconds from live rider position, speed,
 * order lifecycle phase, and batched-stop overhead.
 */
export function computeOrderEta(
  order: EtaOrderInput,
  riderLoc: RiderLocationEntry | null
): { etaSeconds: number | null; distanceRemainingMeters: number | null } {
  if (order.status === 'CANCELLED') {
    return { etaSeconds: null, distanceRemainingMeters: null };
  }
  if (order.status === 'DELIVERED') {
    return { etaSeconds: 0, distanceRemainingMeters: 0 };
  }

  const speedKmh = Math.min(Math.max(riderLoc?.speedKmh ?? DEFAULT_SPEED_KMH, 10), 45);
  const speedMetersPerSec = (speedKmh * 1000) / 3600;
  const pickupToDropoffM =
    haversineMeters(order.pickup_lat, order.pickup_lng, order.dropoff_lat, order.dropoff_lng) * ROAD_WINDING_FACTOR;
  const batchBufferSec = order.batched_with_order_id ? 180 : 0;

  if (order.status === 'PICKED_UP') {
    const remainingM = riderLoc
      ? haversineMeters(riderLoc.lat, riderLoc.lng, order.dropoff_lat, order.dropoff_lng) * ROAD_WINDING_FACTOR
      : pickupToDropoffM;
    const travelSec = Math.round(remainingM / speedMetersPerSec);
    return {
      etaSeconds: Math.max(30, travelSec + batchBufferSec),
      distanceRemainingMeters: Math.round(remainingM)
    };
  }

  if (order.status === 'READY' && riderLoc) {
    const toPickupM =
      haversineMeters(riderLoc.lat, riderLoc.lng, order.pickup_lat, order.pickup_lng) * ROAD_WINDING_FACTOR;
    const totalM = toPickupM + pickupToDropoffM;
    const handoffBufferSec = 90;
    const travelSec = Math.round(totalM / speedMetersPerSec) + handoffBufferSec + batchBufferSec;
    return {
      etaSeconds: Math.max(60, travelSec),
      distanceRemainingMeters: Math.round(totalM)
    };
  }

  // PLACED, ACCEPTED, or READY awaiting rider assignment
  const prepBufferSec = order.status === 'PLACED' ? 420 : order.status === 'ACCEPTED' ? 300 : 180;
  const transitSec = Math.round(pickupToDropoffM / speedMetersPerSec);
  return {
    etaSeconds: prepBufferSec + transitSec,
    distanceRemainingMeters: Math.round(pickupToDropoffM)
  };
}

/**
 * Realtime gateway broadcasting SSE (/api/orders/:id/track & /api/ops/stream)
 * and WebSocket tracking updates.
 */
export class RealtimeGateway {
  private readonly sseSubscribers = new Map<string, Set<Response>>();
  private readonly wsSubscribers = new Map<string, Set<WebSocket>>();
  private readonly opsSubscribers = new Set<Response>();
  private eventSeq = 1;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  public startHeartbeat(intervalMs = 15_000): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      for (const clients of this.sseSubscribers.values()) {
        for (const res of clients) {
          if (!res.writableEnded) {
            res.write(': heartbeat\n\n');
          }
        }
      }
      for (const res of this.opsSubscribers) {
        if (!res.writableEnded) {
          res.write(': heartbeat\n\n');
        }
      }
    }, intervalMs);
    this.heartbeatTimer.unref();
  }

  public stop(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const clients of this.sseSubscribers.values()) {
      for (const res of clients) {
        if (!res.writableEnded) res.end();
      }
    }
    this.sseSubscribers.clear();
    for (const clients of this.wsSubscribers.values()) {
      for (const ws of clients) {
        ws.close();
      }
    }
    this.wsSubscribers.clear();
    for (const res of this.opsSubscribers) {
      if (!res.writableEnded) res.end();
    }
    this.opsSubscribers.clear();
  }

  public subscribeSse(orderId: string, res: Response, initialPayload: TrackingPayload): void {
    let set = this.sseSubscribers.get(orderId);
    if (!set) {
      set = new Set<Response>();
      this.sseSubscribers.set(orderId, set);
    }
    set.add(res);
    this.writeSseFrame(res, initialPayload);

    res.on('close', () => {
      const current = this.sseSubscribers.get(orderId);
      if (!current) return;
      current.delete(res);
      if (current.size === 0) {
        this.sseSubscribers.delete(orderId);
      }
    });
  }

  public subscribeWs(orderId: string, ws: WebSocket, initialPayload: TrackingPayload): void {
    let set = this.wsSubscribers.get(orderId);
    if (!set) {
      set = new Set<WebSocket>();
      this.wsSubscribers.set(orderId, set);
    }
    set.add(ws);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(initialPayload));
    }

    ws.on('close', () => {
      const current = this.wsSubscribers.get(orderId);
      if (!current) return;
      current.delete(ws);
      if (current.size === 0) {
        this.wsSubscribers.delete(orderId);
      }
    });
  }

  public subscribeOps(res: Response, initialSnapshot: unknown): void {
    this.opsSubscribers.add(res);
    this.writeSseFrame(res, { type: 'OPS_SNAPSHOT', ...((initialSnapshot as object) ?? {}) });
    res.on('close', () => {
      this.opsSubscribers.delete(res);
    });
  }

  public publishOrderUpdate(payload: TrackingPayload): void {
    const sseSet = this.sseSubscribers.get(payload.order_id);
    if (sseSet) {
      for (const res of sseSet) {
        if (!res.writableEnded) {
          this.writeSseFrame(res, payload);
        }
      }
    }

    const wsSet = this.wsSubscribers.get(payload.order_id);
    if (wsSet) {
      const serialized = JSON.stringify(payload);
      for (const ws of wsSet) {
        if (ws.readyState === ws.OPEN) {
          ws.send(serialized);
        }
      }
    }

    this.publishOpsEvent({
      type: payload.type,
      order_id: payload.order_id,
      status: payload.status,
      assigned_rider_id: payload.assigned_rider_id,
      eta_seconds: payload.eta_seconds,
      rider_location: payload.rider_location,
      timestamp: payload.timestamp
    });
  }

  public publishOpsEvent(event: Record<string, unknown>): void {
    if (this.opsSubscribers.size === 0) return;
    for (const res of this.opsSubscribers) {
      if (!res.writableEnded) {
        this.writeSseFrame(res, event);
      }
    }
  }

  private writeSseFrame(res: Response, data: unknown): void {
    const seq = this.eventSeq++;
    // Unnamed SSE messages ensure EventSource.onmessage and fetch line-parsers both receive every event.
    res.write(`id: ${seq}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  public getStats() {
    let orderSseCount = 0;
    for (const set of this.sseSubscribers.values()) orderSseCount += set.size;
    let orderWsCount = 0;
    for (const set of this.wsSubscribers.values()) orderWsCount += set.size;
    return {
      order_sse_clients: orderSseCount,
      order_ws_clients: orderWsCount,
      ops_sse_clients: this.opsSubscribers.size
    };
  }
}
