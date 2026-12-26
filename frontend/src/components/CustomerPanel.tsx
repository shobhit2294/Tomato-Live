import { useEffect, useState } from 'react';
import { CreditCard, Radio, RefreshCw, ShieldAlert, ShoppingBag } from 'lucide-react';
import { api, ApiClientError, type ActorToken, type OrderView } from '../api';

interface CustomerPanelProps {
  customers: ActorToken[];
  restaurants: ActorToken[];
  orders: OrderView[];
  selectedOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
  onError: (msg: string) => void;
  onSuccess: (msg: string) => void;
  onRefresh: () => void;
}

interface TrackingEvent {
  type: string;
  status: string;
  eta_seconds: number | null;
  assigned_rider_id: string | null;
  rider_location: { lat: number; lng: number; speed_kmh: number | null } | null;
  timestamp: string;
}

export function CustomerPanel({
  customers,
  restaurants,
  orders,
  selectedOrderId,
  onSelectOrder,
  onError,
  onSuccess,
  onRefresh
}: CustomerPanelProps) {
  const [customerId, setCustomerId] = useState<string>('');
  const [restaurantId, setRestaurantId] = useState<string>('');
  const [itemName, setItemName] = useState('Butter Paneer Bowl');
  const [itemPrice, setItemPrice] = useState(280);
  const [itemQty, setItemQty] = useState(1);
  const [idemKey, setIdemKey] = useState(() => `idem_${Date.now()}`);
  const [trackingEvents, setTrackingEvents] = useState<TrackingEvent[]>([]);
  const [sseActive, setSseActive] = useState(false);

  useEffect(() => {
    if (!customerId && customers.length > 0) setCustomerId(customers[0].id);
  }, [customers, customerId]);

  useEffect(() => {
    if (!restaurantId && restaurants.length > 0) setRestaurantId(restaurants[0].id);
  }, [restaurants, restaurantId]);

  const activeCustomer = customers.find((c) => c.id === customerId) ?? customers[0];
  const activeOrder = orders.find((o) => o.id === selectedOrderId) ?? orders[0] ?? null;

  // Subscribe to SSE GET /api/orders/:id/track whenever activeOrder changes
  useEffect(() => {
    if (!activeOrder) {
      setTrackingEvents([]);
      setSseActive(false);
      return;
    }

    const tokenOwner =
      customers.find((c) => c.id === activeOrder.customer_id)?.token ?? activeCustomer?.token;
    if (!tokenOwner) return;

    const es = new EventSource(
      `/api/orders/${encodeURIComponent(activeOrder.id)}/track?token=${encodeURIComponent(tokenOwner)}`
    );
    setSseActive(true);
    setTrackingEvents([]);

    es.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data) as TrackingEvent;
        setTrackingEvents((prev) => [parsed, ...prev].slice(0, 12));
      } catch {
        // Ignore parse failures
      }
    };
    es.onerror = () => {
      setSseActive(false);
    };

    return () => {
      es.close();
      setSseActive(false);
    };
  }, [activeOrder?.id, activeOrder?.customer_id, customers, activeCustomer?.token]);

  const handlePlaceOrder = async (reuseSameKey: boolean) => {
    if (!activeCustomer || !restaurantId) {
      onError('Spawn Demo City first so customers and restaurants exist.');
      return;
    }
    const keyToSend = reuseSameKey ? idemKey : `idem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    if (!reuseSameKey) setIdemKey(keyToSend);

    try {
      const created = await api.createOrder(activeCustomer.token, keyToSend, {
        restaurant_id: restaurantId,
        items: [{ name: itemName, quantity: itemQty, price: itemPrice }],
        dropoff: activeCustomer.location
      });
      onSelectOrder(created.id);
      onSuccess(
        reuseSameKey
          ? `Idempotent replay returned existing order ${created.id} (status ${created.status})`
          : `Placed order ${created.id} (total ₹${created.total}) — status PLACED`
      );
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  const handlePay = async (order: OrderView) => {
    try {
      const res = await api.demoPay(order.id, order.total);
      onSuccess(`Signed payment webhook processed (${res.order.status}) for ${order.id}`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  const handleTestForgedWebhook = async (order: OrderView) => {
    try {
      await api.testForgedWebhook(order.id, order.total);
    } catch (err) {
      if (err instanceof ApiClientError) {
        onSuccess(`Security check passed — forged webhook rejected (${err.status} ${err.code})`);
        return;
      }
      onError(String(err));
    }
  };

  const handleCancel = async (order: OrderView) => {
    const token =
      customers.find((c) => c.id === order.customer_id)?.token ?? activeCustomer?.token;
    if (!token) return;
    try {
      await api.updateOrderStatus(token, order.id, 'CANCELLED', 'Cancelled in Customer Console');
      onSuccess(`Order ${order.id} cancelled cleanly`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  const latestLive = trackingEvents[0];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="subcard">
        <div className="row">
          <strong>
            <ShoppingBag size={14} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            Place Order (Idempotent)
          </strong>
          <span className="mono muted">Key: {idemKey}</span>
        </div>

        <div className="row">
          <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} style={{ flex: 1 }}>
            {customers.length === 0 && <option value="">No customers spawned</option>}
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.id}
              </option>
            ))}
          </select>
          <select value={restaurantId} onChange={(e) => setRestaurantId(e.target.value)} style={{ flex: 1 }}>
            {restaurants.length === 0 && <option value="">No restaurants spawned</option>}
            {restaurants.map((r) => (
              <option key={r.id} value={r.id}>
                {r.id}
              </option>
            ))}
          </select>
        </div>

        <div className="row">
          <input value={itemName} onChange={(e) => setItemName(e.target.value)} style={{ flex: 2 }} />
          <input
            type="number"
            min={1}
            value={itemQty}
            onChange={(e) => setItemQty(Math.max(1, Number(e.target.value)))}
            style={{ width: 70 }}
          />
          <input
            type="number"
            min={10}
            value={itemPrice}
            onChange={(e) => setItemPrice(Math.max(1, Number(e.target.value)))}
            style={{ width: 90 }}
          />
        </div>

        <div className="row">
          <button className="primary" onClick={() => handlePlaceOrder(false)}>
            Place New Order
          </button>
          <button onClick={() => handlePlaceOrder(true)} title="Re-sends the exact same Idempotency-Key">
            <RefreshCw size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Replay Same Idempotency-Key
          </button>
        </div>
      </div>

      {activeOrder && (
        <div className="subcard">
          <div className="row">
            <div>
              <span className="mono">{activeOrder.id}</span>{' '}
              <span className={`badge ${activeOrder.status}`}>{activeOrder.status}</span>
            </div>
            <span className="muted">
              ₹{activeOrder.total} · Payment: <strong>{activeOrder.payment_status}</strong>
            </span>
          </div>

          <div className="row">
            {activeOrder.status === 'PLACED' && (
              <>
                <button className="success" onClick={() => handlePay(activeOrder)}>
                  <CreditCard size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Pay via Signed Webhook
                </button>
                <button className="warning" onClick={() => handleTestForgedWebhook(activeOrder)}>
                  <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Test Forged Webhook
                </button>
              </>
            )}
            {activeOrder.status !== 'DELIVERED' && activeOrder.status !== 'CANCELLED' && (
              <button onClick={() => handleCancel(activeOrder)}>Cancel Order</button>
            )}
          </div>

          <div className="row" style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
            <span>
              <Radio size={13} color={sseActive ? '#10b981' : '#94a3b8'} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Live SSE Track: <strong>{latestLive?.status ?? activeOrder.status}</strong>
            </span>
            <span className="mono">
              ETA:{' '}
              {(latestLive?.eta_seconds ?? activeOrder.eta_seconds) !== null
                ? `${latestLive?.eta_seconds ?? activeOrder.eta_seconds}s`
                : 'N/A'}
            </span>
          </div>

          {trackingEvents.length > 0 && (
            <div className="code-box" style={{ maxHeight: 130 }}>
              {trackingEvents
                .map(
                  (ev) =>
                    `[${new Date(ev.timestamp).toLocaleTimeString()}] ${ev.type} | status=${ev.status} | eta=${ev.eta_seconds ?? '-'}s${
                      ev.rider_location ? ` | rider=(${ev.rider_location.lat.toFixed(4)}, ${ev.rider_location.lng.toFixed(4)})` : ''
                    }`
                )
                .join('\n')}
            </div>
          )}
        </div>
      )}

      <div className="card-list" style={{ maxHeight: 180 }}>
        {orders.slice(0, 12).map((o) => (
          <div
            key={o.id}
            className="subcard"
            style={{
              cursor: 'pointer',
              borderColor: o.id === activeOrder?.id ? '#38bdf8' : undefined,
              padding: '8px 10px'
            }}
            onClick={() => onSelectOrder(o.id)}
          >
            <div className="row">
              <span className="mono">{o.id}</span>
              <span className={`badge ${o.status}`}>{o.status}</span>
            </div>
            <div className="row muted">
              <span>Rider: {o.assigned_rider_id ?? 'unassigned'}</span>
              <span>
                {o.batched_with_order_id ? `Batched w/ ${o.batched_with_order_id.slice(0, 10)} · ` : ''}
                Surge {o.surge_multiplier}x
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
