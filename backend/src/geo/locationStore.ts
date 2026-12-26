import type { TomatoDatabase } from '../db/database.js';

const EARTH_RADIUS_M = 6_371_000;
const CELL_SIZE_DEG = 0.01; // ~1.11 km latitude cell

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

export function bearingDegrees(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const phi1 = toRadians(lat1);
  const phi2 = toRadians(lat2);
  const dLambda = toRadians(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function angularDiffDegrees(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

export interface RiderLocationEntry {
  riderId: string;
  lat: number;
  lng: number;
  heading: number | null;
  speedKmh: number | null;
  lastPingAt: number;
  status: 'ONLINE' | 'OFFLINE';
  cellKey: string;
}

export interface NearbyRiderMatch {
  riderId: string;
  lat: number;
  lng: number;
  speedKmh: number | null;
  lastPingAt: number;
  distanceMeters: number;
}

/**
 * High-throughput in-memory spatial grid index (equivalent to Redis GEO) with
 * write-coalesced async batch persistence to SQLite and 60s silence offline detection.
 */
export class GeoLocationStore {
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly grid = new Map<string, Set<string>>();
  private readonly dirtyRiderIds = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private reaperTimer: NodeJS.Timeout | null = null;
  private totalPingsIngested = 0;
  private totalDbFlushes = 0;

  constructor(
    private readonly db: TomatoDatabase,
    private readonly offlineThresholdMs: number,
    private readonly onRiderOffline?: (riderIds: string[]) => void
  ) {
    this.hydrateFromDb();
  }

  private static cellCoords(lat: number, lng: number): { cx: number; cy: number } {
    return {
      cx: Math.floor(lat / CELL_SIZE_DEG),
      cy: Math.floor(lng / CELL_SIZE_DEG)
    };
  }

  private static cellKeyFromCoords(cx: number, cy: number): string {
    return `${cx}:${cy}`;
  }

  private hydrateFromDb(): void {
    const now = Date.now();
    const rows = this.db.db
      .prepare('SELECT id, status, lat, lng, heading, speed_kmh, last_ping_at FROM riders WHERE lat IS NOT NULL AND lng IS NOT NULL')
      .all() as Array<{
      id: string;
      status: 'ONLINE' | 'OFFLINE';
      lat: number;
      lng: number;
      heading: number | null;
      speed_kmh: number | null;
      last_ping_at: number | null;
    }>;

    for (const row of rows) {
      const lastPingAt = row.last_ping_at ?? 0;
      const isOnline = now - lastPingAt <= this.offlineThresholdMs && row.status === 'ONLINE';
      const { cx, cy } = GeoLocationStore.cellCoords(row.lat, row.lng);
      const cellKey = GeoLocationStore.cellKeyFromCoords(cx, cy);
      const entry: RiderLocationEntry = {
        riderId: row.id,
        lat: row.lat,
        lng: row.lng,
        heading: row.heading,
        speedKmh: row.speed_kmh,
        lastPingAt,
        status: isOnline ? 'ONLINE' : 'OFFLINE',
        cellKey
      };
      this.riders.set(row.id, entry);
      if (isOnline) {
        this.addToGrid(cellKey, row.id);
      }
    }
  }

  private addToGrid(cellKey: string, riderId: string): void {
    let bucket = this.grid.get(cellKey);
    if (!bucket) {
      bucket = new Set<string>();
      this.grid.set(cellKey, bucket);
    }
    bucket.add(riderId);
  }

  private removeFromGrid(cellKey: string, riderId: string): void {
    const bucket = this.grid.get(cellKey);
    if (!bucket) return;
    bucket.delete(riderId);
    if (bucket.size === 0) {
      this.grid.delete(cellKey);
    }
  }

  public startBackgroundTasks(flushIntervalMs = 1500, reaperIntervalMs = 5000): void {
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => this.flushDirtyToDb(), flushIntervalMs);
      this.flushTimer.unref();
    }
    if (!this.reaperTimer) {
      this.reaperTimer = setInterval(() => this.reapOfflineRiders(), reaperIntervalMs);
      this.reaperTimer.unref();
    }
  }

  public stopBackgroundTasks(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    this.flushDirtyToDb();
  }

  public updatePing(
    riderId: string,
    lat: number,
    lng: number,
    opts: { heading?: number | null; speedKmh?: number | null; now?: number } = {}
  ): RiderLocationEntry {
    const now = opts.now ?? Date.now();
    const existing = this.riders.get(riderId);
    const { cx, cy } = GeoLocationStore.cellCoords(lat, lng);
    const newCellKey = GeoLocationStore.cellKeyFromCoords(cx, cy);

    let computedSpeed = opts.speedKmh ?? null;
    let computedHeading = opts.heading ?? null;

    if (existing && existing.lastPingAt > 0 && now > existing.lastPingAt) {
      const dist = haversineMeters(existing.lat, existing.lng, lat, lng);
      const dtSec = (now - existing.lastPingAt) / 1000;
      if (computedSpeed === null && dtSec > 0 && dist > 1) {
        const kmh = (dist / 1000) / (dtSec / 3600);
        computedSpeed = Math.min(Math.max(kmh, 5), 60);
      }
      if (computedHeading === null && dist > 2) {
        computedHeading = bearingDegrees(existing.lat, existing.lng, lat, lng);
      }
    }

    if (existing && existing.cellKey !== newCellKey) {
      this.removeFromGrid(existing.cellKey, riderId);
    }
    this.addToGrid(newCellKey, riderId);

    const entry: RiderLocationEntry = {
      riderId,
      lat,
      lng,
      heading: computedHeading ?? existing?.heading ?? null,
      speedKmh: computedSpeed ?? existing?.speedKmh ?? 24,
      lastPingAt: now,
      status: 'ONLINE',
      cellKey: newCellKey
    };

    this.riders.set(riderId, entry);
    this.dirtyRiderIds.add(riderId);
    this.totalPingsIngested++;
    return entry;
  }

  public getRiderLocation(riderId: string, now = Date.now()): RiderLocationEntry | null {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    if (entry.status === 'ONLINE' && now - entry.lastPingAt > this.offlineThresholdMs) {
      entry.status = 'OFFLINE';
      this.removeFromGrid(entry.cellKey, riderId);
      this.dirtyRiderIds.add(riderId);
    }
    return { ...entry };
  }

  public findNearestWithinRadius(
    centerLat: number,
    centerLng: number,
    radiusMeters: number,
    now = Date.now()
  ): NearbyRiderMatch[] {
    const degLatDelta = radiusMeters / 111_000;
    const cosLat = Math.max(0.1, Math.cos(toRadians(centerLat)));
    const degLngDelta = radiusMeters / (111_000 * cosLat);

    const minCell = GeoLocationStore.cellCoords(centerLat - degLatDelta, centerLng - degLngDelta);
    const maxCell = GeoLocationStore.cellCoords(centerLat + degLatDelta, centerLng + degLngDelta);

    const matches: NearbyRiderMatch[] = [];
    const expiredIds: string[] = [];

    for (let cx = minCell.cx; cx <= maxCell.cx; cx++) {
      for (let cy = minCell.cy; cy <= maxCell.cy; cy++) {
        const bucket = this.grid.get(GeoLocationStore.cellKeyFromCoords(cx, cy));
        if (!bucket) continue;
        for (const riderId of bucket) {
          const entry = this.riders.get(riderId);
          if (!entry) continue;
          if (now - entry.lastPingAt > this.offlineThresholdMs) {
            expiredIds.push(riderId);
            continue;
          }
          const dist = haversineMeters(centerLat, centerLng, entry.lat, entry.lng);
          if (dist <= radiusMeters) {
            matches.push({
              riderId: entry.riderId,
              lat: entry.lat,
              lng: entry.lng,
              speedKmh: entry.speedKmh,
              lastPingAt: entry.lastPingAt,
              distanceMeters: dist
            });
          }
        }
      }
    }

    if (expiredIds.length > 0) {
      for (const id of expiredIds) {
        const entry = this.riders.get(id);
        if (entry && entry.status === 'ONLINE') {
          entry.status = 'OFFLINE';
          this.removeFromGrid(entry.cellKey, id);
          this.dirtyRiderIds.add(id);
        }
      }
      this.onRiderOffline?.(expiredIds);
    }

    matches.sort((a, b) => a.distanceMeters - b.distanceMeters);
    return matches;
  }

  public reapOfflineRiders(now = Date.now()): string[] {
    const offlined: string[] = [];
    for (const [riderId, entry] of this.riders.entries()) {
      if (entry.status === 'ONLINE' && now - entry.lastPingAt > this.offlineThresholdMs) {
        entry.status = 'OFFLINE';
        this.removeFromGrid(entry.cellKey, riderId);
        this.dirtyRiderIds.add(riderId);
        offlined.push(riderId);
      }
    }
    if (offlined.length > 0) {
      this.onRiderOffline?.(offlined);
    }
    return offlined;
  }

  /**
   * Flushes coalesced dirty rider positions to SQLite in one single write transaction.
   */
  public flushDirtyToDb(): number {
    if (this.dirtyRiderIds.size === 0) return 0;
    const batch = Array.from(this.dirtyRiderIds);
    this.dirtyRiderIds.clear();

    const stmt = this.db.db.prepare(`
      UPDATE riders
      SET status = ?, lat = ?, lng = ?, heading = ?, speed_kmh = ?, last_ping_at = ?, updated_at = ?
      WHERE id = ?
    `);

    const now = Date.now();
    this.db.withImmediateTx(() => {
      for (const riderId of batch) {
        const entry = this.riders.get(riderId);
        if (!entry) continue;
        stmt.run(
          entry.status,
          entry.lat,
          entry.lng,
          entry.heading,
          entry.speedKmh,
          entry.lastPingAt,
          now,
          riderId
        );
      }
    });

    this.totalDbFlushes++;
    return batch.length;
  }

  public listAllEntries(now = Date.now()): RiderLocationEntry[] {
    this.reapOfflineRiders(now);
    return Array.from(this.riders.values()).map((e) => ({ ...e }));
  }

  public getStats() {
    let onlineCount = 0;
    const now = Date.now();
    for (const entry of this.riders.values()) {
      if (entry.status === 'ONLINE' && now - entry.lastPingAt <= this.offlineThresholdMs) {
        onlineCount++;
      }
    }
    return {
      tracked_riders: this.riders.size,
      online_riders: onlineCount,
      offline_riders: this.riders.size - onlineCount,
      grid_cells_active: this.grid.size,
      pending_dirty_writes: this.dirtyRiderIds.size,
      total_pings_ingested: this.totalPingsIngested,
      total_db_flushes: this.totalDbFlushes
    };
  }
}
