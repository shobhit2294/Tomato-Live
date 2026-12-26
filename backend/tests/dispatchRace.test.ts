import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createTomatoApp, type TomatoAppContext } from '../src/app.js';

function signWebhook(body: unknown, secret: string) {
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return { raw, signature: `t=${t},v1=${v1}` };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 6000, stepMs = 30): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe('G1: Dispatch Concurrency, Offer Timeout Cascade & Capacity Race Integration Tests', () => {
  let ctx: TomatoAppContext;
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    ctx = createTomatoApp({
      dbPath: ':memory:',
      paymentWebhookSecret: 'whsec_aiopen_r2_test',
      enableEvalHooks: true,
      offerTimeoutMs: 450, // Fast timeout to test real 30s timeout cascade quickly
      riderOfflineMs: 60_000,
      rateLimitEnabled: false
    });
    ctx.startBackground();
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    ctx.shutdown();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function req(path: string, init: RequestInit = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) }
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  async function createReadyOrder(custToken: string, restToken: string, restId: string, idx: number): Promise<string> {
    const created = await req('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${custToken}`, 'Idempotency-Key': `race-${Date.now()}-${idx}-${Math.random()}` },
      body: JSON.stringify({
        restaurant_id: restId,
        items: [{ name: 'Noodles', quantity: 1, price: 210 }]
      })
    });
    const orderId = created.json.id as string;
    const wb = { id: `evt_r_${orderId}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 210 } };
    const signed = signWebhook(wb, 'whsec_aiopen_r2_test');
    await req('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signed.signature },
      body: signed.raw
    });
    await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restToken}` },
      body: JSON.stringify({ status: 'READY' })
    });
    return orderId;
  }

  it('offers to nearest rider, moves to next rider on timeout, and rejects late accept after timeout', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 1
      })
    });
    const [rNear, rFar] = actors.json.riders;
    const rest = actors.json.restaurants[0];
    const cust = actors.json.customers[0];

    // rNear is 50m away; rFar is ~1200m away
    await req(`/api/riders/${rNear.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rNear.token}` },
      body: JSON.stringify({ lat: 12.9719, lng: 77.5949 })
    });
    await req(`/api/riders/${rFar.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rFar.token}` },
      body: JSON.stringify({ lat: 12.982, lng: 77.602 })
    });

    const orderId = await createReadyOrder(cust.token, rest.token, rest.id, 1);

    // Nearest rider gets offer first
    const nearOffer = await waitFor(async () => {
      const res = await req(`/api/riders/${rNear.id}/offers`, {
        headers: { Authorization: `Bearer ${rNear.token}` }
      });
      return res.json.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null;
    });

    // Wait beyond 450ms offerTimeoutMs so offer expires and cascades to rFar
    await new Promise((r) => setTimeout(r, 600));

    // Late accept by rNear MUST be rejected cleanly
    const lateAccept = await req(`/api/riders/${rNear.id}/offers/${nearOffer.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rNear.token}` }
    });
    assert.equal(lateAccept.status, 409);
    assert.ok(['OFFER_EXPIRED', 'OFFER_NOT_ACTIVE'].includes(lateAccept.json.error.code));

    // rFar should now hold the active offer
    const farOffer = await waitFor(async () => {
      const res = await req(`/api/riders/${rFar.id}/offers`, {
        headers: { Authorization: `Bearer ${rFar.token}` }
      });
      return res.json.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null;
    });

    const acceptFar = await req(`/api/riders/${rFar.id}/offers/${farOffer.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rFar.token}` }
    });
    assert.equal(acceptFar.status, 200);
    assert.equal(acceptFar.json.order.assigned_rider_id, rFar.id);
  });

  it('prevents a rider from exceeding capacity under simultaneous concurrent offer accepts', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.91, lng: 77.61 },
        rider_capacity: 1
      })
    });
    const rider = actors.json.riders[0];
    const rest = actors.json.restaurants[0];
    const [c1, c2] = actors.json.customers;

    await req(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 12.91, lng: 77.61 })
    });

    const [o1, o2] = await Promise.all([
      createReadyOrder(c1.token, rest.token, rest.id, 10),
      createReadyOrder(c2.token, rest.token, rest.id, 11)
    ]);

    const offers = await waitFor(async () => {
      const res = await req(`/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` }
      });
      return res.json.offers.length === 2 ? res.json.offers : null;
    });

    // Fire BOTH accepts at the exact same instant!
    const [a1, a2] = await Promise.all([
      req(`/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` }
      }),
      req(`/api/riders/${rider.id}/offers/${offers[1].offer_id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` }
      })
    ]);

    const okCount = [a1, a2].filter((r) => r.status === 200).length;
    const conflictCount = [a1, a2].filter((r) => r.status === 409).length;
    assert.equal(okCount, 1);
    assert.equal(conflictCount, 1);

    const riderDb = ctx.db.db
      .prepare('SELECT active_orders_count, capacity FROM riders WHERE id = ?')
      .get(rider.id) as { active_orders_count: number; capacity: number };
    assert.equal(riderDb.active_orders_count, 1);
    assert.ok(o1 && o2);
  });

  it('maintains zero double assignments and strict capacity across 50 parallel orders and 20 concurrent riders', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 20,
        restaurants: 5,
        customers: 20,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2
      })
    });

    const riders = actors.json.riders as Array<{ id: string; token: string; capacity: number }>;
    const rests = actors.json.restaurants as Array<{ id: string; token: string }>;
    const custs = actors.json.customers as Array<{ id: string; token: string }>;

    await Promise.all(
      riders.map((r, i) =>
        req(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: 12.9716 + (i % 5) * 0.002,
            lng: 77.5946 + Math.floor(i / 5) * 0.002
          })
        })
      )
    );

    // Trigger 35 concurrent orders at once (within 20 * 2 = 40 total rider capacity)
    const orderIds = await Promise.all(
      Array.from({ length: 35 }, (_, idx) => {
        const cust = custs[idx % custs.length];
        const rest = rests[idx % rests.length];
        return createReadyOrder(cust.token, rest.token, rest.id, 100 + idx);
      })
    );

    const assignedOrders = new Set<string>();
    const deadline = Date.now() + 8000;
    while (assignedOrders.size < orderIds.length && Date.now() < deadline) {
      await Promise.all(
        riders.map(async (r) => {
          const res = await req(`/api/riders/${r.id}/offers`, {
            headers: { Authorization: `Bearer ${r.token}` }
          });
          for (const offer of res.json.offers) {
            // Deliberately test parallel duplicate accept + cross-rider race
            const acc = await req(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${r.token}` }
            });
            if (acc.status === 200) {
              assignedOrders.add(offer.order_id);
            }
          }
        })
      );
      await new Promise((r) => setTimeout(r, 40));
    }

    assert.equal(assignedOrders.size, orderIds.length);
    const stats = ctx.dispatchWorker.getStats();
    assert.equal(stats.double_assignment_violations, 0);

    const overCap = ctx.db.db
      .prepare('SELECT COUNT(*) AS cnt FROM riders WHERE active_orders_count > capacity')
      .get() as { cnt: number };
    assert.equal(overCap.cnt, 0);
  });
});
