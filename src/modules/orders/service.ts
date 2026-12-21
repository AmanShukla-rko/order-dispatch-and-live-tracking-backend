import { config } from '../../config.js';
import { jsonValue, type Db, type Queryable } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { computeEta, type EtaResult } from '../../lib/eta.js';
import { haversineMeters, isValidPoint, type Point } from '../../lib/geo.js';
import { requestHash } from '../../lib/hash.js';
import type { AuthUser } from '../../lib/auth.js';
import type { OrderStatus, PaymentStatus } from './state.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

type Timestamp = Date | string;

interface OrderJoinRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  subtotal_minor: number;
  delivery_fee_minor: number;
  total_minor: number;
  currency: string;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  rider_id: string | null;
  assigned_at: Timestamp | null;
  accepted_at: Timestamp | null;
  ready_at: Timestamp | null;
  picked_up_at: Timestamp | null;
  delivered_at: Timestamp | null;
  cancelled_at: Timestamp | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  promised_at: Timestamp | null;
  dispatch_round: number;
  created_at: Timestamp;
  updated_at: Timestamp;
  restaurant_name: string;
  restaurant_lat: number;
  restaurant_lng: number;
  restaurant_address: string | null;
}

interface ItemRow {
  id: string;
  menu_item_id: string | null;
  name: string;
  unit_price_minor: number;
  quantity: number;
  line_total_minor: number;
  is_custom: boolean;
}

interface RiderRow {
  id: string;
  name: string;
  phone: string | null;
  capacity: number;
  status: 'ONLINE' | 'OFFLINE';
  last_seen_at: Timestamp | null;
  lat: number | null;
  lng: number | null;
  location_updated_at: Timestamp | null;
}

export interface OrderDetail {
  id: string;
  status: OrderStatus;
  total: number;
  subtotal: number;
  delivery_fee: number;
  currency: string;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  restaurant: { id: string; name: string; lat: number; lng: number; address: string | null };
  dropoff: { lat: number; lng: number; address: string | null };
  items: Array<{
    id: string;
    menu_item_id: string | null;
    name: string;
    unit_price: number;
    quantity: number;
    line_total: number;
    is_custom: boolean;
  }>;
  rider_id: string | null;
  rider: {
    id: string;
    name: string;
    phone: string | null;
    capacity: number;
    online: boolean;
    last_seen_at: string | null;
    location: { lat: number; lng: number; updated_at: string | null } | null;
  } | null;
  eta: EtaResult & { rider_online: boolean; stale: boolean };
  eta_seconds: number | null;
  eta_at: string | null;
  assigned_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  promised_at: string | null;
  created_at: string;
  updated_at: string;
}

export function toIso(value: Timestamp): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function toIsoOrNull(value: Timestamp | null): string | null {
  return value === null ? null : toIso(value);
}

export async function getOrderRow(client: Queryable, orderId: string): Promise<OrderJoinRow | null> {
  if (!isUuid(orderId)) return null;
  const [row] = await client<OrderJoinRow[]>`
    SELECT o.*, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
           r.address AS restaurant_address
    FROM orders o
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE o.id = ${orderId}
  `;
  return row ?? null;
}

