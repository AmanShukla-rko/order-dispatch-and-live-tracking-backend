import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../app.js';
import { config } from '../config.js';
import { runMigrations } from '../db/migrate.js';
import { closeDb, sql } from '../db/pool.js';
import { signToken } from '../lib/auth.js';
import type { Point } from '../lib/geo.js';
import { signWebhook } from '../lib/signature.js';
import { WorkerRunner } from '../workers/runner.js';

const ORDERS = Number(process.env.SIM_ORDERS ?? 12);
const RIDERS_OVERRIDE = process.env.SIM_RIDERS === undefined ? null : Number(process.env.SIM_RIDERS);
const NEAR: Point = { lat: 12.9716, lng: 77.5946 };

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
}
interface SimpleActor {
  id: string;
  token: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(40);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main(): Promise<void> {
  if (!config.enableEval) throw new Error('The simulator needs ENABLE_EVAL=true and must not run with NODE_ENV=production');
  assert.ok(Number.isInteger(ORDERS) && ORDERS >= 1 && ORDERS <= 500, 'SIM_ORDERS must be between 1 and 500');
  if (RIDERS_OVERRIDE !== null) {
    assert.ok(Number.isInteger(RIDERS_OVERRIDE) && RIDERS_OVERRIDE >= 2 && RIDERS_OVERRIDE <= 500, 'SIM_RIDERS must be between 2 and 500');
  }

  const applied = await runMigrations(config.databaseUrl);
  if (applied.length > 0) console.log(`[sim] applied migrations: ${applied.join(', ')}`);

  const { app, hub } = await buildApp({ logger: false });
  const worker = new WorkerRunner(sql);
  hub.setDispatchWake(() => worker.wake());
  worker.start();
  await app.listen({ port: 0, host: '127.0.0.1', backlog: 4096 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP address');
  const base = `http://127.0.0.1:${address.port}`;

  interface ApiResult {
    status: number;
    body: any;
    text: string;
  }
  const api = async (path: string, init: RequestInit = {}): Promise<ApiResult> => {
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    let body: any = text;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        // Leave non-JSON responses (SSE, plain text) as text.
      }
    }
    return { status: response.status, body, text };
  };
  const jsonInit = (method: string, token: string | null, payload: unknown, extraHeaders: Record<string, string> = {}): RequestInit => ({
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  const must = async (path: string, init: RequestInit, expected: number | number[] = 200): Promise<any> => {
    const result = await api(path, init);
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!allowed.includes(result.status)) {
      throw new Error(`${init.method ?? 'GET'} ${path} returned ${result.status}: ${result.text.slice(0, 300)}`);
    }
    return result.body;
  };

  try {
    console.log(`[sim] API listening on ${base}`);
    const riderCount = RIDERS_OVERRIDE ?? Math.max(2, Math.ceil(ORDERS / 2) + 1);
    const riderCapacity = Math.min(20, Math.max(2, Math.ceil(ORDERS / riderCount)));
    const actors = (await must('/api/eval/actors', jsonInit('POST', null, {
      riders: riderCount,
      restaurants: 3,
      customers: 3,
      near: NEAR,
      rider_capacity: riderCapacity,
    }))) as { riders: RiderActor[]; restaurants: SimpleActor[]; customers: SimpleActor[] };
    const riderById = new Map(actors.riders.map((rider) => [rider.id, rider]));
    console.log(`[sim] actors: ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`);

    const menus = new Map<string, Array<{ id: string; name: string; price_minor: number }>>();
    for (const restaurant of actors.restaurants) {
      const menu = await must(`/api/restaurants/${restaurant.id}/menu`, { method: 'GET' });
      menus.set(restaurant.id, menu.items);
    }

    interface SimOrder {
      id: string;
      total: number;
      restaurantId: string;
      restaurantLat: number;
      restaurantLng: number;
      dropoffLat: number;
      dropoffLng: number;
      customerToken: string;
      restaurantToken: string;
    }
    const orders: SimOrder[] = [];
    const keys = new Set<string>();
    for (let i = 0; i < ORDERS; i += 1) {
      const customer = actors.customers[i % actors.customers.length];
      const restaurant = actors.restaurants[i % actors.restaurants.length];
      const items = menus.get(restaurant.id)!;
      const item = items[i % items.length];
      const key = `sim-${randomUUID()}`;
      keys.add(key);
      const payload = {
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: item.id, quantity: 1 + (i % 3) }],
      };
      const init = jsonInit('POST', customer.token, payload, { 'idempotency-key': key });
      const placed = await must('/api/orders', init, 201);
      if (i % 4 === 0) {
        const replay = await must('/api/orders', init, 201);
        assert.equal(replay.id, placed.id, 'idempotent replay returned a different order');
      }
      const detail = await must(`/api/orders/${placed.id}`, { method: 'GET', headers: { authorization: `Bearer ${customer.token}` } });
      orders.push({
        id: placed.id,
        total: placed.total,
        restaurantId: restaurant.id,
        restaurantLat: detail.restaurant.lat,
        restaurantLng: detail.restaurant.lng,
        dropoffLat: detail.dropoff.lat,
        dropoffLng: detail.dropoff.lng,
        customerToken: customer.token,
        restaurantToken: restaurant.token,
      });
    }
    console.log(`[sim] placed ${orders.length} orders (${keys.size} idempotency keys, ${Math.ceil(orders.length / 4)} replayed)`);

    const paid = await mapLimit(orders, 50, async (order) => {
      const event = { id: `evt_sim_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
      const raw = JSON.stringify(event);
      return api('/api/payments/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-signature': signWebhook(config.paymentWebhookSecret, Math.floor(Date.now() / 1000), raw) },
        body: raw,
      });
    });
    assert.ok(paid.every((result) => result.status === 200 && result.body.processed === true), 'every payment should be processed');

    await mapLimit(orders, 50, async (order) => {
      await must(`/api/orders/${order.id}/status`, jsonInit('POST', order.restaurantToken, { status: 'ACCEPTED' }));
      await must(`/api/orders/${order.id}/status`, jsonInit('POST', order.restaurantToken, { status: 'READY' }));
    });
    console.log('[sim] all orders paid, accepted and marked READY');

    const sample = orders[0];
    let sseText = '';
    let snapshotResolve: () => void = () => {};
    const snapshotSeen = new Promise<void>((resolve) => {
      snapshotResolve = resolve;
    });
    let sseFailure: unknown = null;
    const sseController = new AbortController();
    const sseDone = (async () => {
      try {
        const response = await fetch(`${base}/api/orders/${sample.id}/track?token=${encodeURIComponent(sample.customerToken)}`, {
          headers: { accept: 'text/event-stream' },
          signal: sseController.signal,
        });
        if (response.status !== 200 || !response.body) throw new Error(`SSE failed with ${response.status}`);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          sseText += decoder.decode(value, { stream: true });
          if (sseText.includes('event: snapshot')) snapshotResolve();
        }
      } catch (error) {
        if (!sseController.signal.aborted) sseFailure = error;
        snapshotResolve();
      }
    })();

    const assigned = new Set<string>();
    const offersSeen = new Set<string>();
    const acceptedBy = new Map<string, string>();
    const acceptDeadline = Date.now() + 60_000;
    while (assigned.size < orders.length && Date.now() < acceptDeadline) {
      const pendingOffers: Array<{ rider: RiderActor; offerId: string; orderId: string }> = [];
      const riderOffers = await mapLimit(actors.riders, 50, async (rider) => ({
        rider,
        result: await api(`/api/riders/${rider.id}/offers`, { method: 'GET', headers: { authorization: `Bearer ${rider.token}` } }),
      }));
      for (const { rider, result } of riderOffers) {
        if (result.status !== 200) continue;
        for (const offer of result.body.offers as Array<{ offer_id: string; order_id: string }>) {
          if (assigned.has(offer.order_id)) continue;
          pendingOffers.push({ rider, offerId: offer.offer_id, orderId: offer.order_id });
        }
      }
      let acceptedNow = 0;
      await mapLimit(pendingOffers, 50, async ({ rider, offerId, orderId }) => {
        offersSeen.add(offerId);
        const result = await api(`/api/riders/${rider.id}/offers/${offerId}/accept`, jsonInit('POST', rider.token, {}));
        if (result.status === 200) {
          assigned.add(orderId);
          acceptedBy.set(orderId, rider.id);
          acceptedNow += 1;
        }
      });
      if (assigned.size >= orders.length) break;
      if (acceptedNow === 0) await sleep(100);
    }
    assert.equal(assigned.size, orders.length, `only ${assigned.size}/${orders.length} orders were assigned to riders`);
    console.log(`[sim] dispatch offered and assigned ${assigned.size} orders (${offersSeen.size} offers seen)`);

    await Promise.race([
      snapshotSeen,
      sleep(5_000).then(() => {
        throw new Error('SSE snapshot was not received in time');
      }),
    ]);
    assert.equal(sseFailure, null, `SSE stream failed: ${String(sseFailure)}`);

    const deliverOrder = async (order: SimOrder): Promise<void> => {
      const riderId = acceptedBy.get(order.id)!;
      const rider = riderById.get(riderId)!;
      const pickup: Point = { lat: order.restaurantLat, lng: order.restaurantLng };
      const dropoff: Point = { lat: order.dropoffLat, lng: order.dropoffLng };
      const pingAt = async (fraction: number): Promise<void> => {
        const lat = pickup.lat + (dropoff.lat - pickup.lat) * fraction;
        const lng = pickup.lng + (dropoff.lng - pickup.lng) * fraction;
        await must(`/api/riders/${rider.id}/location`, jsonInit('POST', rider.token, { lat, lng, accuracy_m: 8 }));
      };
      await pingAt(0.25);
      await must(`/api/orders/${order.id}/status`, jsonInit('POST', rider.token, { status: 'PICKED_UP' }));
      await pingAt(0.6);
      await pingAt(0.95);
      await must(`/api/orders/${order.id}/status`, jsonInit('POST', rider.token, { status: 'DELIVERED' }));
    };

    await mapLimit(orders, 50, (order) => deliverOrder(order));
    await waitFor(() => sseText.includes('"to":"DELIVERED"'), 5_000, 'SSE DELIVERED event');
    await sleep(150);
    sseController.abort();
    await sseDone;

    const sseEvents = sseText
      .replace(/\r\n/g, '\n')
      .split('\n\n')
      .map((frame) => {
        const eventLine = frame.split('\n').find((line) => line.startsWith('event: '));
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
        let data: any = null;
        if (dataLine) {
          try {
            data = JSON.parse(dataLine.slice(6));
          } catch {
            data = dataLine.slice(6);
          }
        }
        return { event: eventLine?.slice(7), data };
      })
      .filter((frame) => frame.event);
    assert.ok(sseEvents.some((frame) => frame.event === 'snapshot'), 'SSE snapshot missing');
    assert.ok(sseEvents.some((frame) => frame.event === 'location' && typeof frame.data.eta_seconds === 'number'), 'SSE location event missing ETA');
    const seenTransitions = sseEvents.filter((frame) => frame.event === 'status').map((frame) => frame.data.to as string);
    assert.ok(seenTransitions.includes('PICKED_UP') && seenTransitions.includes('DELIVERED'), 'SSE did not stream both status transitions');
    console.log(`[sim] delivered all orders; sample SSE stream carried ${sseEvents.length} events (${[...new Set(sseEvents.map((f) => f.event))].join(', ')})`);

    const locationAnswer = await must('/api/support/ask', jsonInit('POST', sample.customerToken, { question: 'Where is my order?', order_id: sample.id }));
    const delayAnswer = await must('/api/support/ask', jsonInit('POST', sample.customerToken, { question: 'Why was my order late?', order_id: sample.id }));
    assert.equal(locationAnswer.grounded, true);
    assert.equal(locationAnswer.order_id, sample.id);
    assert.equal(locationAnswer.status, 'DELIVERED');
    assert.equal(delayAnswer.intent, 'delay');
    assert.equal(delayAnswer.order_id, sample.id);
    assert.ok(delayAnswer.delay && typeof delayAnswer.delay.reason === 'string');
    console.log(`[sim] support (location): ${locationAnswer.answer}`);
    console.log(`[sim] support (delay): ${delayAnswer.delay.reason} - ${delayAnswer.answer.slice(0, 160)}`);

    const [simAdmin] = await sql<{ id: string }[]>`
      INSERT INTO users (role, name, email)
      VALUES ('admin', 'Simulator Admin', ${`sim-admin-${randomUUID()}@tomato.local`})
      RETURNING id
    `;
    const adminToken = await signToken({ userId: simAdmin.id, role: 'admin', actorId: simAdmin.id, name: 'Simulator Admin' });
    const audit = await must('/api/ops/audit', { method: 'GET', headers: { authorization: `Bearer ${adminToken}` } });
    assert.deepEqual(audit.violations, [], 'dispatch invariants were violated');
    const delays = await must('/api/ops/delays', { method: 'GET', headers: { authorization: `Bearer ${adminToken}` } });
    const classifiedIds = new Set(delays.orders.map((entry: { order_id: string }) => entry.order_id));
    assert.ok(orders.every((order) => classifiedIds.has(order.id)), 'the delays dashboard missed some simulated orders');
    const delivered = await mapLimit(orders, 50, (order) =>
      must(`/api/orders/${order.id}`, { method: 'GET', headers: { authorization: `Bearer ${order.customerToken}` } }),
    );
    assert.ok(delivered.every((detail) => detail.status === 'DELIVERED'), 'not every order reached DELIVERED');
    assert.ok(delivered.every((detail) => detail.rider_id !== null), 'not every delivered order kept its rider reference');

    const summary = {
      orders: orders.length,
      delivered: delivered.length,
      riders: actors.riders.length,
      offers_accepted: acceptedBy.size,
      sse_events: sseEvents.length,
      support_delay_reason: delayAnswer.delay.reason,
      audit_ok: audit.ok,
      delays_by_reason: delays.totals.by_reason,
    };
    console.log(`[sim] PASS ${JSON.stringify(summary)}`);
  } finally {
    await worker.stop().catch(() => {});
    await app.close().catch(() => {});
    await closeDb().catch(() => {});
  }
}

main().catch((error) => {
  console.error('[sim] FAILED', error);
  process.exitCode = 1;
});
