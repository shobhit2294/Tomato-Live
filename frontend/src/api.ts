export interface ActorToken {
  id: string;
  token: string;
  capacity?: number;
  location?: { lat: number; lng: number };
}

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string; location: { lat: number; lng: number } }>;
  customers: Array<{ id: string; token: string; location: { lat: number; lng: number } }>;
}

export interface OrderView {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  batched_with_order_id: string | null;
  status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  payment_status: string;
  total: number;
  currency: string;
  items: Array<{ name: string; quantity: number; price: number }>;
  pickup: { lat: number; lng: number };
  dropoff: { lat: number; lng: number };
  eta_seconds: number | null;
  surge_multiplier: number;
  delay_reason: string | null;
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
  picked_up_at: string | null;
  delivered_at: string | null;
}

export interface RiderSnapshot {
  id: string;
  name: string;
  capacity: number;
  active_orders_count: number;
  status: 'ONLINE' | 'OFFLINE';
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_kmh: number | null;
  last_ping_at: string | null;
}

export interface PendingOffer {
  offer_id: string;
  order_id: string;
  rider_id: string;
  restaurant_id?: string;
  distance_meters: number;
  batched: boolean;
  surge_multiplier?: number;
  pickup?: { lat: number; lng: number };
  dropoff?: { lat: number; lng: number };
  pickup_lat?: number;
  pickup_lng?: number;
  expires_at: string;
}

export interface OpsSnapshot {
  orders: OrderView[];
  riders: RiderSnapshot[];
  restaurants: Array<{ id: string; name: string; lat: number; lng: number }>;
  pending_offers: PendingOffer[];
  location_stats: {
    tracked_riders: number;
    online_riders: number;
    offline_riders: number;
    grid_cells_active: number;
    total_pings_ingested: number;
  };
  dispatch_stats: {
    queue_depth: number;
    pending_offers: number;
    ready_unassigned_orders: number;
    total_offers_created: number;
    total_offers_accepted: number;
    total_offers_expired: number;
    total_batched_assignments: number;
    double_assignment_violations: number;
  };
  delays: {
    active_orders_evaluated: number;
    breakdown: Record<string, number>;
    delayed_orders: Array<{
      order_id: string;
      delay_reason: string;
      evidence: string;
      elapsed_in_stage_seconds: number;
    }>;
  };
}

export interface SupportAskResponse {
  answer: string;
  order_id: string | null;
  status: string | null;
  eta_seconds: number | null;
  delay_reason: string | null;
  grounded: boolean;
  tool_calls: Array<{ tool: string; args: Record<string, unknown>; result: unknown }>;
}

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {})
    }
  });

  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const code = data?.error?.code ?? `HTTP_${res.status}`;
    const msg = data?.error?.message ?? res.statusText;
    throw new ApiClientError(res.status, code, msg);
  }
  return data as T;
}

export const api = {
  spawnActors(body: {
    riders: number;
    restaurants: number;
    customers: number;
    near: { lat: number; lng: number };
    rider_capacity?: number;
  }) {
    return request<EvalActorsResponse>('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  },

  getOpsSnapshot() {
    return request<OpsSnapshot>('/api/ops/snapshot');
  },

  createOrder(
    token: string,
    idempotencyKey: string,
    body: {
      restaurant_id: string;
      items: Array<{ name: string; quantity: number; price: number }>;
      dropoff?: { lat: number; lng: number };
    }
  ) {
    return request<OrderView>('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify(body)
    });
  },

  getOrder(token: string, orderId: string) {
    return request<OrderView>(`/api/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
  },

  updateOrderStatus(token: string, orderId: string, status: string, reason?: string) {
    return request<OrderView>(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ status, ...(reason ? { reason } : {}) })
    });
  },

  demoPay(orderId: string, amount: number) {
    return request<{ received: boolean; idempotent: boolean; order: OrderView }>('/api/eval/demo-pay', {
      method: 'POST',
      body: JSON.stringify({ order_id: orderId, amount })
    });
  },

  testForgedWebhook(orderId: string, amount: number) {
    return request('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
      body: JSON.stringify({
        id: `evt_forged_${Date.now()}`,
        type: 'payment.succeeded',
        data: { order_id: orderId, amount }
      })
    });
  },

  pingRiderLocation(token: string, riderId: string, lat: number, lng: number, speed_kmh?: number) {
    return request(`/api/riders/${riderId}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ lat, lng, ...(speed_kmh ? { speed_kmh } : {}) })
    });
  },

  getRiderOffers(token: string, riderId: string) {
    return request<{ offers: PendingOffer[] }>(`/api/riders/${riderId}/offers`, {
      headers: { Authorization: `Bearer ${token}` }
    });
  },

  acceptOffer(token: string, riderId: string, offerId: string) {
    return request<{ accepted: boolean; offer_id: string; order: OrderView }>(
      `/api/riders/${riderId}/offers/${offerId}/accept`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      }
    );
  },

  declineOffer(token: string, riderId: string, offerId: string) {
    return request<{ declined: boolean; offer_id: string }>(
      `/api/riders/${riderId}/offers/${offerId}/decline`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      }
    );
  },

  askSupport(token: string, orderId: string | undefined, question: string) {
    return request<SupportAskResponse>('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...(orderId ? { order_id: orderId } : {}), question })
    });
  }
};
