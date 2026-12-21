import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql } from '../../db/pool.js';
import { errorResponses, forbidden, notFound } from '../../lib/errors.js';
import { authenticate, requireRole } from '../../lib/auth.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { acceptOffer, listOffersForRider, recordRiderLocation } from '../dispatch/service.js';
import { isUuid } from '../orders/service.js';

const RiderParams = Type.Object({ id: Type.String() });
const OfferParams = Type.Object({ id: Type.String(), offerId: Type.String() });

const LocationBody = Type.Object(
  {
    lat: Type.Number({ minimum: -90, maximum: 90 }),
    lng: Type.Number({ minimum: -180, maximum: 180 }),
    accuracy: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
    accuracy_m: Type.Optional(Type.Number({ minimum: 0, maximum: 100_000 })),
    heading: Type.Optional(Type.Number({ minimum: 0, maximum: 360 })),
    speed: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
    speed_mps: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
  },
  { additionalProperties: true },
);

async function requireRiderSelf(id: string, userId: string): Promise<void> {
  if (!isUuid(id)) throw notFound('Rider');
  const [rider] = await sql<{ id: string }[]>`SELECT id FROM riders WHERE id = ${id} AND user_id = ${userId}`;
  if (!rider) throw forbidden('Riders can only act on their own account');
}

export async function riderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/riders/:id/location',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Ingest a rider location ping',
        description:
          'Upserts the rider current location, refreshes last_seen_at, brings the rider online when they were silent for 60s, and pushes a location + ETA event to customers tracking the rider active orders. Coordinates are WGS84; optional accuracy_m, heading and speed_mps are stored for diagnostics.',
        security: [{ bearerAuth: [] }],
        params: RiderParams,
        body: LocationBody,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'rider', 'admin');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Rider');
      if (user.role === 'rider' && user.actorId !== id) throw forbidden('Riders can only send their own location');
      enforceRateLimit(reply, `riders:location:${id}`, 120, 60_000);

      const body = request.body as {
        lat: number;
        lng: number;
        accuracy?: number;
        accuracy_m?: number;
        heading?: number;
        speed?: number;
        speed_mps?: number;
      };
      if (user.role === 'admin') {
        const [exists] = await sql`SELECT 1 FROM riders WHERE id = ${id}`;
        if (!exists) throw notFound('Rider');
      }

      const result = await recordRiderLocation(sql, id, {
        lat: body.lat,
        lng: body.lng,
        accuracy_m: body.accuracy_m ?? body.accuracy,
        heading: body.heading,
        speed_mps: body.speed_mps ?? body.speed,
      });
      return {
        ok: true,
        rider_id: id,
        online: true,
        received_at: result.receivedAt,
        active_orders: result.activeOrders,
        came_online: result.cameOnline,
      };
    },
  );

  app.get(
    '/api/riders/:id/offers',
    {
      schema: {
        tags: ['Riders'],
        summary: 'List the rider pending delivery offers',
        description:
          'Returns only pending offers that have not expired. Each offer includes the expiry timestamp, pickup, dropoff, distance, items, total and surge multiplier. `offer_id` is what the accept endpoint expects.',
        security: [{ bearerAuth: [] }],
        params: RiderParams,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'rider', 'admin');
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Rider');
      if (user.role === 'rider') {
        if (user.actorId !== id) throw forbidden('Riders can only view their own offers');
        enforceRateLimit(reply, `riders:offers:${id}`, 600, 60_000);
      }
      const [exists] = await sql`SELECT 1 FROM riders WHERE id = ${id}`;
      if (!exists) throw notFound('Rider');
      const offers = await listOffersForRider(sql, id);
      return { offers };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Accept a delivery offer',
        description:
          'Atomically converts the reserved capacity slot into an active assignment. Acceptance is rejected after the 30 second expiry, if the rider is offline, or if the offer was already expired or cancelled. Retrying an already accepted offer is idempotent.',
        security: [{ bearerAuth: [] }],
        params: OfferParams,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'rider');
      const { id, offerId } = request.params as { id: string; offerId: string };
      await requireRiderSelf(id, user.userId);
      enforceRateLimit(reply, `riders:accept:${id}`, 600, 60_000);
      if (!isUuid(offerId)) throw notFound('Offer');

      const detail = await acceptOffer(sql, id, offerId);
      return {
        offer_id: offerId,
        order_id: detail.id,
        status: 'ACCEPTED',
        rider_id: id,
        order: detail,
      };
    },
  );
}
