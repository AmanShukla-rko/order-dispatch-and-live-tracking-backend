import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, sql } from '../../src/db/pool.js';
import {
  NEAR,
  changeStatus,
  createCustomer,
  createRestaurant,
  createRider,
  getMenu,
  makeIdempotencyKey,
  payOrder,
  placeOrder,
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

describe('auth', () => {
  it('registers, logs in and returns the role profile', async () => {
    const email = `Rider.Reg-${Date.now()}@Example.com`;
    const reg = await request(app, 'POST', '/api/auth/register', {
      payload: {
        role: 'rider',
        name: 'Asha Rider',
        email,
        password: 'a-good-password',
        phone: '+91 90000 00000',
        capacity: 3,
      },
    });
    expect(reg.status).toBe(201);
    expect(reg.body.token_type).toBe('Bearer');
    expect(reg.body.user).toMatchObject({ role: 'rider', name: 'Asha Rider', email: email.toLowerCase() });
    expect(reg.body.user.actor_id).toBeTruthy();

    const duplicate = await request(app, 'POST', '/api/auth/register', {
      payload: { role: 'customer', name: 'Someone', email: email.toUpperCase(), password: 'a-good-password' },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('EMAIL_TAKEN');

    const login = await request(app, 'POST', '/api/auth/login', {
      payload: { email: email.toLowerCase(), password: 'a-good-password' },
    });
    expect(login.status).toBe(200);
    expect(login.body.user.actor_id).toBe(reg.body.user.actor_id);

    const wrong = await request(app, 'POST', '/api/auth/login', {
      payload: { email, password: 'not-the-password' },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');

    const me = await request(app, 'GET', '/api/auth/me', { token: reg.body.token });
    expect(me.status).toBe(200);
    expect(me.body.profile).toMatchObject({ capacity: 3, status: 'OFFLINE' });
  });

  it('creates a restaurant with the default menu on registration', async () => {
    const reg = await request(app, 'POST', '/api/auth/register', {
      payload: {
        role: 'restaurant',
        name: 'Owner Name',
        restaurant_name: 'Dosa Junction',
        email: `dosa-${Date.now()}@example.com`,
        password: 'a-good-password',
        lat: NEAR.lat,
        lng: NEAR.lng,
      },
    });
    expect(reg.status).toBe(201);
    const menu = await request(app, 'GET', `/api/restaurants/${reg.body.user.actor_id}/menu`);
    expect(menu.status).toBe(200);
    expect(menu.body.restaurant.name).toBe('Dosa Junction');
    expect(menu.body.items.length).toBeGreaterThanOrEqual(3);
    expect(menu.body.items[0]).toHaveProperty('price_minor');
  });
});

describe('eval actors hook', () => {
  it('creates usable actors in the documented shape', async () => {
    const response = await request(app, 'POST', '/api/eval/actors', {
      payload: { riders: 2, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 3 },
    });
    expect(response.status).toBe(200);
    expect(response.body.riders).toHaveLength(2);
    expect(response.body.restaurants).toHaveLength(1);
    expect(response.body.customers).toHaveLength(1);
    expect(response.body.riders[0]).toEqual({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 3,
    });
    expect(Object.keys(response.body.restaurants[0]).sort()).toEqual(['id', 'token']);
    expect(Object.keys(response.body.customers[0]).sort()).toEqual(['id', 'token']);

    const restaurant = response.body.restaurants[0];
    const customer = response.body.customers[0];
    const menu = await request(app, 'GET', `/api/restaurants/${restaurant.id}/menu`);
    expect(menu.status).toBe(200);
    const placed = await request(app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': makeIdempotencyKey('eval') },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menu.body.items[0].id, quantity: 1 }],
        dropoff: { lat: NEAR.lat, lng: NEAR.lng },
      },
    });
    expect(placed.status).toBe(201);
    expect(typeof placed.body.total).toBe('number');
  });

  it('is hidden when ENABLE_EVAL is false', async () => {
    const previous = config.enableEval;
    config.enableEval = false;
    try {
      const response = await request(app, 'POST', '/api/eval/actors', {
        payload: { riders: 1, restaurants: 1, customers: 1, near: NEAR },
      });
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('NOT_FOUND');
    } finally {
      config.enableEval = previous;
    }
  });
});

describe('order creation', () => {
  it('requires a customer JWT and an Idempotency-Key', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const rider = await createRider();
    const menu = await getMenu(restaurant.id);
    const payload = { restaurant_id: restaurant.id, items: [{ menu_item_id: menu[0].id, quantity: 1 }] };

    const anonymous = await request(app, 'POST', '/api/orders', {
      headers: { 'idempotency-key': makeIdempotencyKey() },
      payload,
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');

    const asRider = await request(app, 'POST', '/api/orders', {
      token: rider.token,
      headers: { 'idempotency-key': makeIdempotencyKey() },
      payload,
    });
    expect(asRider.status).toBe(403);

    const noKey = await request(app, 'POST', '/api/orders', { token: customer.token, payload });
    expect(noKey.status).toBe(400);
    expect(noKey.body.error.request_id).toBeTruthy();
  });

  it('prices menu items from the database and replays idempotent requests', async () => {
    const customer = await createCustomer();
    const otherCustomer = await createCustomer('Other Customer');
    const restaurant = await createRestaurant();
    const menu = await getMenu(restaurant.id);
    const item = menu[0];
    const key = makeIdempotencyKey('idem');
    const payload = {
      restaurant_id: restaurant.id,
      items: [{ menu_item_id: item.id, quantity: 2, price: 1 }],
    };

    const first = await request(app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': key },
      payload,
    });
    expect(first.status).toBe(201);
    expect(first.body.status).toBe('PLACED');
    expect(first.body.payment_status).toBe('PENDING');
    expect(first.body.subtotal).toBe(item.price_minor * 2);
    expect(first.body.delivery_fee).toBe(config.deliveryFeeMinor);
    expect(first.body.total).toBe(item.price_minor * 2 + config.deliveryFeeMinor);
    expect(first.body.currency).toBe('INR');
    expect(first.body.id).toBeTruthy();
    expect(first.headers['idempotent-replayed']).toBeUndefined();

    const replay = await request(app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': key },
      payload,
    });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.headers['idempotent-replayed']).toBe('true');

    const conflict = await request(app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': key },
      payload: { ...payload, items: [{ menu_item_id: item.id, quantity: 3 }] },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    const [{ count }] = await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM orders`;
    expect(count).toBe(1);

    const scopedToCustomer = await request(app, 'POST', '/api/orders', {
      token: otherCustomer.token,
      headers: { 'idempotency-key': key },
      payload,
    });
    expect(scopedToCustomer.status).toBe(201);
    expect(scopedToCustomer.body.id).not.toBe(first.body.id);
  });

  it('accepts custom items with a server-validated integer price', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();

    const custom = await request(app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': makeIdempotencyKey() },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Off-menu thali', price: 15000, quantity: 2 }],
        dropoff: { lat: NEAR.lat + 0.01, lng: NEAR.lng, address: 'Office reception' },
      },
    });
    expect(custom.status).toBe(201);
    expect(custom.body.total).toBe(15000 * 2 + config.deliveryFeeMinor);
    expect(custom.body.items[0]).toMatchObject({
      name: 'Off-menu thali',
      unit_price: 15000,
      quantity: 2,
      line_total: 30000,
      is_custom: true,
    });
    expect(custom.body.dropoff.address).toBe('Office reception');

    for (const badItem of [
      { name: 'Free lunch', price: 0, quantity: 1 },
      { name: 'Fractional', price: 10.5, quantity: 1 },
      { menu_item_id: restaurant.id, quantity: 1 },
    ]) {
      const bad = await request(app, 'POST', '/api/orders', {
        token: customer.token,
        headers: { 'idempotency-key': makeIdempotencyKey() },
        payload: { restaurant_id: restaurant.id, items: [badItem] },
      });
      expect(bad.status).toBe(400);
    }
  });

  it('rejects malformed orders and unknown restaurants', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const menu = await getMenu(restaurant.id);

    const cases: Array<{ payload: unknown; status: number; code: string }> = [
      { payload: { restaurant_id: restaurant.id, items: [] }, status: 400, code: 'VALIDATION_ERROR' },
      { payload: { restaurant_id: restaurant.id, items: [{ menu_item_id: menu[0].id, quantity: 0 }] }, status: 400, code: 'VALIDATION_ERROR' },
      { payload: { restaurant_id: 'not-a-uuid', items: [{ name: 'x', price: 100 }] }, status: 400, code: 'VALIDATION_ERROR' },
      { payload: { restaurant_id: '00000000-0000-4000-8000-000000000000', items: [{ name: 'x', price: 100 }] }, status: 404, code: 'RESTAURANT_NOT_FOUND' },
      { payload: { restaurant_id: restaurant.id, items: [{ name: 'x', price: 100 }], dropoff: { lat: 200, lng: 77 } }, status: 400, code: 'VALIDATION_ERROR' },
    ];
    for (const testCase of cases) {
      const response = await request(app, 'POST', '/api/orders', {
        token: customer.token,
        headers: { 'idempotency-key': makeIdempotencyKey() },
        payload: testCase.payload,
      });
      expect(response.status, JSON.stringify(testCase.payload)).toBe(testCase.status);
      expect(response.body.error.code).toBe(testCase.code);
    }
  });
});

describe('order visibility and lifecycle basics', () => {
  it('only exposes orders to their customer, restaurant, assigned rider or an admin', async () => {
    const customer = await createCustomer();
    const otherCustomer = await createCustomer('Other');
    const restaurant = await createRestaurant();
    const otherRestaurant = await createRestaurant('Other Kitchen');
    const rider = await createRider();
    const order = await placeOrder(app, customer, restaurant);

    const owner = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(owner.status).toBe(200);
    expect(owner.body).toMatchObject({ id: order.id, status: 'PLACED', total: order.total });
    expect(owner.body.items.length).toBe(1);
    expect(owner.body.eta_seconds).toBeNull();

    expect((await request(app, 'GET', `/api/orders/${order.id}`, { token: otherCustomer.token })).status).toBe(403);
    expect((await request(app, 'GET', `/api/orders/${order.id}`, { token: otherRestaurant.token })).status).toBe(403);
    expect((await request(app, 'GET', `/api/orders/${order.id}`, { token: rider.token })).status).toBe(403);
    expect((await request(app, 'GET', `/api/orders/${order.id}`, { token: restaurant.token })).status).toBe(200);
    expect((await request(app, 'GET', '/api/orders/not-a-uuid', { token: customer.token })).status).toBe(404);
  });

  it('requires payment before the restaurant accepts, then moves to READY', async () => {
    const customer = await createCustomer();
    const otherRestaurant = await createRestaurant('Rival Kitchen');
    const restaurant = await createRestaurant();
    const rider = await createRider();
    const order = await placeOrder(app, customer, restaurant);

    const beforePay = await changeStatus(app, restaurant, order.id, 'ACCEPTED');
    expect(beforePay.status).toBe(409);
    expect(beforePay.body.error.code).toBe('PAYMENT_REQUIRED');

    const paid = await payOrder(app, order);
    expect(paid.status).toBe(200);
    expect(paid.body).toEqual({ received: true, processed: true });

    const forbiddenAccept = await changeStatus(app, otherRestaurant, order.id, 'ACCEPTED');
    expect(forbiddenAccept.status).toBe(403);

    const customerAccept = await changeStatus(app, customer, order.id, 'ACCEPTED');
    expect(customerAccept.status).toBe(409);
    expect(customerAccept.body.error.code).toBe('INVALID_TRANSITION');

    const accepted = await changeStatus(app, restaurant, order.id, 'ACCEPTED');
    expect(accepted.status).toBe(200);
    expect(accepted.body.status).toBe('ACCEPTED');
    expect(accepted.body.payment_status).toBe('PAID');

    const skipReady = await changeStatus(app, restaurant, order.id, 'PICKED_UP');
    expect(skipReady.status).toBe(409);
    expect(skipReady.body.error.code).toBe('INVALID_TRANSITION');

    const ready = await changeStatus(app, restaurant, order.id, 'READY');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');
    expect(ready.body.rider_id).toBeNull();

    const pickupWithoutRider = await changeStatus(app, rider, order.id, 'PICKED_UP');
    expect(pickupWithoutRider.status).toBe(409);
    expect(pickupWithoutRider.body.error.code).toBe('ORDER_NOT_ASSIGNED');

    const [job] = await sql<{ kind: string; status: string }[]>`
      SELECT kind, status FROM jobs WHERE order_id = ${order.id}
    `;
    expect(job).toMatchObject({ kind: 'DISPATCH', status: 'PENDING' });

    const [event] = await sql<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM order_events WHERE order_id = ${order.id} ORDER BY id DESC LIMIT 1
    `;
    expect(event.payload).toMatchObject({ event: 'status_changed', to: 'READY', status: 'READY' });
  });

  it('lets a customer cancel before pickup and opens a refund when already paid', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    await payOrder(app, order);
    await changeStatus(app, restaurant, order.id, 'ACCEPTED');

    const cancel = await changeStatus(app, customer, order.id, 'CANCELLED');
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('CANCELLED');
    expect(cancel.body.payment_status).toBe('REFUND_PENDING');
    expect(cancel.body.cancelled_at).toBeTruthy();

    const [payment] = await sql<{ status: string }[]>`SELECT status FROM payments WHERE order_id = ${order.id}`;
    expect(payment.status).toBe('REFUND_PENDING');

    const again = await changeStatus(app, restaurant, order.id, 'READY');
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('INVALID_TRANSITION');
  });

  it('does not let a customer cancel after the order is ready', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    await payOrder(app, order);
    await changeStatus(app, restaurant, order.id, 'ACCEPTED');
    await changeStatus(app, restaurant, order.id, 'READY');

    const cancel = await changeStatus(app, customer, order.id, 'CANCELLED');
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.code).toBe('INVALID_TRANSITION');
    expect(cancel.body.error.details.allowed).not.toContain('CANCELLED');

    const restaurantCancel = await changeStatus(app, restaurant, order.id, 'CANCELLED');
    expect(restaurantCancel.status).toBe(200);
    expect(restaurantCancel.body.status).toBe('CANCELLED');
    const [jobCount] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE order_id = ${order.id}`;
    expect(jobCount.n).toBe(0);
  });
});
