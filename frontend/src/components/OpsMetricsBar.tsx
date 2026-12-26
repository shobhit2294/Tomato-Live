import { Activity, BookOpen, Play, Sparkles } from 'lucide-react';
import type { OpsSnapshot } from '../api';

interface OpsMetricsBarProps {
  snapshot: OpsSnapshot | null;
  sseConnected: boolean;
  busy: boolean;
  onSpawnCity: () => void;
  onRunBurstWave: () => void;
}

export function OpsMetricsBar({
  snapshot,
  sseConnected,
  busy,
  onSpawnCity,
  onRunBurstWave
}: OpsMetricsBarProps) {
  const activeOrders =
    snapshot?.orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').length ?? 0;
  const delivered = snapshot?.orders.filter((o) => o.status === 'DELIVERED').length ?? 0;
  const onlineRiders = snapshot?.location_stats.online_riders ?? 0;
  const totalRiders = snapshot?.location_stats.tracked_riders ?? snapshot?.riders.length ?? 0;
  const pendingOffers = snapshot?.dispatch_stats.pending_offers ?? 0;
  const batchedCount = snapshot?.dispatch_stats.total_batched_assignments ?? 0;
  const doubleAssignments = snapshot?.dispatch_stats.double_assignment_violations ?? 0;

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <div className="brand-badge">T</div>
          <div>
            <h1>Tomato Live — Dispatch & Tracking</h1>
            <p>
              Async queue dispatch · Spatial grid pings · Atomic capacity · Grounded AI Support
            </p>
          </div>
        </div>

        <div className="row">
          <span className={`badge ${sseConnected ? 'ONLINE' : 'OFFLINE'}`}>
            <Activity size={12} /> {sseConnected ? 'Ops SSE Live' : 'Reconnecting'}
          </span>
          <button className="primary" disabled={busy} onClick={onSpawnCity}>
            <Sparkles size={14} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            Spawn Demo City (6 Riders, 2 Kitchens)
          </button>
          <button disabled={busy} onClick={onRunBurstWave}>
            <Play size={14} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            Simulate Live Order Wave
          </button>
          <a href="/docs" target="_blank" rel="noreferrer">
            <button type="button">
              <BookOpen size={14} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              OpenAPI /docs
            </button>
          </a>
        </div>
      </header>

      <section className="metrics-grid">
        <div className="metric-card">
          <div className="metric-label">Active Orders</div>
          <div className="metric-value">{activeOrders}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Delivered</div>
          <div className="metric-value" style={{ color: 'var(--green)' }}>
            {delivered}
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Online Riders</div>
          <div className="metric-value">
            {onlineRiders} <span className="muted">/ {totalRiders}</span>
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Pending Offers</div>
          <div className="metric-value" style={{ color: 'var(--amber)' }}>
            {pendingOffers}
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Batched Routes</div>
          <div className="metric-value" style={{ color: 'var(--purple)' }}>
            {batchedCount}
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Location Pings</div>
          <div className="metric-value">{snapshot?.location_stats.total_pings_ingested ?? 0}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Double Assignments</div>
          <div
            className="metric-value"
            style={{ color: doubleAssignments === 0 ? 'var(--green)' : 'var(--accent)' }}
          >
            {doubleAssignments}
          </div>
        </div>
      </section>
    </>
  );
}