export async function getOrderDetail(client: Queryable, orderId: string): Promise<OrderDetail | null> {
  const order = await getOrderRow(client, orderId);
  if (!order) return null;

  const items = await client<ItemRow[]>`
    SELECT id, menu_item_id, name, unit_price_minor, quantity, line_total_minor, is_custom
    FROM order_items WHERE order_id = ${orderId} ORDER BY id
  `;

  let rider: OrderDetail['rider'] = null;
  let riderPoint: Point | null = null;
  let riderOnline = false;

  if (order.rider_id) {
    const [row] = await client<RiderRow[]>`
      SELECT rd.id, rd.name, rd.phone, rd.capacity, rd.status, rd.last_seen_at,
             l.lat, l.lng, l.updated_at AS location_updated_at
      FROM riders rd
      LEFT JOIN rider_locations l ON l.rider_id = rd.id
      WHERE rd.id = ${order.rider_id}
    `;
    if (row) {
      riderOnline =
        row.status === 'ONLINE' &&
        row.last_seen_at !== null &&
        new Date(row.last_seen_at).getTime() > Date.now() - config.offlineAfterSeconds * 1000;
      if (row.lat !== null && row.lng !== null) riderPoint = { lat: row.lat, lng: row.lng };
      rider = {
        id: row.id,
        name: row.name,
        phone: row.phone,
        capacity: row.capacity,
        online: riderOnline,
        last_seen_at: toIsoOrNull(row.last_seen_at),
        location: riderPoint
          ? { lat: riderPoint.lat, lng: riderPoint.lng, updated_at: toIsoOrNull(row.location_updated_at) }
          : null,
      };
    }
  }

  const etaBase = computeEta({
    status: order.status,
    hasRider: order.rider_id !== null,
    pickup: { lat: order.restaurant_lat, lng: order.restaurant_lng },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    riderLocation: riderPoint,
    speedMps: config.etaSpeedMps,
    roadFactor: config.etaRoadFactor,
    pickupBufferSeconds: config.etaPickupBufferSeconds,
  });
  const activeLeg = order.status === 'READY' || order.status === 'PICKED_UP';
  const eta = {
    ...etaBase,
    rider_online: riderOnline,
    stale: Boolean(activeLeg && order.rider_id && riderPoint && !riderOnline),
  };

  return {
    id: order.id,
    status: order.status,
    total: order.total_minor,
    subtotal: order.subtotal_minor,
    delivery_fee: order.delivery_fee_minor,
    currency: order.currency,
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    restaurant: {
      id: order.restaurant_id,
      name: order.restaurant_name,
      lat: order.restaurant_lat,
      lng: order.restaurant_lng,
      address: order.restaurant_address,
    },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng, address: order.dropoff_address },
    items: items.map((item) => ({
      id: item.id,
      menu_item_id: item.menu_item_id,
      name: item.name,
      unit_price: item.unit_price_minor,
      quantity: item.quantity,
      line_total: item.line_total_minor,
      is_custom: item.is_custom,
    })),
    rider_id: order.rider_id,
    rider,
    eta,
    eta_seconds: eta.eta_seconds,
    eta_at: eta.eta_at,
    assigned_at: toIsoOrNull(order.assigned_at),
    accepted_at: toIsoOrNull(order.accepted_at),
    ready_at: toIsoOrNull(order.ready_at),
    picked_up_at: toIsoOrNull(order.picked_up_at),
    delivered_at: toIsoOrNull(order.delivered_at),
    cancelled_at: toIsoOrNull(order.cancelled_at),
    cancel_reason: order.cancel_reason,
    promised_at: toIsoOrNull(order.promised_at),
    created_at: toIso(order.created_at),
    updated_at: toIso(order.updated_at),
  };
}

