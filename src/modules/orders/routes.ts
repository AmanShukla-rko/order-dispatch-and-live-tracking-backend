import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql } from '../../db/pool.js';
import { AppError, errorResponses, forbidden, notFound } from '../../lib/errors.js';
import { authenticate, requireRole, type AuthUser } from '../../lib/auth.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { OrderSubscriber, type OrderHub } from '../../realtime/hub.js';
import { ORDER_STATUSES, type OrderStatus } from './state.js';
import { createOrder, getOrderDetail, type OrderDetail } from './service.js';
import { changeOrderStatus } from './status.js';

const IdParams = Type.Object({ id: Type.String({ minLength: 1, maxLength: 100 }) });

const OrderCreateBody = Type.Object(
  {
    restaurant_id: Type.Optional(Type.String({ maxLength: 100, description: 'Restaurant profile id' })),
    restaurantId: Type.Optional(Type.String({ maxLength: 100, description: 'Alias for restaurant_id' })),
    items: Type.Optional(
      Type.Array(Type.Any(), {
        maxItems: 50,
        description:
          'Menu items as {menu_item_id|id, quantity} or custom items as {name, price, quantity}. Prices are integers in paise.',
      }),
    ),
    dropoff: Type.Optional(
      Type.Object(
        {
          lat: Type.Number({ minimum: -90, maximum: 90 }),
          lng: Type.Number({ minimum: -180, maximum: 180 }),
          address: Type.Optional(Type.String({ maxLength: 300 })),
        },
        { additionalProperties: true },
      ),
    ),
    delivery: Type.Optional(Type.Any({ description: 'Alias for dropoff' })),
    dropoff_lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
    dropoff_lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  },
  { additionalProperties: true },
);

const StatusBody = Type.Object({
  status: Type.Union(ORDER_STATUSES.map((status) => Type.Literal(status))),
  reason: Type.Optional(Type.String({ maxLength: 300 })),
});

export async function canAccessOrder(user: AuthUser, detail: OrderDetail): Promise<boolean> {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return detail.customer_id === user.actorId;
  if (user.role === 'rider') return detail.rider_id === user.actorId;
  if (user.role === 'restaurant') {
    const [owned] = await sql`
      SELECT 1 FROM restaurants WHERE id = ${detail.restaurant_id} AND user_id = ${user.userId}
    `;
    return Boolean(owned);
  }
  return false;
}

export async function getAccessibleOrder(user: AuthUser, orderId: string): Promise<OrderDetail> {
  const detail = await getOrderDetail(sql, orderId);
  if (!detail) throw notFound('Order');
  if (!(await canAccessOrder(user, detail))) throw forbidden('You do not have access to this order');
  return detail;
}

function initialLocationEvent(detail: OrderDetail): Record<string, unknown> | null {
  if (!detail.rider || !detail.rider.location) return null;
  return {
    event: 'location',
    order_id: detail.id,
    rider_id: detail.rider.id,
    status: detail.status,
    lat: detail.rider.location.lat,
    lng: detail.rider.location.lng,
    eta_seconds: detail.eta.eta_seconds,
    eta_at: detail.eta.eta_at,
    distance_meters: detail.eta.distance_meters,
    computed_at: detail.eta.computed_at,
    reason: detail.eta.reason,
    rider_online: detail.rider.online,
    stale: detail.eta.stale,
  };
}

