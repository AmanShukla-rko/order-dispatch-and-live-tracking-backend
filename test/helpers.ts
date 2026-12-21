import { randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { config } from '../src/config.js';
import { sql } from '../src/db/pool.js';
import { signToken, type Role } from '../src/lib/auth.js';
import { roundCoord, type Point } from '../src/lib/geo.js';
import { signWebhook } from '../src/lib/signature.js';
import { seedDefaultMenu } from '../src/modules/restaurants/menu.js';

export const NEAR = { lat: 12.9716, lng: 77.5946 };
const DEFAULT_PASSWORD = 'correct-horse-battery';

export interface TestActor {
  id: string;
  userId: string;
  name: string;
  role: Role;
  token: string;
  auth: Record<string, string>;
}

export interface TestCustomer extends TestActor {
  point: Point;
}

export interface TestRestaurant extends TestActor {
  point: Point;
}

export interface TestRider extends TestActor {
  capacity: number;
}

export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

export async function resetDb(): Promise<void> {
  await sql`
    TRUNCATE TABLE
      delay_classifications, payment_events, payments, order_events, assignments, offers,
      order_items, orders, jobs, idempotency_keys, rider_locations, riders, menu_items,
      restaurants, customers, refresh_tokens, users
    RESTART IDENTITY CASCADE
  `;
}

async function insertUser(role: Role, name: string, email: string, password: string | null): Promise<string> {
  const [user] = await sql<{ id: string }[]>`
    INSERT INTO users (role, name, email, password_hash)
    VALUES (${role}, ${name}, ${email}, ${password})
    RETURNING id
  `;
  return user.id;
}

export async function createCustomer(name = 'Test Customer', point: Point = NEAR, offsetMeters = 0): Promise<TestCustomer> {
  const email = `customer-${randomUUID()}@test.local`;
  const userId = await insertUser('customer', name, email, null);
  const lat = roundCoord(point.lat + offsetMeters / 111_000);
  const [profile] = await sql<{ id: string }[]>`
    INSERT INTO customers (user_id, name, lat, lng, address)
    VALUES (${userId}, ${name}, ${lat}, ${point.lng}, 'Test dropoff')
    RETURNING id
  `;
  const token = await signToken({ userId, role: 'customer', actorId: profile.id, name });
  return { id: profile.id, userId, name, role: 'customer', token, auth: bearer(token), point: { lat, lng: point.lng } };
}

export async function registerCustomerApi(
  app: FastifyInstance,
  name = 'Registered Customer',
  email = `registered-${randomUUID()}@test.local`,
  password = DEFAULT_PASSWORD,
): Promise<TestCustomer> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { role: 'customer', name, email, password, lat: NEAR.lat, lng: NEAR.lng, address: 'Registered dropoff' },
  });
  if (response.statusCode !== 201) throw new Error(`register failed: ${response.statusCode} ${response.body}`);
  const body = response.json() as { token: string; user: { actor_id: string; id: string; name: string } };
  return {
    id: body.user.actor_id,
    userId: body.user.id,
    name,
    role: 'customer',
    token: body.token,
    auth: bearer(body.token),
    point: NEAR,
  };
}

export async function createRestaurant(
  name = 'Test Kitchen',
  point: Point = NEAR,
  options: { prepTimeSeconds?: number; seedMenu?: boolean } = {},
): Promise<TestRestaurant> {
  const email = `restaurant-${randomUUID()}@test.local`;
  const userId = await insertUser('restaurant', name, email, null);
  const [profile] = await sql<{ id: string }[]>`
    INSERT INTO restaurants (user_id, name, lat, lng, address, prep_time_seconds)
    VALUES (${userId}, ${name}, ${point.lat}, ${point.lng}, 'Test pickup lane', ${options.prepTimeSeconds ?? 600})
    RETURNING id
  `;
  if (options.seedMenu !== false) await seedDefaultMenu(sql, profile.id);
  const token = await signToken({ userId, role: 'restaurant', actorId: profile.id, name });
  return { id: profile.id, userId, name, role: 'restaurant', token, auth: bearer(token), point };
}

export async function createRider(
  name = 'Test Rider',
  point: Point = NEAR,
  capacity = 2,
  options: { offline?: boolean } = {},
): Promise<TestRider> {
  const email = `rider-${randomUUID()}@test.local`;
  const userId = await insertUser('rider', name, email, null);
  const offline = options.offline === true;
  const [profile] = await sql<{ id: string }[]>`
    INSERT INTO riders (user_id, name, capacity, status, last_seen_at)
    VALUES (${userId}, ${name}, ${capacity}, ${offline ? 'OFFLINE' : 'ONLINE'},
            ${offline ? null : sql`clock_timestamp()`})
    RETURNING id
  `;
  await sql`
    INSERT INTO rider_locations (rider_id, lat, lng, geog, updated_at)
    VALUES (${profile.id}, ${point.lat}, ${point.lng},
            ST_SetSRID(ST_MakePoint(${point.lng}, ${point.lat}), 4326)::geography, clock_timestamp())
  `;
  const token = await signToken({ userId, role: 'rider', actorId: profile.id, name });
  return { id: profile.id, userId, name, role: 'rider', token, auth: bearer(token), capacity };
}