export async function recordOrderEvent(
  client: Queryable,
  orderId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<string> {
  const [row] = await client<{ id: string }[]>`
    INSERT INTO order_events (order_id, type, payload)
    VALUES (${orderId}, ${type}, ${client.json(jsonValue(payload))})
    RETURNING id::text AS id
  `;
  const notification = JSON.stringify({ order_id: orderId, kind: 'order', event_id: row.id });
  await client`SELECT pg_notify('order_track', ${notification})`;
  return row.id;
}

export async function notifyOrderLocation(client: Queryable, orderId: string, data: Record<string, unknown>): Promise<void> {
  const notification = JSON.stringify({ order_id: orderId, kind: 'location', data });
  await client`SELECT pg_notify('order_track', ${notification})`;
}

interface MenuRow {
  id: string;
  name: string;
  price_minor: number;
}

interface ParsedItem {
  menuItemId: string | null;
  name: string;
  unitPriceMinor: number;
  quantity: number;
  lineTotalMinor: number;
  isCustom: boolean;
}

interface ParsedOrder {
  restaurantId: string;
  items: ParsedItem[];
  subtotalMinor: number;
  dropoffLat: number;
  dropoffLng: number;
  dropoffAddress: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Request body must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function parsePrice(raw: Record<string, unknown>): number | null {
  const value = raw.price ?? raw.unit_price ?? raw.unitPrice ?? raw.price_minor ?? raw.unitPriceMinor;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > 1_000_000) return null;
  return value;
}

async function parseOrderBody(client: Queryable, body: unknown, customer: { lat: number; lng: number; address: string | null }): Promise<ParsedOrder> {
  const input = asRecord(body);
  const restaurantId = input.restaurant_id ?? input.restaurantId;
  if (!isUuid(restaurantId)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'restaurant_id must be a valid restaurant id');
  }
  const [restaurant] = await client<{ id: string }[]>`SELECT id FROM restaurants WHERE id = ${restaurantId}`;
  if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');

  const rawItems = input.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'items must be a non-empty array');
  }
  if (rawItems.length > 50) {
    throw new AppError(400, 'VALIDATION_ERROR', 'An order can contain at most 50 items');
  }

  const menu = await client<MenuRow[]>`
    SELECT id, name, price_minor FROM menu_items
    WHERE restaurant_id = ${restaurantId} AND is_available = true
  `;
  const byId = new Map(menu.map((item) => [item.id, item]));
  const byName = new Map(menu.map((item) => [item.name.trim().toLowerCase(), item]));

  const items: ParsedItem[] = [];
  for (const [index, rawItem] of rawItems.entries()) {
    const item = typeof rawItem === 'string' ? { name: rawItem } : asRecord(rawItem);
    const nameValue = item.name ?? item.title;
    const idValue = item.menu_item_id ?? item.menuItemId ?? item.id;
    const quantityValue = item.quantity ?? 1;
    if (typeof quantityValue !== 'number' || !Number.isInteger(quantityValue) || quantityValue < 1 || quantityValue > 50) {
      throw new AppError(400, 'VALIDATION_ERROR', `items[${index}].quantity must be an integer between 1 and 50`);
    }

    let matched: MenuRow | undefined;
    if (typeof idValue === 'string') matched = byId.get(idValue);
    if (!matched && typeof nameValue === 'string') matched = byName.get(nameValue.trim().toLowerCase());

    if (matched) {
      items.push({
        menuItemId: matched.id,
        name: matched.name,
        unitPriceMinor: matched.price_minor,
        quantity: quantityValue,
        lineTotalMinor: matched.price_minor * quantityValue,
        isCustom: false,
      });
      continue;
    }

    if (typeof nameValue !== 'string' || nameValue.trim().length === 0 || nameValue.trim().length > 120) {
      throw new AppError(400, 'VALIDATION_ERROR', `items[${index}] must reference a menu item or include a name and price`);
    }
    const customPrice = parsePrice(item);
    if (customPrice === null) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `items[${index}] is not on the menu; custom items need a positive integer price`,
      );
    }
    items.push({
      menuItemId: null,
      name: nameValue.trim(),
      unitPriceMinor: customPrice,
      quantity: quantityValue,
      lineTotalMinor: customPrice * quantityValue,
      isCustom: true,
    });
  }

  let dropoffLat: number;
  let dropoffLng: number;
  let dropoffAddress: string | null = customer.address;

  const dropoff = input.dropoff ?? input.delivery;
  if (dropoff !== undefined) {
    if (!isValidPoint(dropoff)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'dropoff must include valid lat and lng');
    }
    dropoffLat = dropoff.lat;
    dropoffLng = dropoff.lng;
    const address = (dropoff as unknown as Record<string, unknown>).address;
    if (typeof address === 'string' && address.trim()) dropoffAddress = address.trim().slice(0, 300);
  } else if (input.dropoff_lat !== undefined || input.dropoff_lng !== undefined) {
    const candidate = { lat: input.dropoff_lat, lng: input.dropoff_lng };
    if (!isValidPoint(candidate)) {
      throw new AppError(400, 'VALIDATION_ERROR', 'dropoff_lat and dropoff_lng must be valid coordinates');
    }
    dropoffLat = candidate.lat;
    dropoffLng = candidate.lng;
  } else {
    dropoffLat = customer.lat;
    dropoffLng = customer.lng;
  }

  const subtotalMinor = items.reduce((sum, item) => sum + item.lineTotalMinor, 0);
  if (subtotalMinor > 100_000_000) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order total is too large');
  }

  return { restaurantId, items, subtotalMinor, dropoffLat, dropoffLng, dropoffAddress };
}