export function orderRoutes(app: FastifyInstance, hub: OrderHub): void {
  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Place an order',
        description:
          'Requires an Idempotency-Key header. The key is scoped to the authenticated customer; replaying the same key and body returns the original order, while a different body returns 409. The returned total is in integer paise and is computed on the server.',
        security: [{ bearerAuth: [] }],
        headers: Type.Object({
          'idempotency-key': Type.String({ description: 'Client-generated unique key for this order request' }),
        }, { additionalProperties: true }),
        body: OrderCreateBody,
        response: { 200: Type.Any(), 201: Type.Any(), ...errorResponses },
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'customer');
      enforceRateLimit(reply, `orders:create:${user.actorId}`, 600, 60_000);

      const rawKey = request.headers['idempotency-key'];
      const key = Array.isArray(rawKey) ? rawKey[0] : rawKey;
      if (typeof key !== 'string' || !key.trim() || key.length > 200) {
        throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required and must be at most 200 characters');
      }

      const result = await createOrder(sql, user, key.trim(), request.body);
      if (result.replayed) reply.header('idempotent-replayed', 'true');
      return reply.code(result.statusCode).send(result.body);
    },
  );

  app.get(
    '/api/orders/:id',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Get order details, rider assignment and current ETA',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      enforceRateLimit(reply, `orders:get:${user.userId}`, 600, 60_000);
      const { id } = request.params as { id: string };
      return getAccessibleOrder(user, id);
    },
  );

  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Advance or cancel an order',
        description:
          'Legal moves: PLACED→ACCEPTED (restaurant/admin, only after payment succeeded), ACCEPTED→READY (restaurant/admin), READY→PICKED_UP (assigned rider), PICKED_UP→DELIVERED (assigned rider/admin). Cancellation follows the rules in the README. Illegal moves return 409 INVALID_TRANSITION.',
        security: [{ bearerAuth: [] }],
        params: IdParams,
        body: StatusBody,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      enforceRateLimit(reply, `orders:status:${user.userId}`, 600, 60_000);
      const { id } = request.params as { id: string };
      const body = request.body as { status: OrderStatus; reason?: string };
      return changeOrderStatus(sql, user, id, body.status, body.reason);
    },
  );

  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Track an order over Server-Sent Events',
        description:
          'Opens an SSE stream. The first event is `snapshot` with the full order, assignment and ETA. Later events are `status` (persisted order events, replayed with Last-Event-ID) and `location` (rider position and recomputed ETA on every ping). Send the JWT as `Authorization: Bearer <token>` or, for browser EventSource, as `?token=<jwt>`. The stream sends `: ping` comments as heartbeats.',
        security: [{ bearerAuth: [] }, { sseTokenQuery: [] }],
        params: IdParams,
        querystring: Type.Object({ token: Type.Optional(Type.String()) }, { additionalProperties: true }),
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request, { allowQueryToken: true });
      enforceRateLimit(reply, `orders:track:${user.userId}`, 120, 60_000);
      if (!hub.canAcceptSubscriber()) {
        throw new AppError(503, 'TRACKING_CAPACITY', 'Too many active tracking streams; try again shortly');
      }
      const { id } = request.params as { id: string };
      const detail = await getAccessibleOrder(user, id);

      const [maxRow] = await sql<{ max_id: string }[]>`
        SELECT COALESCE(max(id), 0)::text AS max_id FROM order_events WHERE order_id = ${id}
      `;
      const maxEventId = Number(maxRow?.max_id ?? '0');

      const lastEventHeader = request.headers['last-event-id'];
      const lastEventRaw = Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader;
      let resumeAfter = maxEventId;
      if (typeof lastEventRaw === 'string' && /^\d+$/.test(lastEventRaw.trim())) {
        resumeAfter = Math.min(Number(lastEventRaw.trim()), maxEventId);
      }

      await reply.hijack();
      const raw = reply.raw;
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined && !['content-type', 'content-length', 'transfer-encoding'].includes(name.toLowerCase())) {
          raw.setHeader(name, value as string | string[]);
        }
      }
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      raw.flushHeaders?.();
      raw.socket?.setNoDelay?.(true);

      const subscriber = new OrderSubscriber(
        sql,
        hub,
        id,
        {
          write: (chunk) => {
            if (!raw.writableEnded) raw.write(chunk);
          },
          close: () => {
            if (!raw.writableEnded) raw.end();
          },
        },
        (message, error) => request.log.warn({ err: error }, message),
      );
      subscriber.lastEventId = resumeAfter;
      subscriber.setInitialLocation(initialLocationEvent(detail));
      hub.addSubscriber(subscriber);

      subscriber.send('snapshot', { ...detail, events_resume_after: String(resumeAfter) }, String(resumeAfter));
      subscriber.activate();

      const heartbeat = setInterval(() => {
        if (subscriber.isClosed()) return;
        try {
          if (!raw.writableEnded) raw.write(': ping\n\n');
        } catch {
          subscriber.close();
        }
      }, 15_000);
      heartbeat.unref?.();

      request.raw.on('close', () => {
        clearInterval(heartbeat);
        subscriber.close();
      });
      raw.on('error', () => {
        clearInterval(heartbeat);
        subscriber.close();
      });
    },
  );
}
