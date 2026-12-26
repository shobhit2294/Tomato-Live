import crypto from 'node:crypto';
import http from 'node:http';
import { createTomatoApp, type TomatoAppContext } from '../app.js';

interface CliArgs {
  orders: number;
  riders: number;
  restaurants: number;
  customers: number;
  capacity: number;
  tickMs: number;
  baseUrl?: string;
}

function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  const map = new Map<string, string>();
  for (const a of args) {
    const m = /^--([^=]+)=(.+)$/.exec(a);
    if (m) map.set(m[1], m[2]);
  }
  return {
    orders: Number(map.get('orders') ?? 200),
    riders: Number(map.get('riders') ?? 100),
    restaurants: Number(map.get('restaurants') ?? 12),
    customers: Number(map.get('customers') ?? 60),
    capacity: Number(map.get('capacity') ?? 2),
    tickMs: Number(map.get('tick-ms') ?? 300),
    baseUrl: map.get('url') ?? process.env.BASE_URL
  };
}

function signWebhook(body: unknown, secret: string) {
  const raw = JSON.stringify(body);
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return { raw, signature: `t=${t},v1=${v1}` };
}

async function runSimulation() {
  const cfg = parseArgs();
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

  let ctx: TomatoAppContext | null = null;
  let server: http.Server | null = null;
  let baseUrl = cfg.baseUrl;

  if (!baseUrl) {
    ctx = createTomatoApp({
      dbPath: ':memory:',
      paymentWebhookSecret: webhookSecret,
      enableEvalHooks: true,
      offerTimeoutMs: 5000,
      riderOfflineMs: 60_000,
      rateLimitEnabled: false
    });
    ctx.startBackground();
    const srv = http.createServer(ctx.app);
    server = srv;
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    console.log(`[sim] Booted embedded Tomato Live API at ${baseUrl}`);
  } else {
    console.log(`[sim] Targeting running server at ${baseUrl}`);
  }

  const req = async <T = any>(path: string, init: RequestInit = {}): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) }
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
  };

  const startedAt = Date.now();
  const center = { lat: 12.9716, lng: 77.5946 };

  // 1. Spawn 100 riders, 12 restaurants, 60 customers
  const actorsRes = await req<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string; location: { lat: number; lng: number } }>;
    customers: Array<{ id: string; token: string; location: { lat: number; lng: number } }>;
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: cfg.riders,
      restaurants: cfg.restaurants,
      customers: cfg.customers,
      near: center,
      rider_capacity: cfg.capacity
    })
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed spawning actors: ${JSON.stringify(actorsRes)}`);
  }

  const { riders, restaurants, customers } = actorsRes.json;
  console.log(`[sim] Spawned ${riders.length} riders (cap=${cfg.capacity}), ${restaurants.length} restaurants, ${customers.length} customers`);

  // Track rider positions locally for realistic movement
  const riderPos = new Map(
    riders.map((r, i) => {
      const angle = (i * 137.5 * Math.PI) / 180;
      const dist = 0.002 + (i % 15) * 0.0012;
      return [
        r.id,
        {
          lat: center.lat + Math.cos(angle) * dist,
          lng: center.lng + Math.sin(angle) * dist
        }
      ];
    })
  );

  // Initial ping for all 100 riders
  await Promise.all(
    riders.map((r) => {
      const pos = riderPos.get(r.id)!;
      return req(`/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${r.token}` },
        body: JSON.stringify({ lat: pos.lat, lng: pos.lng, speed_kmh: 26 })
      });
    })
  );

  interface SimOrderState {
    id: string;
    restToken: string;
    custToken: string;
    riderId?: string;
    riderToken?: string;
    status: string;
    pickup: { lat: number; lng: number };
    dropoff: { lat: number; lng: number };
  }

  const ordersMap = new Map<string, SimOrderState>();
  const riderById = new Map(riders.map((r) => [r.id, r]));

  // 2. Create, pay, and mark READY 200 orders in realistic concurrent waves
  const waveSize = 25;
  for (let offset = 0; offset < cfg.orders; offset += waveSize) {
    const chunk = Math.min(waveSize, cfg.orders - offset);
    await Promise.all(
      Array.from({ length: chunk }, async (_, j) => {
        const idx = offset + j;
        const cust = customers[idx % customers.length];
        const rest = restaurants[idx % restaurants.length];
        const created = await req<any>('/api/orders', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cust.token}`,
            'Idempotency-Key': `sim_${startedAt}_${idx}`
          },
          body: JSON.stringify({
            restaurant_id: rest.id,
            items: [{ name: `Sim Meal #${idx + 1}`, quantity: 1, price: 220 + (idx % 5) * 30 }],
            dropoff: cust.location
          })
        });
        if (created.status !== 201) {
          throw new Error(`Order create failed: ${JSON.stringify(created)}`);
        }

        const order = created.json;
        const wb = {
          id: `evt_sim_${order.id}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: order.total }
        };
        const signed = signWebhook(wb, webhookSecret);
        await req('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': signed.signature },
          body: signed.raw
        });

        await req(`/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' })
        });

        ordersMap.set(order.id, {
          id: order.id,
          restToken: rest.token,
          custToken: cust.token,
          status: 'READY',
          pickup: order.pickup,
          dropoff: order.dropoff
        });
      })
    );
  }
  console.log(`[sim] Created, paid, and marked READY ${ordersMap.size} orders`);

  // 3. Drive moving riders: accept offers, move toward pickup -> PICKED_UP -> move toward dropoff -> DELIVERED
  let deliveredCount = 0;
  let totalPings = riders.length;
  let totalAcceptAttempts = 0;
  let totalAccepted = 0;
  const maxWaitMs = 90_000;

  while (deliveredCount < cfg.orders && Date.now() - startedAt < maxWaitMs) {
    // Poll offers and accept across all riders
    await Promise.all(
      riders.map(async (r) => {
        const offersRes = await req<{ offers: Array<{ offer_id: string; order_id: string }> }>(
          `/api/riders/${r.id}/offers`,
          { headers: { Authorization: `Bearer ${r.token}` } }
        );
        for (const off of offersRes.json?.offers ?? []) {
          totalAcceptAttempts++;
          const acc = await req<any>(`/api/riders/${r.id}/offers/${off.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` }
          });
          if (acc.status === 200) {
            totalAccepted++;
            const o = ordersMap.get(off.order_id);
            if (o) {
              o.riderId = r.id;
              o.riderToken = r.token;
            }
          }
        }
      })
    );

    // Move all 100 riders & advance assigned orders
    const activeByRider = new Map<string, SimOrderState>();
    for (const o of ordersMap.values()) {
      if (o.riderId && (o.status === 'READY' || o.status === 'PICKED_UP') && !activeByRider.has(o.riderId)) {
        activeByRider.set(o.riderId, o);
      }
    }

    await Promise.all(
      riders.map(async (r, idx) => {
        const pos = riderPos.get(r.id)!;
        const targetOrder = activeByRider.get(r.id);

        if (targetOrder) {
          const target = targetOrder.status === 'READY' ? targetOrder.pickup : targetOrder.dropoff;
          pos.lat = pos.lat + (target.lat - pos.lat) * 0.65;
          pos.lng = pos.lng + (target.lng - pos.lng) * 0.65;
        } else {
          const jitter = ((idx % 2 === 0 ? 1 : -1) * 0.0004);
          pos.lat += jitter;
          pos.lng -= jitter;
        }

        totalPings++;
        await req(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({ lat: pos.lat, lng: pos.lng, speed_kmh: 28 })
        });
      })
    );

    // Transition READY -> PICKED_UP -> DELIVERED for assigned orders
    const transitionTasks: Array<Promise<void>> = [];
    for (const o of ordersMap.values()) {
      if (!o.riderId || !o.riderToken) continue;
      if (o.status === 'READY') {
        const tok = o.riderToken;
        transitionTasks.push(
          req(`/api/orders/${o.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${tok}` },
            body: JSON.stringify({ status: 'PICKED_UP' })
          }).then((res) => {
            if (res.status === 200) o.status = 'PICKED_UP';
          })
        );
      } else if (o.status === 'PICKED_UP') {
        const tok = o.riderToken;
        transitionTasks.push(
          req(`/api/orders/${o.id}/status`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${tok}` },
            body: JSON.stringify({ status: 'DELIVERED' })
          }).then((res) => {
            if (res.status === 200) {
              o.status = 'DELIVERED';
              deliveredCount++;
            }
          })
        );
      }
    }
    await Promise.all(transitionTasks);

    await new Promise((r) => setTimeout(r, cfg.tickMs));
  }

  const health = await req<any>('/api/health');
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);

  console.log('\n=== Tomato Live Simulation Summary ===');
  console.log(`Elapsed time:              ${elapsedSec}s`);
  console.log(`Orders delivered:          ${deliveredCount} / ${cfg.orders}`);
  console.log(`Riders simulated:          ${riders.length} (total pings: ${totalPings})`);
  console.log(`Offer accepts succeeded:   ${totalAccepted} (attempts: ${totalAcceptAttempts})`);
  console.log(`Batched route assignments: ${health.json.dispatch_stats.total_batched_assignments}`);
  console.log(`Double assignment errors:  ${health.json.dispatch_stats.double_assignment_violations}`);

  if (server && ctx) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    ctx.shutdown();
  }

  if (deliveredCount < cfg.orders || health.json.dispatch_stats.double_assignment_violations > 0) {
    process.exit(1);
  }
}

runSimulation().catch((err) => {
  console.error('[sim] Fatal error:', err);
  process.exit(1);
});
