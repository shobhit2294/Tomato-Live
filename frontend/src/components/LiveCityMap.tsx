import { MapPin, Navigation } from 'lucide-react';
import type { OpsSnapshot, RiderSnapshot } from '../api';

interface LiveCityMapProps {
  snapshot: OpsSnapshot | null;
  selectedRiderId: string | null;
  selectedOrderId: string | null;
  center: { lat: number; lng: number };
  onSelectRider: (riderId: string) => void;
  onSelectOrder: (orderId: string) => void;
  onMapClickLocation: (lat: number, lng: number) => void;
}

const SVG_W = 680;
const SVG_H = 440;
const PAD = 38;

export function LiveCityMap({
  snapshot,
  selectedRiderId,
  selectedOrderId,
  center,
  onSelectRider,
  onSelectOrder,
  onMapClickLocation
}: LiveCityMapProps) {
  // Collect coordinates to dynamically frame the city viewport
  const points: Array<{ lat: number; lng: number }> = [center];
  if (snapshot) {
    for (const r of snapshot.restaurants) {
      if (typeof r.lat === 'number' && typeof r.lng === 'number') points.push({ lat: r.lat, lng: r.lng });
    }
    for (const rider of snapshot.riders) {
      if (typeof rider.lat === 'number' && typeof rider.lng === 'number') {
        points.push({ lat: rider.lat, lng: rider.lng });
      }
    }
    for (const o of snapshot.orders.slice(0, 40)) {
      points.push(o.pickup, o.dropoff);
    }
  }

  let minLat = Math.min(...points.map((p) => p.lat));
  let maxLat = Math.max(...points.map((p) => p.lat));
  let minLng = Math.min(...points.map((p) => p.lng));
  let maxLng = Math.max(...points.map((p) => p.lng));

  // Ensure sensible minimum bounding box (~2km)
  const minSpan = 0.018;
  if (maxLat - minLat < minSpan) {
    const mid = (minLat + maxLat) / 2;
    minLat = mid - minSpan / 2;
    maxLat = mid + minSpan / 2;
  }
  if (maxLng - minLng < minSpan) {
    const mid = (minLng + maxLng) / 2;
    minLng = mid - minSpan / 2;
    maxLng = mid + minSpan / 2;
  }

  // Add 10% padding
  const latPad = (maxLat - minLat) * 0.1;
  const lngPad = (maxLng - minLng) * 0.1;
  minLat -= latPad;
  maxLat += latPad;
  minLng -= lngPad;
  maxLng += lngPad;

  const project = (lat: number, lng: number) => {
    const x = PAD + ((lng - minLng) / (maxLng - minLng)) * (SVG_W - PAD * 2);
    const y = SVG_H - PAD - ((lat - minLat) / (maxLat - minLat)) * (SVG_H - PAD * 2);
    return { x, y };
  };

  const unproject = (x: number, y: number) => {
    const lng = minLng + ((x - PAD) / (SVG_W - PAD * 2)) * (maxLng - minLng);
    const lat = minLat + ((SVG_H - PAD - y) / (SVG_H - PAD * 2)) * (maxLat - minLat);
    return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
  };

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const scaleX = SVG_W / rect.width;
    const scaleY = SVG_H / rect.height;
    const svgX = (e.clientX - rect.left) * scaleX;
    const svgY = (e.clientY - rect.top) * scaleY;
    const coords = unproject(svgX, svgY);
    onMapClickLocation(coords.lat, coords.lng);
  };

  const riderMap = new Map<string, RiderSnapshot>(
    (snapshot?.riders ?? []).map((r) => [r.id, r])
  );

  const activeOrders = (snapshot?.orders ?? [])
    .filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED')
    .slice(0, 35);

  return (
    <section className="panel">
      <div className="panel-header">
        <h2 className="panel-title">
          <MapPin size={16} color="#ef4444" /> Live City Dispatch Map
        </h2>
        <span className="muted">
          Click anywhere on map to ping selected rider GPS ({selectedRiderId ?? 'none'})
        </span>
      </div>

      <svg
        viewBox={`0 0 ${SVG_W} ${SVG_H}`}
        className="map-svg"
        onClick={handleSvgClick}
        role="img"
        aria-label="Live City Dispatch Map"
      >
        {/* Subtle spatial grid cells */}
        {[1, 2, 3, 4, 5].map((i) => {
          const x = (SVG_W / 6) * i;
          const y = (SVG_H / 6) * i;
          return (
            <g key={i} opacity={0.18}>
              <line x1={x} y1={0} x2={x} y2={SVG_H} stroke="#334155" strokeDasharray="3 4" />
              <line x1={0} y1={y} x2={SVG_W} y2={y} stroke="#334155" strokeDasharray="3 4" />
            </g>
          );
        })}

        {/* Active order pickup -> dropoff routes */}
        {activeOrders.map((order) => {
          const p = project(order.pickup.lat, order.pickup.lng);
          const d = project(order.dropoff.lat, order.dropoff.lng);
          const isSelected = order.id === selectedOrderId;
          const rider = order.assigned_rider_id ? riderMap.get(order.assigned_rider_id) : undefined;
          const rPos =
            rider && typeof rider.lat === 'number' && typeof rider.lng === 'number'
              ? project(rider.lat, rider.lng)
              : null;

          return (
            <g
              key={order.id}
              style={{ cursor: 'pointer' }}
              onClick={(e) => {
                e.stopPropagation();
                onSelectOrder(order.id);
              }}
            >
              <line
                x1={p.x}
                y1={p.y}
                x2={d.x}
                y2={d.y}
                stroke={isSelected ? '#38bdf8' : order.status === 'PICKED_UP' ? '#10b981' : '#475569'}
                strokeWidth={isSelected ? 2.5 : 1.5}
                strokeDasharray={order.status === 'PICKED_UP' ? undefined : '4 4'}
                opacity={0.75}
              />
              {rPos && order.status === 'READY' && (
                <line
                  x1={rPos.x}
                  y1={rPos.y}
                  x2={p.x}
                  y2={p.y}
                  stroke="#a855f7"
                  strokeWidth={1.6}
                  strokeDasharray="3 3"
                />
              )}
              <circle cx={d.x} cy={d.y} r={isSelected ? 6 : 4.5} fill="#3b82f6" stroke="#0f172a" strokeWidth={1.5} />
            </g>
          );
        })}

        {/* Pending dispatch offer pulse lines */}
        {(snapshot?.pending_offers ?? []).map((offer) => {
          const rider = riderMap.get(offer.rider_id);
          if (!rider || typeof rider.lat !== 'number' || typeof rider.lng !== 'number') return null;
          const rPos = project(rider.lat, rider.lng);
          const pPos = project(offer.pickup_lat ?? center.lat, offer.pickup_lng ?? center.lng);
          return (
            <line
              key={offer.offer_id}
              x1={rPos.x}
              y1={rPos.y}
              x2={pPos.x}
              y2={pPos.y}
              stroke="#f59e0b"
              strokeWidth={2}
              strokeDasharray="6 4"
            />
          );
        })}

        {/* Restaurants */}
        {(snapshot?.restaurants ?? []).map((rest) => {
          if (typeof rest.lat !== 'number' || typeof rest.lng !== 'number') return null;
          const pos = project(rest.lat, rest.lng);
          return (
            <g key={rest.id}>
              <rect
                x={pos.x - 7}
                y={pos.y - 7}
                width={14}
                height={14}
                rx={3}
                fill="#ef4444"
                stroke="#fff"
                strokeWidth={1.5}
              />
              <text x={pos.x + 10} y={pos.y + 4} fill="#fecaca" fontSize="10" fontWeight={600}>
                {rest.name}
              </text>
            </g>
          );
        })}

        {/* Riders */}
        {(snapshot?.riders ?? []).map((rider) => {
          if (typeof rider.lat !== 'number' || typeof rider.lng !== 'number') return null;
          const pos = project(rider.lat, rider.lng);
          const isSelected = rider.id === selectedRiderId;
          const fill = rider.status === 'ONLINE' ? '#10b981' : '#64748b';
          return (
            <g
              key={rider.id}
              style={{ cursor: 'pointer' }}
              onClick={(e) => {
                e.stopPropagation();
                onSelectRider(rider.id);
              }}
            >
              {isSelected && (
                <circle cx={pos.x} cy={pos.y} r={14} fill="none" stroke="#38bdf8" strokeWidth={2} />
              )}
              <circle cx={pos.x} cy={pos.y} r={8} fill={fill} stroke="#090d16" strokeWidth={2} />
              <text
                x={pos.x}
                y={pos.y + 3.5}
                textAnchor="middle"
                fill="#042f2e"
                fontSize="9"
                fontWeight={800}
              >
                {rider.active_orders_count}/{rider.capacity}
              </text>
              <text x={pos.x + 11} y={pos.y + 3} fill="#cbd5e1" fontSize="10">
                {rider.id.slice(0, 12)}
              </text>
            </g>
          );
        })}
      </svg>

      <div className="row muted" style={{ fontSize: 11.5 }}>
        <span>
          <span style={{ color: '#ef4444' }}>■</span> Restaurant
        </span>
        <span>
          <span style={{ color: '#3b82f6' }}>●</span> Customer Dropoff
        </span>
        <span>
          <span style={{ color: '#10b981' }}>●</span> Online Rider (active/cap)
        </span>
        <span>
          <span style={{ color: '#f59e0b' }}>---</span> Pending Offer (30s)
        </span>
        <span>
          <Navigation size={11} style={{ verticalAlign: 'middle' }} /> Surge zones auto-prioritized
        </span>
      </div>
    </section>
  );
}
