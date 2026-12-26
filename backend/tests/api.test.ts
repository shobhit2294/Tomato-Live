import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createTomatoApp, type TomatoAppContext } from '../src/app.js';

function signWebhook(body: unknown, secret: string, timestampSec = Math.floor(Date.now() / 1000)) {
  const raw = JSON.stringify(body);
  const v1 = crypto.createHmac('sha256', secret).update(`${timestampSec}.${raw}`).digest('hex');
  return { raw, signature: `t=${timestampSec},v1=${v1}` };
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 4000, stepMs = 40): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Tomato Live API — Auth, State Machine, Idempotency, Geo, Webhooks, SSE, Support, Bonus', () => {
  let ctx: TomatoAppContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    ctx = createTomatoApp({
      dbPath: ':memory:',
      paymentWebhookSecret: 'whsec_aiopen_r2_test',
      enableEvalHooks: true,
      offerTimeoutMs: 3000,
      riderOfflineMs: 60_000,
      rateLimitEnabled: true
    });
    ctx.startBackground();
    server = http.createServer(ctx.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    ctx.shutdown();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function req(path: string, init: RequestInit = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers ?? {})
      }
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    return { status: res.status, headers: res.headers, json };
  }

  it('serves OpenAPI docs at /docs and /openapi.json and health check', async () => {
    const spec = await req('/openapi.json');
    assert.equal(spec.status, 200);
    assert.equal(spec.json.openapi, '3.0.3');
    assert.ok(spec.json.paths['/api/orders']);

    const docsRes = await fetch(`${baseUrl}/docs/`);
    assert.equal(docsRes.status, 200);
    const html = await docsRes.text();
    assert.ok(html.toLowerCase().includes('swagger'));
  });

  it('supports auth registration, login, validation, and consistent error format', async () => {
    const reg = await req('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Alice',
        email: 'alice@example.com',
        password: 'password123',
        role: 'customer'
      })
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.json.token);

    const login = await req('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@example.com', password: 'password123' })
    });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.role, 'customer');

    const unauth = await req('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ restaurant_id: 'rest_x', total: 100 })
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.error.code, 'UNAUTHORIZED');

    const badValidation = await req('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${login.json.token}` },
      body: JSON.stringify({ restaurant_id: 'rest_x', items: [] })
    });
    assert.equal(badValidation.status, 400);
    assert.equal(badValidation.json.error.code, 'VALIDATION_ERROR');
  });

  it('enforces idempotent order creation under concurrent retries and rejects key reuse conflicts', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2
      })
    });
    assert.equal(actors.status, 201);
    const cust = actors.json.customers[0];
    const rest = actors.json.restaurants[0];

    const key = 'idem-concurrent-key-1';
    const body = JSON.stringify({
      restaurant_id: rest.id,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }]
    });

    const [r1, r2, r3] = await Promise.all([
      req('/api/orders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': key },
        body
      }),
      req('/api/orders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': key },
        body
      }),
      req('/api/orders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': key },
        body
      })
    ]);

    assert.equal(r1.json.id, r2.json.id);
    assert.equal(r2.json.id, r3.json.id);
    assert.equal(r1.json.total, 240);
    assert.equal(r1.json.status, 'PLACED');

    const conflict = await req('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': key },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Different Dish', quantity: 1, price: 999 }]
      })
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'IDEMPOTENCY_CONFLICT');
  });

  it('rejects forged/expired webhooks, verifies HMAC raw body, processes idempotently, and enforces payment before accept', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2
      })
    });
    const cust = actors.json.customers[0];
    const rest = actors.json.restaurants[0];

    const created = await req('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'pay-test-1' },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 1, price: 350 }]
      })
    });
    assert.equal(created.status, 201);
    const orderId = created.json.id;

    // Attempt ACCEPTED before payment -> must fail!
    const prePayAccept = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' })
    });
    assert.equal(prePayAccept.status, 409);
    assert.equal(prePayAccept.json.error.code, 'PAYMENT_REQUIRED');

    // Attempt PLACED -> READY -> must fail!
    const skipAccept = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' })
    });
    assert.equal(skipAccept.status, 409);

    const webhookBody = {
      id: 'evt_pay_001',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 350 }
    };

    // Forged signature -> 401
    const forged = await req('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}` },
      body: JSON.stringify(webhookBody)
    });
    assert.equal(forged.status, 401);
    assert.equal(forged.json.error.code, 'INVALID_WEBHOOK_SIGNATURE');

    // Expired timestamp replay -> 401
    const stale = signWebhook(webhookBody, 'whsec_aiopen_r2_test', Math.floor(Date.now() / 1000) - 900);
    const staleRes = await req('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': stale.signature },
      body: stale.raw
    });
    assert.equal(staleRes.status, 401);
    assert.equal(staleRes.json.error.code, 'WEBHOOK_TIMESTAMP_EXPIRED');

    // Valid webhook with text/plain Content-Type (exact raw bytes preserved!) -> accepts order
    const valid = signWebhook(webhookBody, 'whsec_aiopen_r2_test');
    const rawOkRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Signature': valid.signature },
      body: valid.raw
    });
    const okRes = { status: rawOkRes.status, json: await rawOkRes.json() };
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.order.status, 'ACCEPTED');

    // Move order to READY, then replay SAME webhook id -> must NOT reset to ACCEPTED!
    const readyRes = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' })
    });
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.json.status, 'READY');

    const replayValid = signWebhook(webhookBody, 'whsec_aiopen_r2_test');
    const replayRes = await req('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': replayValid.signature },
      body: replayValid.raw
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.json.idempotent, true);
    assert.equal(replayRes.json.order.status, 'READY');

    // Clean up Test 4 order so it doesn't stay READY for later tests
    const cancelRes = await req(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cust.token}` },
      body: JSON.stringify({ status: 'CANCELLED', reason: 'Test cleanup' })
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.status, 'CANCELLED');
  });

  it('streams SSE tracking updates with ETA changes and supports full lifecycle + AI support grounding', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2
      })
    });
    const cust = actors.json.customers[0];
    const rest = actors.json.restaurants[0];
    const rider = actors.json.riders[0];

    // Ping rider online near restaurant
    const ping1 = await req(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 12.972, lng: 77.595, speed_kmh: 25 })
    });
    assert.equal(ping1.status, 200);
    assert.equal(ping1.json.status, 'ONLINE');

    const order = await req('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': 'sse-order-1' },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Thali', quantity: 1, price: 290 }],
        dropoff: { lat: 12.985, lng: 77.605 }
      })
    });
    const orderId = order.json.id;

    // Open SSE tracking stream
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${cust.token}` },
      signal: sseAbort.signal
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));

    const receivedEvents: Array<Record<string, unknown>> = [];
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const pump = (async () => {
      let buf = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) {
              receivedEvents.push(JSON.parse(dataLine.slice(6)));
            }
          }
        }
      } catch {
        // Expected on abort
      }
    })();

    // Pay -> READY -> Rider Accept -> Move Rider -> PICKED_UP -> Move Rider -> DELIVERED
    try {
      const payBody = { id: `evt_${Date.now()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 290 } };
      const signed = signWebhook(payBody, 'whsec_aiopen_r2_test');
      await req('/api/payments/webhook', {
        method: 'POST',
        headers: { 'X-Signature': signed.signature },
        body: signed.raw
      });

      await req(`/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' })
      });

      const offer = await waitFor(async () => {
        const r = await req(`/api/riders/${rider.id}/offers`, {
          headers: { Authorization: `Bearer ${rider.token}` }
        });
        return r.json.offers.find((o: { order_id: string }) => o.order_id === orderId) ?? null;
      });
      assert.equal(offer.order_id, orderId);

      const acc = await req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` }
      });
      assert.equal(acc.status, 200);

      await req(`/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'PICKED_UP' })
      });

      // Cannot cancel after PICKED_UP!
      const badCancel = await req(`/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}` },
        body: JSON.stringify({ status: 'CANCELLED' })
      });
      assert.equal(badCancel.status, 409);
      assert.equal(badCancel.json.error.code, 'ORDER_NOT_CANCELLABLE');

      // Ping rider closer to dropoff -> should emit RIDER_LOCATION with smaller ETA
      await req(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 12.981, lng: 77.601, speed_kmh: 30 })
      });

      // AI support grounded query while in transit
      const support = await req('/api/support/ask', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}` },
        body: JSON.stringify({ order_id: orderId, question: 'Where is my order and why is it late?' })
      });
      assert.equal(support.status, 200);
      assert.equal(support.json.grounded, true);
      assert.equal(support.json.status, 'PICKED_UP');
      assert.ok(support.json.tool_calls.length >= 3);
      assert.ok(support.json.answer.includes('PICKED_UP'));

      // Unknown order query -> must not invent a status
      const unknownSupport = await req('/api/support/ask', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}` },
        body: JSON.stringify({ order_id: 'ord_does_not_exist', question: 'Where is my order?' })
      });
      assert.equal(unknownSupport.status, 200);
      assert.equal(unknownSupport.json.status, null);

      // Complete delivery
      const deliv = await req(`/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ status: 'DELIVERED' })
      });
      assert.equal(deliv.status, 200);
      assert.equal(deliv.json.status, 'DELIVERED');

      await waitFor(async () => (receivedEvents.some((e) => e.status === 'DELIVERED') ? true : null));
    } finally {
      sseAbort.abort();
      await pump;
    }

    assert.ok(receivedEvents.some((e) => e.type === 'TRACKING_SNAPSHOT'));
    assert.ok(receivedEvents.some((e) => e.type === 'RIDER_LOCATION'));
    assert.ok(receivedEvents.some((e) => e.status === 'DELIVERED' && e.eta_seconds === 0));
  });

  it('marks riders offline after 60s of silence and excludes them from nearest-rider queries', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 13.0, lng: 77.6 }
      })
    });
    const rider = actors.json.riders[0];

    const pingTime = Date.now() - 65_000;
    ctx.geo.updatePing(rider.id, 13.0, 77.6, { now: pingTime });

    const matches = ctx.geo.findNearestWithinRadius(13.0, 77.6, 5000, Date.now());
    assert.equal(matches.some((m) => m.riderId === rider.id), false);

    const statusAfter = ctx.geo.getRiderLocation(rider.id, Date.now());
    assert.equal(statusAfter?.status, 'OFFLINE');
  });

  it('enforces route batching when 2 compatible orders share a nearby route and capacity >= 2', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.92, lng: 77.62 },
        rider_capacity: 2
      })
    });
    const rider = actors.json.riders[0];
    const rest = actors.json.restaurants[0];
    const c1 = actors.json.customers[0];
    const c2 = actors.json.customers[1];

    await req(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: 12.92, lng: 77.62 })
    });

    const placeAndReady = async (cust: { token: string }, idx: number) => {
      const o = await req('/api/orders', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': `batch-${Date.now()}-${idx}` },
        body: JSON.stringify({
          restaurant_id: rest.id,
          items: [{ name: 'Roll', quantity: 1, price: 180 }],
          dropoff: { lat: 12.93, lng: 77.63 }
        })
      });
      const wb = { id: `evt_b_${Date.now()}_${idx}`, type: 'payment.succeeded', data: { order_id: o.json.id, amount: 180 } };
      const s = signWebhook(wb, 'whsec_aiopen_r2_test');
      await req('/api/payments/webhook', { method: 'POST', headers: { 'X-Signature': s.signature }, body: s.raw });
      await req(`/api/orders/${o.json.id}/status`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rest.token}` },
        body: JSON.stringify({ status: 'READY' })
      });
      return o.json.id as string;
    };

    const ord1 = await placeAndReady(c1, 1);
    const off1 = await waitFor(async () => {
      const r = await req(`/api/riders/${rider.id}/offers`, { headers: { Authorization: `Bearer ${rider.token}` } });
      return r.json.offers.find((x: { order_id: string }) => x.order_id === ord1) ?? null;
    });
    await req(`/api/riders/${rider.id}/offers/${off1.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` }
    });

    const ord2 = await placeAndReady(c2, 2);
    const off2 = await waitFor(async () => {
      const r = await req(`/api/riders/${rider.id}/offers`, { headers: { Authorization: `Bearer ${rider.token}` } });
      return r.json.offers.find((x: { order_id: string }) => x.order_id === ord2) ?? null;
    });
    assert.equal(off2.batched, true);
    const acc2 = await req(`/api/riders/${rider.id}/offers/${off2.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` }
    });
    assert.equal(acc2.status, 200);
    assert.equal(acc2.json.order.batched_with_order_id, ord1);
  });

  it('enforces per-rider rate limit with 429 and X-RateLimit headers', async () => {
    const actors = await req('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 1, restaurants: 0, customers: 0, near: { lat: 12.95, lng: 77.55 } })
    });
    const rider = actors.json.riders[0];

    let got429 = false;
    for (let i = 0; i < 125; i++) {
      const res = await req(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({ lat: 12.95, lng: 77.55 })
      });
      if (res.status === 429) {
        assert.equal(res.json.error.code, 'RATE_LIMIT_EXCEEDED');
        assert.ok(res.headers.get('retry-after'));
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true);
  });
});
