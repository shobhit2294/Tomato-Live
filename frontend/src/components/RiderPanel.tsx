import { useEffect, useState } from 'react';
import { Bike, Check, Navigation, X } from 'lucide-react';
import { api, ApiClientError, type ActorToken, type OrderView, type PendingOffer, type RiderSnapshot } from '../api';

interface RiderPanelProps {
  riders: ActorToken[];
  riderSnapshots: RiderSnapshot[];
  orders: OrderView[];
  selectedRiderId: string | null;
  onSelectRider: (id: string) => void;
  onError: (msg: string) => void;
  onSuccess: (msg: string) => void;
  onRefresh: () => void;
}

export function RiderPanel({
  riders,
  riderSnapshots,
  orders,
  selectedRiderId,
  onSelectRider,
  onError,
  onSuccess,
  onRefresh
}: RiderPanelProps) {
  const [offers, setOffers] = useState<PendingOffer[]>([]);
  const [autoMove, setAutoMove] = useState(false);

  const activeRider = riders.find((r) => r.id === selectedRiderId) ?? riders[0] ?? null;
  const snap = riderSnapshots.find((r) => r.id === activeRider?.id);

  useEffect(() => {
    if (!activeRider) {
      setOffers([]);
      return;
    }
    let cancelled = false;
    const pollOffers = async () => {
      try {
        const res = await api.getRiderOffers(activeRider.token, activeRider.id);
        if (!cancelled) setOffers(res.offers);
      } catch {
        // Ignore transient poll errors
      }
    };
    void pollOffers();
    const timer = setInterval(pollOffers, 1200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeRider?.id, activeRider?.token, orders.length]);

  const myAssignedOrders = orders.filter(
    (o) => o.assigned_rider_id === activeRider?.id && (o.status === 'READY' || o.status === 'PICKED_UP')
  );

  // Auto-move simulator for selected rider along their active order route
  useEffect(() => {
    if (!autoMove || !activeRider || !snap || typeof snap.lat !== 'number' || typeof snap.lng !== 'number') {
      return;
    }
    const targetOrder = myAssignedOrders[0];
    if (!targetOrder) return;
    const dest = targetOrder.status === 'READY' ? targetOrder.pickup : targetOrder.dropoff;

    const timer = setInterval(async () => {
      const curLat = snap.lat!;
      const curLng = snap.lng!;
      const nextLat = curLat + (dest.lat - curLat) * 0.32;
      const nextLng = curLng + (dest.lng - curLng) * 0.32;
      try {
        await api.pingRiderLocation(activeRider.token, activeRider.id, nextLat, nextLng, 28);
        onRefresh();
      } catch {
        // Ignore
      }
    }, 1500);

    return () => clearInterval(timer);
  }, [autoMove, activeRider?.id, snap?.lat, snap?.lng, myAssignedOrders[0]?.id, myAssignedOrders[0]?.status]);

  const handleAccept = async (offerId: string) => {
    if (!activeRider) return;
    try {
      const res = await api.acceptOffer(activeRider.token, activeRider.id, offerId);
      onSuccess(`Rider ${activeRider.id} accepted offer ${offerId} -> assigned ${res.order.id}`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  const handleDecline = async (offerId: string) => {
    if (!activeRider) return;
    try {
      await api.declineOffer(activeRider.token, activeRider.id, offerId);
      onSuccess(`Declined ${offerId} — dispatch immediately re-offering to next rider`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  const handleStatus = async (orderId: string, status: string) => {
    if (!activeRider) return;
    try {
      await api.updateOrderStatus(activeRider.token, orderId, status);
      onSuccess(`Order ${orderId} updated to ${status}`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  const handlePingCenter = async () => {
    if (!activeRider) return;
    try {
      await api.pingRiderLocation(activeRider.token, activeRider.id, 12.9716, 77.5946, 25);
      onSuccess(`Location pinged for ${activeRider.id}`);
      onRefresh();
    } catch (err) {
      onError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="subcard">
        <div className="row">
          <strong>
            <Bike size={15} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            Active Rider Console
          </strong>
          {snap && (
            <span className={`badge ${snap.status}`}>
              {snap.status} · Load {snap.active_orders_count}/{snap.capacity}
            </span>
          )}
        </div>

        <div className="row">
          <select
            value={activeRider?.id ?? ''}
            onChange={(e) => onSelectRider(e.target.value)}
            style={{ flex: 1 }}
          >
            {riders.length === 0 && <option value="">No riders spawned</option>}
            {riders.map((r) => {
              const s = riderSnapshots.find((item) => item.id === r.id);
              return (
                <option key={r.id} value={r.id}>
                  {r.id} ({s?.status ?? 'OFFLINE'} · {s?.active_orders_count ?? 0}/{r.capacity})
                </option>
              );
            })}
          </select>
          <button onClick={handlePingCenter} disabled={!activeRider}>
            <Navigation size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Ping Online
          </button>
          <button
            className={autoMove ? 'success' : ''}
            onClick={() => setAutoMove((v) => !v)}
            disabled={!activeRider}
          >
            {autoMove ? 'Auto-Moving...' : 'Auto-Move Along Route'}
          </button>
        </div>
      </div>

      <div className="subcard">
        <strong>Pending Dispatch Offers ({offers.length})</strong>
        {offers.length === 0 && <span className="muted">No active pending offers for this rider.</span>}
        {offers.map((offer) => {
          const secLeft = Math.max(0, Math.round((new Date(offer.expires_at).getTime() - Date.now()) / 1000));
          return (
            <div key={offer.offer_id} className="subcard" style={{ background: '#0e1524' }}>
              <div className="row">
                <span className="mono">{offer.order_id}</span>
                <span className="badge READY">
                  {offer.distance_meters}m away · {secLeft}s left {offer.batched ? '· BATCHED' : ''}
                </span>
              </div>
              <div className="row">
                <button className="success" onClick={() => handleAccept(offer.offer_id)}>
                  <Check size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Accept Offer
                </button>
                <button onClick={() => handleDecline(offer.offer_id)}>
                  <X size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  Decline
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="subcard">
        <strong>Assigned Deliveries ({myAssignedOrders.length})</strong>
        {myAssignedOrders.length === 0 && <span className="muted">No active orders assigned.</span>}
        {myAssignedOrders.map((o) => (
          <div key={o.id} className="subcard" style={{ background: '#0e1524' }}>
            <div className="row">
              <span className="mono">{o.id}</span>
              <span className={`badge ${o.status}`}>{o.status}</span>
            </div>
            <div className="row">
              {o.status === 'READY' && (
                <button className="primary" onClick={() => handleStatus(o.id, 'PICKED_UP')}>
                  Confirm PICKED_UP
                </button>
              )}
              {o.status === 'PICKED_UP' && (
                <button className="success" onClick={() => handleStatus(o.id, 'DELIVERED')}>
                  Confirm DELIVERED
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
