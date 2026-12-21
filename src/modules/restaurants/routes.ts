import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql } from '../../db/pool.js';
import { errorResponses, notFound } from '../../lib/errors.js';
import { isUuid } from '../orders/service.js';

const IdParams = Type.Object({ id: Type.String() });

export async function restaurantRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/restaurants',
    {
      schema: {
        tags: ['Restaurants'],
        summary: 'List restaurants',
        response: errorResponses,
      },
    },
    async () => {
      const restaurants = await sql`
        SELECT id, name, lat, lng, address, prep_time_seconds, created_at
        FROM restaurants ORDER BY name ASC LIMIT 200
      `;
      return { restaurants };
    },
  );

  app.get(
    '/api/restaurants/:id/menu',
    {
      schema: {
        tags: ['Restaurants'],
        summary: 'Get a restaurant and its current menu',
        params: IdParams,
        response: errorResponses,
      },
    },
    async (request) => {
      const { id } = request.params as { id: string };
      if (!isUuid(id)) throw notFound('Restaurant');
      const [restaurant] = await sql`
        SELECT id, name, lat, lng, address, prep_time_seconds FROM restaurants WHERE id = ${id}
      `;
      if (!restaurant) throw notFound('Restaurant');
      const rows = await sql`
        SELECT id, name, description, price_minor, category, is_available
        FROM menu_items
        WHERE restaurant_id = ${id}
        ORDER BY category NULLS LAST, name ASC
      `;
      return {
        restaurant,
        items: rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          price: row.price_minor,
          price_minor: row.price_minor,
          category: row.category,
          is_available: row.is_available,
        })),
      };
    },
  );
}
