import { useCallback, useEffect, useState } from 'react';
import { api, ApiClientError, type ActorToken, type OpsSnapshot } from './api';
import { CustomerPanel } from './components/CustomerPanel';
import { LiveCityMap } from './components/LiveCityMap';
import { OpsMetricsBar } from './components/OpsMetricsBar';
import { RestaurantPanel } from './components/RestaurantPanel';
import { RiderPanel } from './components/RiderPanel';
import { SupportPanel } from './components/SupportPanel';

type ActiveTab = 'customer' | 'restaurant' | 'rider' | 'support';

const CITY_CENTER = { lat: 12.9716, lng: 77.5946 };

export function App() {
  const [snapshot, setSnapshot] = useState<OpsSnapshot | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>('customer');
  const [riders, setRiders] = useState<ActorToken[]>([]);
  const [restaurants, setRestaurants] = useState<ActorToken[]>([]);
  const [customers, setCustomers] = useState<ActorToken[]>([]);
  const [selectedRiderId, setSelectedRiderId] = useState<string | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refreshSnapshot = useCallback(async () => {
    try {
      const data = await api.getOpsSnapshot();
      setSnapshot(data);
    } catch {
      // Ignore transient refresh failures
    }
  }, []);

  useEffect(() => {
    void refreshSnapshot();
    const es = new EventSource('/api/ops/stream');
    es.onopen = () => setSseConnected(true);
    es.onmessage = () => {
      setSseConnected(true);
      void refreshSnapshot();
    };
    es.onerror = () => setSseConnected(false);

    const poll = setInterval(() => void refreshSnapshot(), 2500);
    return () => {
      es.close();
      clearInterval(poll);
    };
  }, [refreshSnapshot]);

  const showError = (msg: string) => {
    setBannerSuccess(null);
    setBannerError(msg);
  };

  const showSuccess = (msg: string) => {
    setBannerError(null);
    setBannerSuccess(msg);
  };

  const handleSpawnCity = async () => {
    setBusy(true);
    try {
      const res = await api.spawnActors({
        riders: 6,
        restaurants: 2,
        customers: 4,
        near: CITY_CENTER,
        rider_capacity: 2
      });
      setRiders((prev) => [...res.riders, ...prev]);
      setRestaurants((prev) => [...res.restaurants, ...prev]);
      setCustomers((prev) => [...res.customers, ...prev]);
      setSelectedRiderId(res.riders[0]?.id ?? null);

      // Ping all spawned riders around the city center so they appear ONLINE immediately
      await Promise.all(
        res.riders.map((r, idx) => {
          const angle = (idx * 60 * Math.PI) / 180;
          const lat = Number((CITY_CENTER.lat + Math.cos(angle) * 0.0045).toFixed(6));
          const lng = Number((CITY_CENTER.lng + Math.sin(angle) * 0.0045).toFixed(6));
          return api.pingRiderLocation(r.token, r.id, lat, lng, 24);
        })
      );

      showSuccess(`Spawned ${res.riders.length} online riders, ${res.restaurants.length} kitchens, ${res.customers.length} customers!`);
      await refreshSnapshot();
    } catch (err) {
      showError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRunBurstWave = async () => {
    if (customers.length === 0 || restaurants.length === 0 || riders.length === 0) {
      showError('Click "Spawn Demo City" first before running a wave.');
      return;
    }
    setBusy(true);
    try {
      const createdIds: string[] = [];
      for (let i = 0; i < 4; i++) {
        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        const order = await api.createOrder(cust.token, `wave_${Date.now()}_${i}`, {
          restaurant_id: rest.id,
          items: [{ name: `Combo Meal #${i + 1}`, quantity: 1, price: 240 + i * 35 }],
          dropoff: cust.location
        });
        await api.demoPay(order.id, order.total);
        await api.updateOrderStatus(rest.token, order.id, 'READY');
        createdIds.push(order.id);
      }
      setSelectedOrderId(createdIds[0]);
      showSuccess(`Dispatched 4 paid READY orders asynchronously: switch to Rider tab to accept offers!`);
      await refreshSnapshot();
    } catch (err) {
      showError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMapClickLocation = async (lat: number, lng: number) => {
    const rider = riders.find((r) => r.id === selectedRiderId);
    if (!rider) {
      showError('Select or spawn a rider first to ping GPS location on map click.');
      return;
    }
    try {
      await api.pingRiderLocation(rider.token, rider.id, lat, lng, 26);
      showSuccess(`Pinged ${rider.id} to (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
      await refreshSnapshot();
    } catch (err) {
      showError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : String(err));
    }
  };

  return (
    <div className="app-shell">
      <OpsMetricsBar
        snapshot={snapshot}
        sseConnected={sseConnected}
        busy={busy}
        onSpawnCity={handleSpawnCity}
        onRunBurstWave={handleRunBurstWave}
      />

      {bannerError && (
        <div className="alert-banner">
          <span>{bannerError}</span>
          <button onClick={() => setBannerError(null)}>Dismiss</button>
        </div>
      )}

      {bannerSuccess && (
        <div className="info-banner">
          <span>{bannerSuccess}</span>
          <button onClick={() => setBannerSuccess(null)}>Dismiss</button>
        </div>
      )}

      <main className="main-grid">
        <LiveCityMap
          snapshot={snapshot}
          selectedRiderId={selectedRiderId}
          selectedOrderId={selectedOrderId}
          center={CITY_CENTER}
          onSelectRider={(id) => {
            setSelectedRiderId(id);
            setActiveTab('rider');
          }}
          onSelectOrder={(id) => setSelectedOrderId(id)}
          onMapClickLocation={handleMapClickLocation}
        />

        <section className="panel">
          <div className="tabs">
            <button
              className={`tab-btn ${activeTab === 'customer' ? 'active' : ''}`}
              onClick={() => setActiveTab('customer')}
            >
              Customer & Payments
            </button>
            <button
              className={`tab-btn ${activeTab === 'restaurant' ? 'active' : ''}`}
              onClick={() => setActiveTab('restaurant')}
            >
              Restaurant Kitchen
            </button>
            <button
              className={`tab-btn ${activeTab === 'rider' ? 'active' : ''}`}
              onClick={() => setActiveTab('rider')}
            >
              Rider App ({snapshot?.dispatch_stats.pending_offers ?? 0})
            </button>
            <button
              className={`tab-btn ${activeTab === 'support' ? 'active' : ''}`}
              onClick={() => setActiveTab('support')}
            >
              AI Support & Delays
            </button>
          </div>

          {activeTab === 'customer' && (
            <CustomerPanel
              customers={customers}
              restaurants={restaurants}
              orders={snapshot?.orders ?? []}
              selectedOrderId={selectedOrderId}
              onSelectOrder={setSelectedOrderId}
              onError={showError}
              onSuccess={showSuccess}
              onRefresh={refreshSnapshot}
            />
          )}

          {activeTab === 'restaurant' && (
            <RestaurantPanel
              restaurants={restaurants}
              orders={snapshot?.orders ?? []}
              onError={showError}
              onSuccess={showSuccess}
              onRefresh={refreshSnapshot}
            />
          )}

          {activeTab === 'rider' && (
            <RiderPanel
              riders={riders}
              riderSnapshots={snapshot?.riders ?? []}
              orders={snapshot?.orders ?? []}
              selectedRiderId={selectedRiderId}
              onSelectRider={setSelectedRiderId}
              onError={showError}
              onSuccess={showSuccess}
              onRefresh={refreshSnapshot}
            />
          )}

          {activeTab === 'support' && (
            <SupportPanel
              customers={customers}
              orders={snapshot?.orders ?? []}
              selectedOrderId={selectedOrderId}
              snapshot={snapshot}
              onError={showError}
            />
          )}
        </section>
      </main>
    </div>
  );
}

export default App;
