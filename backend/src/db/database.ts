import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Embedded SQLite database manager using WAL mode and immediate write transactions
 * to guarantee zero double-assignment and strict capacity enforcement without external DB dependencies.
 */
export class TomatoDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const resolved = path.resolve(dbPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      this.db = new DatabaseSync(resolved);
    } else {
      this.db = new DatabaseSync(':memory:');
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role IN ('customer', 'restaurant', 'rider', 'admin')),
        name TEXT NOT NULL,
        email TEXT UNIQUE,
        password_hash TEXT,
        default_lat REAL,
        default_lng REAL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        capacity INTEGER NOT NULL DEFAULT 2 CHECK(capacity >= 1),
        active_orders_count INTEGER NOT NULL DEFAULT 0 CHECK(active_orders_count >= 0 AND active_orders_count <= capacity),
        status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK(status IN ('ONLINE', 'OFFLINE')),
        lat REAL,
        lng REAL,
        heading REAL,
        speed_kmh REAL,
        last_ping_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES users(id),
        restaurant_id TEXT NOT NULL REFERENCES users(id),
        assigned_rider_id TEXT REFERENCES riders(id),
        batched_with_order_id TEXT REFERENCES orders(id),
        status TEXT NOT NULL CHECK(status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
        payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED')),
        total REAL NOT NULL CHECK(total > 0),
        currency TEXT NOT NULL DEFAULT 'INR',
        items_json TEXT NOT NULL,
        pickup_lat REAL NOT NULL,
        pickup_lng REAL NOT NULL,
        dropoff_lat REAL NOT NULL,
        dropoff_lng REAL NOT NULL,
        eta_seconds INTEGER,
        eta_updated_at INTEGER,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        delay_reason TEXT,
        cancel_reason TEXT,
        dispatch_state TEXT NOT NULL DEFAULT 'IDLE',
        placed_at INTEGER NOT NULL,
        accepted_at INTEGER,
        ready_at INTEGER,
        assigned_at INTEGER,
        picked_up_at INTEGER,
        delivered_at INTEGER,
        cancelled_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
      CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
      CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);
      CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(assigned_rider_id);

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        actor_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES orders(id),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (actor_id, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS dispatch_offers (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id),
        rider_id TEXT NOT NULL REFERENCES riders(id),
        status TEXT NOT NULL CHECK(status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'DECLINED', 'SUPERSEDED', 'CANCELLED')),
        attempt_number INTEGER NOT NULL DEFAULT 1,
        distance_meters REAL NOT NULL,
        batched INTEGER NOT NULL DEFAULT 0,
        surge_multiplier REAL NOT NULL DEFAULT 1.0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        responded_at INTEGER
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_dispatch_offers_one_pending_per_order
        ON dispatch_offers(order_id) WHERE status = 'PENDING';
      CREATE INDEX IF NOT EXISTS idx_dispatch_offers_rider_status
        ON dispatch_offers(rider_id, status);
      CREATE INDEX IF NOT EXISTS idx_dispatch_offers_expires
        ON dispatch_offers(status, expires_at);

      CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        order_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        processed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id TEXT NOT NULL REFERENCES orders(id),
        event_type TEXT NOT NULL,
        actor_id TEXT,
        actor_role TEXT,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id, id);
    `);
  }

  /**
   * Executes a synchronous write transaction under BEGIN IMMEDIATE so concurrent
   * dispatch offers, rider accepts, and status transitions serialize cleanly.
   */
  public withImmediateTx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction was already closed
      }
      throw err;
    }
  }

  public close(): void {
    this.db.close();
  }
}