export interface CreateOrderResult {
  statusCode: number;
  body: Record<string, unknown>;
  replayed: boolean;
}

interface IdempotencyRow {
  request_hash: string;
  response_status: number;
  response_body: Record<string, unknown>;
}

export async function createOrder(
  client: Db,
  user: AuthUser,
  idempotencyKey: string,
  rawBody: unknown,
): Promise<CreateOrderResult> {
  const hash = requestHash(rawBody ?? null);

  return client.begin(async (tx) => {
    const [customer] = await tx<{ id: string; lat: number; lng: number; address: string | null }[]>`
      SELECT id, lat, lng, address FROM customers WHERE user_id = ${user.userId}
    `;
    if (!customer) throw new AppError(403, 'CUSTOMER_PROFILE_REQUIRED', 'Customer profile not found for this account');

    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`idem:${customer.id}:${idempotencyKey}`}, 0))`;

    const [existing] = await tx<IdempotencyRow[]>`
      SELECT request_hash, response_status, response_body
      FROM idempotency_keys
      WHERE customer_id = ${customer.id} AND key = ${idempotencyKey}
    `;
    if (existing) {
      if (existing.request_hash !== hash) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was already used with a different request body');
      }
      return { statusCode: existing.response_status, body: existing.response_body, replayed: true };
    }

    const parsed = await parseOrderBody(tx, rawBody, customer);
    const [restaurant] = await tx<{ prep_time_seconds: number; lat: number; lng: number }[]>`
      SELECT prep_time_seconds, lat, lng FROM restaurants WHERE id = ${parsed.restaurantId}
    `;
    if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');

    const pickup = { lat: restaurant.lat, lng: restaurant.lng };
    const dropoff = { lat: parsed.dropoffLat, lng: parsed.dropoffLng };
    const travelSeconds = Math.ceil(
      (haversineMeters(pickup, dropoff) * config.etaRoadFactor) / config.etaSpeedMps,
    );
    const promisedSeconds = restaurant.prep_time_seconds + config.etaPickupBufferSeconds + travelSeconds;
    const nowMs = Date.now();
    const promisedAt = new Date(nowMs + promisedSeconds * 1000);
    const deliveryFeeMinor = config.deliveryFeeMinor;
    const totalMinor = parsed.subtotalMinor + deliveryFeeMinor;

    const [order] = await tx<{ id: string; status: OrderStatus }[]>`
      INSERT INTO orders (
        customer_id, restaurant_id, subtotal_minor, delivery_fee_minor, total_minor, currency,
        dropoff_lat, dropoff_lng, dropoff_address, promised_at
      ) VALUES (
        ${customer.id}, ${parsed.restaurantId}, ${parsed.subtotalMinor}, ${deliveryFeeMinor}, ${totalMinor}, 'INR',
        ${parsed.dropoffLat}, ${parsed.dropoffLng}, ${parsed.dropoffAddress}, ${promisedAt}
      )
      RETURNING id, status
    `;

    for (const item of parsed.items) {
      await tx`
        INSERT INTO order_items (order_id, menu_item_id, name, unit_price_minor, quantity, line_total_minor, is_custom)
        VALUES (${order.id}, ${item.menuItemId}, ${item.name}, ${item.unitPriceMinor}, ${item.quantity}, ${item.lineTotalMinor}, ${item.isCustom})
      `;
    }

    await recordOrderEvent(tx, order.id, 'order_placed', {
      status: order.status,
      total: totalMinor,
      payment_status: 'PENDING',
      customer_id: customer.id,
    });

    const detail = await getOrderDetail(tx, order.id);
    if (!detail) throw new Error('Order disappeared during creation');

    const responseBody = detail as unknown as Record<string, unknown>;
    await tx`
      INSERT INTO idempotency_keys (customer_id, key, request_hash, response_status, response_body, order_id)
      VALUES (${customer.id}, ${idempotencyKey}, ${hash}, 201, ${tx.json(jsonValue(responseBody))}, ${order.id})
    `;

    return { statusCode: 201, body: responseBody, replayed: false };
  });
}
