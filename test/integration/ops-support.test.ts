import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, sql } from '../../src/db/pool.js';
import { offsetPoint } from '../../src/lib/geo.js';
import { processDueJobs } from '../../src/modules/dispatch/service.js';
import {
  NEAR,
  createAdmin,
  createCustomer,
  createRestaurant,
  createRider,
  readyOrder,
  request,
  resetDb,
} from '../helpers.js';

let app: FastifyInstance;

beforeAll(async () => {
  await runMigrations(config.databaseUrl);
  ({ app } = await buildApp({ logger: false }));
  await app.ready();
});

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

describe('restaurant discovery', () => {
  it('lists restaurants and returns 404 for unknown or malformed menu ids', async () => {
    const restaurant = await createRestaurant('Menu Kitchen');
    const list = await request(app, 'GET', '/api/restaurants');
    expect(list.status).toBe(200);
    expect(list.body.restaurants.map((row: { id: string }) => row.id)).toContain(restaurant.id);

    const menu = await request(app, 'GET', `/api/restaurants/${restaurant.id}/menu`);
    expect(menu.status).toBe(200);
    expect(menu.body.items.length).toBe(5);
    expect(menu.body.items[0]).toMatchObject({
      id: expect.any(String),
      name: expect.any(String),
      price: expect.any(Number),
      price_minor: expect.any(Number),
      is_available: true,
    });

    expect((await request(app, 'GET', '/api/restaurants/not-a-uuid/menu')).status).toBe(404);
    expect((await request(app, 'GET', '/api/restaurants/00000000-0000-4000-8000-000000000000/menu')).status).toBe(404);
  });
});

