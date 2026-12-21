import { randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { sql } from '../../db/pool.js';
import { AppError, errorResponses } from '../../lib/errors.js';
import { signToken } from '../../lib/auth.js';
import { jitterPoint, roundCoord, type Point } from '../../lib/geo.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { seedDefaultMenu } from '../restaurants/menu.js';

const Near = Type.Object({ lat: Type.Number({ minimum: -90, maximum: 90 }), lng: Type.Number({ minimum: -180, maximum: 180 }) });

const EvalActorsBody = Type.Object(
  {
    riders: Type.Integer({ minimum: 0, maximum: 1000 }),
    restaurants: Type.Integer({ minimum: 0, maximum: 1000 }),
    customers: Type.Integer({ minimum: 0, maximum: 1000 }),
    near: Near,
    rider_capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 2 })),
  },
  { additionalProperties: true },
);

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
}
interface SimpleActor {
  id: string;
  token: string;
}

export async function evalRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Create ready-to-use riders, restaurants and customers (enabled by ENABLE_EVAL)',
        description:
          'Test hook. Disabled with a 404 unless ENABLE_EVAL=true. Riders start ONLINE near `near` with a seeded location; restaurants have the default menu; customers have a dropoff near `near`. Tokens are regular JWTs for the created actors.',
        body: EvalActorsBody,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      if (!config.enableEval) throw new AppError(404, 'NOT_FOUND', 'Resource not found');
      enforceRateLimit(reply, `eval:actors:${request.ip}`, 30, 60_000);
      const body = request.body as {
        riders: number;
        restaurants: number;
        customers: number;
        near: Point;
        rider_capacity?: number;
      };
      const near = { lat: body.near.lat, lng: body.near.lng };
      const capacity = body.rider_capacity ?? 2;
      const total = body.riders + body.restaurants + body.customers;
      if (total > 3000) throw new AppError(400, 'VALIDATION_ERROR', 'At most 3000 actors can be created per call');

      const result = await sql.begin(async (tx) => {
        const riders: RiderActor[] = [];
        const restaurants: SimpleActor[] = [];
        const customers: SimpleActor[] = [];

        for (let i = 0; i < body.riders; i += 1) {
          const email = `eval-rider-${randomUUID()}@tomato.local`;
          const name = `Eval Rider ${i + 1}`;
          const [user] = await tx<{ id: string }[]>`
            INSERT INTO users (role, name, email) VALUES ('rider', ${name}, ${email}) RETURNING id
          `;
          const [rider] = await tx<{ id: string }[]>`
            INSERT INTO riders (user_id, name, capacity, status, last_seen_at)
            VALUES (${user.id}, ${name}, ${capacity}, 'ONLINE', clock_timestamp())
            RETURNING id
          `;
          const point = jitterPoint(near, 350);
          await tx`
            INSERT INTO rider_locations (rider_id, lat, lng, geog, updated_at)
            VALUES (${rider.id}, ${point.lat}, ${point.lng},
                    ST_SetSRID(ST_MakePoint(${point.lng}, ${point.lat}), 4326)::geography, clock_timestamp())
          `;
          const token = await signToken({ userId: user.id, role: 'rider', actorId: rider.id, name });
          riders.push({ id: rider.id, token, capacity });
        }

        for (let i = 0; i < body.restaurants; i += 1) {
          const email = `eval-restaurant-${randomUUID()}@tomato.local`;
          const name = `Eval Kitchen ${i + 1}`;
          const [user] = await tx<{ id: string }[]>`
            INSERT INTO users (role, name, email) VALUES ('restaurant', ${name}, ${email}) RETURNING id
          `;
          const point = jitterPoint(near, 200);
          const [restaurant] = await tx<{ id: string }[]>`
            INSERT INTO restaurants (user_id, name, lat, lng, address, prep_time_seconds)
            VALUES (${user.id}, ${name}, ${point.lat}, ${point.lng}, ${`Near ${near.lat.toFixed(4)}, ${near.lng.toFixed(4)}`}, 600)
            RETURNING id
          `;
          await seedDefaultMenu(tx, restaurant.id);
          const token = await signToken({ userId: user.id, role: 'restaurant', actorId: restaurant.id, name });
          restaurants.push({ id: restaurant.id, token });
        }

        for (let i = 0; i < body.customers; i += 1) {
          const email = `eval-customer-${randomUUID()}@tomato.local`;
          const name = `Eval Customer ${i + 1}`;
          const [user] = await tx<{ id: string }[]>`
            INSERT INTO users (role, name, email) VALUES ('customer', ${name}, ${email}) RETURNING id
          `;
          const point = jitterPoint(near, 700);
          const [customer] = await tx<{ id: string }[]>`
            INSERT INTO customers (user_id, name, lat, lng, address)
            VALUES (${user.id}, ${name}, ${roundCoord(point.lat)}, ${roundCoord(point.lng)}, ${`Near ${near.lat.toFixed(4)}, ${near.lng.toFixed(4)}`})
            RETURNING id
          `;
          const token = await signToken({ userId: user.id, role: 'customer', actorId: customer.id, name });
          customers.push({ id: customer.id, token });
        }

        return { riders, restaurants, customers };
      });

      return result;
    },
  );
}