export async function createAdmin(name = 'Test Admin'): Promise<TestActor> {
  const email = `admin-${randomUUID()}@test.local`;
  const userId = await insertUser('admin', name, email, null);
  const token = await signToken({ userId, role: 'admin', actorId: userId, name });
  return { id: userId, userId, name, role: 'admin', token, auth: bearer(token) };
}

export async function getMenu(restaurantId: string): Promise<Array<{ id: string; name: string; price_minor: number }>> {
  return sql`SELECT id, name, price_minor FROM menu_items WHERE restaurant_id = ${restaurantId} ORDER BY price_minor ASC`;
}

export interface JsonResponse<T = any> {
  status: number;
  body: T;
  headers: LightMyRequestResponse['headers'];
  raw: LightMyRequestResponse;
}

export async function request<T = any>(
  app: FastifyInstance,
  method: InjectOptions['method'],
  url: string,
  options: { token?: string; headers?: Record<string, string>; payload?: unknown } = {},
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.payload !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  let payload: InjectOptions['payload'];
  if (typeof options.payload === 'string' || Buffer.isBuffer(options.payload)) payload = options.payload;
  else if (options.payload !== undefined) payload = JSON.stringify(options.payload);
  const response = await app.inject({ method, url, headers, payload });
  let body: any = null;
  try {
    body = response.body ? response.json() : null;
  } catch {
    body = response.body;
  }
  return { status: response.statusCode, body, headers: response.headers, raw: response };
}

export function makeIdempotencyKey(prefix = 'test'): string {
  return `${prefix}-${randomUUID()}`;
}

export interface PlacedOrder {
  id: string;
  total: number;
  status: string;
  payment_status: string;
}

export async function placeOrder(
  app: FastifyInstance,
  customer: TestCustomer,
  restaurant: TestRestaurant,
  options: { quantity?: number; itemId?: string; idempotencyKey?: string; body?: Record<string, unknown> } = {},
): Promise<PlacedOrder> {
  const menu = await getMenu(restaurant.id);
  const itemId = options.itemId ?? menu[0].id;
  const idempotencyKey = options.idempotencyKey ?? makeIdempotencyKey('order');
  const response = await request(app, 'POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': idempotencyKey },
    payload: options.body ?? { restaurant_id: restaurant.id, items: [{ menu_item_id: itemId, quantity: options.quantity ?? 1 }] },
  });
  if (response.status !== 201) throw new Error(`placeOrder failed: ${response.status} ${JSON.stringify(response.body)}`);
  return response.body as PlacedOrder;
}

export function buildPaymentEvent(orderId: string, amount: number, eventId = `evt_${randomUUID()}`) {
  return { id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } };
}

export async function sendWebhook(
  app: FastifyInstance,
  event: unknown,
  options: { secret?: string; timestamp?: number; rawBody?: string; signatureHeader?: string } = {},
) {
  const rawBody = options.rawBody ?? JSON.stringify(event);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const secret = options.secret ?? config.paymentWebhookSecret;
  const signature = options.signatureHeader ?? signWebhook(secret, timestamp, rawBody);
  return request(app, 'POST', '/api/payments/webhook', {
    headers: { 'content-type': 'application/json', 'x-signature': signature },
    payload: rawBody,
  });
}

export async function payOrder(
  app: FastifyInstance,
  order: { id: string; total: number },
  eventId?: string,
): Promise<JsonResponse> {
  return sendWebhook(app, buildPaymentEvent(order.id, order.total, eventId));
}

export async function changeStatus(
  app: FastifyInstance,
  actor: TestActor,
  orderId: string,
  status: string,
): Promise<JsonResponse> {
  return request(app, 'POST', `/api/orders/${orderId}/status`, {
    token: actor.token,
    payload: { status },
  });
}

export async function readyOrder(
  app: FastifyInstance,
  customer: TestCustomer,
  restaurant: TestRestaurant,
  options: { quantity?: number; itemId?: string } = {},
): Promise<PlacedOrder> {
  const order = await placeOrder(app, customer, restaurant, options);
  const paid = await payOrder(app, order);
  if (paid.status !== 200) throw new Error(`pay failed: ${paid.status} ${JSON.stringify(paid.body)}`);
  const accepted = await changeStatus(app, restaurant, order.id, 'ACCEPTED');
  if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  const ready = await changeStatus(app, restaurant, order.id, 'READY');
  if (ready.status !== 200) throw new Error(`ready failed: ${ready.status} ${JSON.stringify(ready.body)}`);
  return { ...order, status: 'READY', payment_status: 'PAID' };
}
