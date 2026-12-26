import { ChefHat, CheckCircle2, Flame } from 'lucide-react';
import { api, ApiClientError, type ActorToken, type OrderView } from '../api';

interface RestaurantPanelProps {
  restaurants: ActorToken[];
  orders: OrderView[];
  onError: (msg: string) => void;
  onSuccess: (msg: string) => void;
  onRefresh: () => void;
}

export function RestaurantPanel({
  restaurants,
  orders,
  onError,
  onSuccess,
  onRefresh
}: RestaurantPanelProps) {
  const restaurantTokenMap = new Map(restaurants.map((r) => [r.id, r.token]));

  const kitchenOrders = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');

  const markStatus = async (order: OrderView, status: string) => {
    const token = restaurantTokenMap.get(order.restaurant_id);
    if (!token) {
      onError('No restaurant session token for this order. Spawn Demo City first.');
      return;
    }
    try {
      await api.updateOrderStatus(token, order.id, status);
      onSuccess(`Order ${order.id} -> ${status} (async dispatch notified)`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="row">
        <strong>
          <ChefHat size={15} style={{ verticalAlign: 'middle', marginRight: 5 }} />
          Kitchen Prep Queue ({kitchenOrders.length})
        </strong>
        <span className="muted">Marking READY pushes onto async dispatch queue</span>
      </div>

      <div className="card-list">
        {kitchenOrders.length === 0 && (
          <div className="subcard muted">No active kitchen orders. Place & pay for an order in the Customer tab!</div>
        )}
        {kitchenOrders.map((o) => (
          <div key={o.id} className="subcard">
            <div className="row">
              <div>
                <span className="mono">{o.id}</span>{' '}
                <span className={`badge ${o.status}`}>{o.status}</span>
              </div>
              <span className="muted">
                {o.restaurant_id} · ₹{o.total}
              </span>
            </div>
            <div className="row muted">
              <span>Payment: {o.payment_status}</span>
              <span>Dispatch: {o.dispatch_state}</span>
            </div>
            <div className="row">
              {o.status === 'PLACED' && (
                <button
                  className="warning"
                  onClick={() => markStatus(o, 'ACCEPTED')}
                  title="Tests M6 guard: accepting before payment must be rejected"
                >
                  Try Accept Before Payment
                </button>
              )}
              {o.status === 'ACCEPTED' && (
                <button className="primary" onClick={() => markStatus(o, 'READY')}>
                  <Flame size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Mark READY (Enqueue Dispatch)
                </button>
              )}
              {o.status === 'READY' && o.assigned_rider_id && (
                <button className="success" onClick={() => markStatus(o, 'PICKED_UP')}>
                  <CheckCircle2 size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Handover / PICKED_UP
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
