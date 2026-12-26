# Tomato Live — Real-Time Food Delivery Dispatch & Tracking

A self-contained **frontend + backend** real-time delivery platform built with Node.js (TypeScript, Express, `node:sqlite` WAL, WebSockets/SSE) and React + Vite.

## Architecture (Frontend + Backend Only)

- **Backend (`backend/`)** — Single deployable service with modular subsystems:
  - **Order API & State Machine** (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus cancellation rules) with role-based JWT auth (`customer`, `restaurant`, `rider`, `admin`), Zod input validation, consistent `{ error: { code, message, details } }` error envelopes, and `Idempotency-Key` protection.
  - **Async Dispatch Queue & Worker** (`backend/src/dispatch/`) — Strictly decoupled from HTTP handlers. Transitioning an order to `READY` enqueues a priority job processed asynchronously by the background worker, matching nearest available riders, managing 30-second offer timeouts, route batching (2 aligned orders on 1 rider), and surge-aware assignment.
  - **Spatial Location Store** (`backend/src/geo/locationStore.ts`) — In-memory spatial grid index (geohash bucketing equivalent to Redis GEO) handling high-frequency 5s GPS pings in O(1), coalescing dirty writes into periodic SQLite WAL batch flushes, and automatically marking riders offline after 60s of silence.
  - **Realtime Gateway** (`backend/src/realtime/gateway.ts`) — Server-Sent Events (`GET /api/orders/:id/track`) and WebSocket (`/ws/orders/:id/track?token=...`) pushing live status, rider coordinates, and dynamically updated ETAs.
  - **Signed Payment Webhook** (`POST /api/payments/webhook`) — Verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256>` against exact raw body bytes (`whsec_aiopen_r2_test`), rejects stale timestamps, processes event IDs idempotently, and only accepts orders after `payment.succeeded`.
  - **Grounded AI Support** (`POST /api/support/ask`) — Executes real read-only tool calls (`get_order_details`, `get_rider_location_and_eta`, `get_dispatch_offer_history`, `classify_delay_reason`) so status and delay reasons are always grounded in live DB/geo state (optional `GEMINI_API_KEY` / `OPENAI_API_KEY` synthesis with deterministic tool-grounded fallback).
  - **Rate Limiting** — Sliding-window per-actor / per-rider limiter emitting `X-RateLimit-*` and `429 Retry-After`.
  - **OpenAPI Docs** — Interactive Swagger UI at `/docs` and spec JSON at `/openapi.json`.
- **Frontend (`frontend/`)** — Interactive React console with a Live City Dispatch Map, Customer & Signed Payment simulator, Restaurant Kitchen Queue, Rider Offer & Auto-Move App, and AI Support Tool-Trace viewer. When built, the backend serves `frontend/dist` at `/`.

---

## Quick Start

```bash
# Install dependencies (already installed if setup ran)
npm --prefix backend install
npm --prefix frontend install

# Run both backend (:4000) and Vite frontend (:5173) in development
npm run dev

# Or build both and run single-deployable server at http://localhost:4000
npm run build
npm start
```

### Environment Variables

See `.env.example`:

- `PORT=4000`
- `JWT_SECRET=...`
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `ENABLE_EVAL_HOOKS=true` (enables `POST /api/eval/actors`)
- `OFFER_TIMEOUT_MS=30000`
- `RIDER_OFFLINE_MS=60000`
- `DISPATCH_RADIUS_METERS=10000`

---

## Required API Contract & Test Hooks

| Endpoint | Purpose |
| --- | --- |
| `POST /api/orders` | Idempotent order creation (`Idempotency-Key` header), returns `{ id, status, total, ... }` |
| `POST /api/orders/:id/status` | State machine transition (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`) |
| `GET /api/orders/:id` | Fetch order JSON (`id`, `status`, `total`, live ETA, rider location) |
| `GET /api/orders/:id/track` | SSE stream emitting snapshots, status transitions, rider locations, and ETA updates |
| `WS /ws/orders/:id/track?token=...` | WebSocket equivalent of `/track` |
| `POST /api/riders/:id/location` | High-frequency rider GPS ping (`lat`, `lng`, optional `heading`, `speed_kmh`) |
| `GET /api/riders/:id/offers` | List active pending dispatch offers (`{ offers: [{ offer_id, order_id, ... }] }`) |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomically accept offer within 30s window |
| `POST /api/payments/webhook` | Signed provider webhook (`X-Signature: t=...,v1=...`) |
| `POST /api/support/ask` | Tool-calling grounded AI support + ops delay classifier |
| `POST /api/eval/actors` | Spawn test riders, restaurants, customers (`ENABLE_EVAL_HOOKS=true`) |
| `GET /docs` | Interactive OpenAPI 3.0.3 Swagger UI |

---

## Testing & Simulation

```bash
# Run integration & dispatch concurrency race tests
npm test

# Run 200-order + 100-moving-rider simulation
npm run simulate

# Run 300-order + 100-moving-rider stress simulation
npm --prefix backend run simulate -- --orders=300 --riders=100
```

---

## Walkthrough Architecture Notes

### 1. How double assignment and capacity overflow are prevented
- **Single-pending-offer database constraint**: `dispatch_offers` has a partial unique index `WHERE status = 'PENDING'` on `order_id`, guaranteeing an order can never have two concurrent open offers.
- **Serialized atomic transaction (`BEGIN IMMEDIATE`)**: `acceptOffer` runs an atomic SQLite write transaction checking `UPDATE orders SET assigned_rider_id = ? WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL` (`changes === 1`) and `UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = ? AND active_orders_count < capacity` (`changes === 1`), plus a DB `CHECK (active_orders_count <= capacity)`. If either fails, the transaction rolls back cleanly and returns `409 Conflict`.

### 2. What happens when a rider accepts after the 30s timeout
- Every offer records an authoritative `expires_at = created_at + 30_000`.
- A background timeout timer and 500ms sweep transition expired `PENDING` offers to `EXPIRED`, exclude that rider for the current dispatch cycle, and re-enqueue the order onto `DispatchQueue` for the next nearest eligible rider.
- If a rider calls `/accept` after `expires_at` (even milliseconds before the background sweep fires), `acceptOffer` checks `now > offer.expires_at` inside the transaction, commits `status = 'EXPIRED'`, re-enqueues the order, and returns `409 OFFER_EXPIRED`.

### 3. How high-frequency location writes scale
- Incoming 5-second GPS pings hit `GeoLocationStore` in RAM: O(1) map update + O(1) spatial grid cell bucket movement (~1.1 km cells), avoiding synchronous per-ping disk writes on the hot path.
- Dirty rider IDs are coalesced in a `Set` and flushed asynchronously to SQLite WAL every 1.5s inside a single batched write transaction (multiple pings per rider collapse into one row update).
- Riders silent for >60s are lazily evicted on spatial lookup and swept every 5s by the offline reaper.
- Live SSE/WebSocket fan-out triggers only for orders actively assigned to the pinging rider.