describe('support agent', () => {
  it('answers a location question from the live order, rider ping and ETA', async () => {
    const customer = await createCustomer('Support Customer', NEAR, 800);
    const restaurant = await createRestaurant();
    const rider = await createRider('Speedy Rider', NEAR, 2);
    const order = await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);
    const offers = await request(app, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    const accepted = await request(app, 'POST', `/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`, {
      token: rider.token,
      payload: {},
    });
    expect(accepted.status).toBe(200);
    const pingPoint = offsetPoint(NEAR, 150, 0);
    await request(app, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      payload: { lat: pingPoint.lat, lng: pingPoint.lng, accuracy_m: 5 },
    });
    const detail = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });

    const ask = await request(app, 'POST', '/api/support/ask', {
      token: customer.token,
      payload: { question: 'Where is my order right now?' },
    });
    expect(ask.status).toBe(200);
    expect(ask.body).toMatchObject({
      intent: 'location',
      grounded: true,
      order_id: order.id,
      status: 'READY',
      delay: null,
      facts: {
        order_found: true,
        status: 'READY',
        payment_status: 'PAID',
        rider_id: rider.id,
        eta_seconds: detail.body.eta_seconds,
        promised_at: detail.body.promised_at,
      },
      tools_called: ['find_recent_order', 'get_order', 'get_payment', 'get_eta', 'get_rider_location'],
    });
    expect(ask.body.facts.eta_seconds).toBeGreaterThan(0);
    expect(ask.body.facts.rider_location).toMatchObject({
      rider_id: rider.id,
      name: 'Speedy Rider',
      online: true,
    });
    expect(ask.body.facts.rider_location.lat).toBeCloseTo(pingPoint.lat, 5);
    expect(ask.body.answer).toContain(`Order ${order.id} is currently READY.`);
    expect(ask.body.answer).toContain('Speedy Rider');
    expect(ask.body.answer).toContain('ETA is about');
    expect(ask.body.answer).toContain('minutes');
  });

  it('explains lateness using lifecycle evidence and stores the classification', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await readyOrder(app, customer, restaurant);
    await sql`UPDATE orders SET promised_at = clock_timestamp() - interval '5 minutes' WHERE id = ${order.id}`;

    const firstAsk = await request(app, 'POST', '/api/support/ask', {
      token: customer.token,
      payload: { question: 'Why is my order late?' },
    });
    expect(firstAsk.status).toBe(200);
    expect(firstAsk.body.intent).toBe('delay');
    expect(firstAsk.body.grounded).toBe(true);
    expect(firstAsk.body.order_id).toBe(order.id);
    expect(firstAsk.body.status).toBe('READY');
    expect(firstAsk.body.delay).toMatchObject({
      is_late: true,
      reason: 'NO_RIDER_AVAILABLE',
      promised_at: expect.any(String),
    });
    expect(firstAsk.body.delay.minutes_late).toBeGreaterThanOrEqual(5);
    expect(firstAsk.body.delay.summary).toContain('no nearby rider with free capacity');
    expect(firstAsk.body.tools_called).toContain('get_timeline');
    expect(firstAsk.body.tools_called).toContain('classify_delay');
    expect(firstAsk.body.answer).toContain(firstAsk.body.delay.summary);
    expect(firstAsk.body.facts.status).toBe('READY');

    const [stored] = await sql<{ reason: string; is_late: boolean; minutes_late: number }[]>`
      SELECT reason, is_late, minutes_late FROM delay_classifications WHERE order_id = ${order.id}
    `;
    expect(stored).toMatchObject({ reason: 'NO_RIDER_AVAILABLE', is_late: true });
    expect(stored.minutes_late).toBeGreaterThanOrEqual(5);

    await createRider('Offer Waiting Rider', NEAR, 2);
    await processDueJobs(sql, 50);
    const secondAsk = await request(app, 'POST', '/api/support/ask', {
      token: customer.token,
      payload: { question: 'Why is my order taking so long?' },
    });
    expect(secondAsk.status).toBe(200);
    expect(secondAsk.body.intent).toBe('delay');
    expect(secondAsk.body.delay.reason).toBe('AWAITING_RIDER_RESPONSE');
    expect(secondAsk.body.delay.summary).toContain('waiting for a rider to respond');
    const [updated] = await sql<{ reason: string }[]>`
      SELECT reason FROM delay_classifications WHERE order_id = ${order.id}
    `;
    expect(updated.reason).toBe('AWAITING_RIDER_RESPONSE');
  });

  it('never exposes another customer order and refuses to guess', async () => {
    const customer = await createCustomer('Owner');
    const stranger = await createCustomer('Stranger');
    const newcomer = await createCustomer('Newcomer');
    const restaurant = await createRestaurant();
    const rider = await createRider('Private Rider', NEAR);
    const order = await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);
    const offers = await request(app, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    await request(app, 'POST', `/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`, {
      token: rider.token,
      payload: {},
    });
    await request(app, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      payload: { lat: NEAR.lat, lng: NEAR.lng },
    });

    const probe = await request(app, 'POST', '/api/support/ask', {
      token: stranger.token,
      payload: { question: `Why is order ${order.id} late?`, order_id: order.id },
    });
    expect(probe.status).toBe(200);
    expect(probe.body).toMatchObject({
      grounded: true,
      order_id: order.id,
      status: null,
      delay: null,
      facts: {
        order_found: false,
        status: null,
        payment_status: null,
        rider_id: null,
        rider_location: null,
        eta_seconds: null,
      },
    });
    expect(probe.body.answer).toContain('could not find order');
    expect(probe.body.answer).not.toContain('Private Rider');
    expect(probe.body.tools_called).toEqual(['get_order']);

    const noOrders = await request(app, 'POST', '/api/support/ask', {
      token: newcomer.token,
      payload: { question: 'Where is my order?' },
    });
    expect(noOrders.status).toBe(200);
    expect(noOrders.body.order_id).toBeNull();
    expect(noOrders.body.facts.order_found).toBe(false);
    expect(noOrders.body.answer).toContain('could not find an order');
    expect(noOrders.body.tools_called).toEqual(['find_recent_order', 'get_order']);

    const [stored] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM delay_classifications`;
    expect(stored.n).toBe(0);
  });

  it('requires a customer or admin token and a non-empty question', async () => {
    const restaurant = await createRestaurant();
    const customer = await createCustomer();

    const anonymous = await request(app, 'POST', '/api/support/ask', { payload: { question: 'Where is my order?' } });
    expect(anonymous.status).toBe(401);

    const asRestaurant = await request(app, 'POST', '/api/support/ask', {
      token: restaurant.token,
      payload: { question: 'Where is my order?' },
    });
    expect(asRestaurant.status).toBe(403);

    const empty = await request(app, 'POST', '/api/support/ask', {
      token: customer.token,
      payload: { question: '   ' },
    });
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('ops endpoints', () => {
  it('classifies recent orders for the delays dashboard', async () => {
    const admin = await createAdmin();
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await readyOrder(app, customer, restaurant);
    await sql`UPDATE orders SET promised_at = clock_timestamp() - interval '10 minutes' WHERE id = ${order.id}`;

    const denied = await request(app, 'GET', '/api/ops/delays', { token: customer.token });
    expect(denied.status).toBe(403);

    const response = await request(app, 'GET', '/api/ops/delays?window_minutes=60', { token: admin.token });
    expect(response.status).toBe(200);
    expect(response.body.window_minutes).toBe(60);
    expect(response.body.totals.orders).toBe(1);
    expect(response.body.totals.late).toBe(1);
    expect(response.body.totals.by_reason.NO_RIDER_AVAILABLE).toBe(1);
    expect(response.body.orders[0]).toMatchObject({
      order_id: order.id,
      status: 'READY',
      is_late: true,
      reason: 'NO_RIDER_AVAILABLE',
    });
    expect(response.body.orders[0].minutes_late).toBeGreaterThanOrEqual(10);
    expect(response.body.orders[0].summary).toContain('no nearby rider');
  });

  it('reports waiting demand and free rider capacity per pickup cell', async () => {
    const admin = await createAdmin();
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    await createRider('Surge Rider', NEAR, 3);
    for (let i = 0; i < 3; i += 1) await readyOrder(app, customer, restaurant);

    const response = await request(app, 'GET', '/api/ops/surge', { token: admin.token });
    expect(response.status).toBe(200);
    expect(response.body.surge_enabled).toBe(true);
    const cell = response.body.cells.find(
      (entry: { lat: number; lng: number }) => Math.abs(entry.lat - 12.97) < 0.001 && Math.abs(entry.lng - 77.59) < 0.001,
    );
    expect(cell).toMatchObject({ waiting: 3, free_slots: 3, multiplier: 1.25 });
    expect(cell.oldest_ready_at).toEqual(expect.any(String));

    const denied = await request(app, 'GET', '/api/ops/surge', { token: customer.token });
    expect(denied.status).toBe(403);
  });

  it('reports a clean audit on healthy state and flags injected counter drift', async () => {
    const admin = await createAdmin();
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    await createRider('Clean Rider', NEAR, 2);
    await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);

    const clean = await request(app, 'GET', '/api/ops/audit', { token: admin.token });
    expect(clean.status).toBe(200);
    expect(clean.body).toMatchObject({ ok: true, violations: [] });

    await sql`UPDATE riders SET reserved_count = 0 WHERE name = 'Clean Rider'`;
    const dirty = await request(app, 'GET', '/api/ops/audit', { token: admin.token });
    expect(dirty.status).toBe(200);
    expect(dirty.body.ok).toBe(false);
    expect(dirty.body.violations.map((entry: { type: string }) => entry.type)).toContain('rider_counter_mismatch');
  });
});
