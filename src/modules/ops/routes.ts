import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { jsonValue, sql } from '../../db/pool.js';
import { errorResponses } from '../../lib/errors.js';
import { authenticate, requireRole } from '../../lib/auth.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { getOrderDetail, toIso } from '../orders/service.js';
import { classifyDelay, type DelayReason } from '../support/delay.js';

function surgeMultiplier(demand: number, slots: number): number {
  const ratio = demand / Math.max(1, slots);
  return Math.round((1 + Math.min(1, Math.max(0, ratio - 0.5) * 0.5)) * 100) / 100;
}

export async function opsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/api/ops/delays',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Classify delay reasons for recent and active orders',
        description: 'Admin only. Classifies each order from timestamps and dispatch data and stores the latest classification.',
        security: [{ bearerAuth: [] }],
        querystring: Type.Object({ window_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10080 })) }, { additionalProperties: true }),
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'admin');
      enforceRateLimit(reply, `ops:delays:${user.userId}`, 120, 60_000);
      const query = request.query as { window_minutes?: number };
      const windowMinutes = query.window_minutes ?? 180;
      const nowMs = Date.now();
      const cutoff = new Date(nowMs - windowMinutes * 60_000);

      const rows = await sql<{ id: string }[]>`
        SELECT id FROM orders
        WHERE created_at >= ${cutoff} OR status NOT IN ('DELIVERED', 'CANCELLED')
        ORDER BY created_at DESC
        LIMIT 500
      `;

      const byReason: Record<string, number> = {};
      const classified: Array<Record<string, unknown>> = [];
      let lateCount = 0;

      for (const row of rows) {
        const detail = await getOrderDetail(sql, row.id);
        if (!detail) continue;
        const [offerCounts] = await sql<{ pending: number; missed: number }[]>`
          SELECT
            count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
            count(*) FILTER (WHERE status IN ('EXPIRED', 'DECLINED', 'CANCELLED'))::int AS missed
          FROM offers WHERE order_id = ${row.id}
        `;
        const classification = classifyDelay(detail, {
          pendingOffers: offerCounts?.pending ?? 0,
          missedOffers: offerCounts?.missed ?? 0,
          nowMs,
        });
        if (classification.is_late) lateCount += 1;
        byReason[classification.reason] = (byReason[classification.reason] ?? 0) + 1;

        await sql`
          INSERT INTO delay_classifications (order_id, is_late, reason, minutes_late, details, classified_at)
          VALUES (${detail.id}, ${classification.is_late}, ${classification.reason}, ${classification.minutes_late},
                  ${sql.json(jsonValue(classification))}, clock_timestamp())
          ON CONFLICT (order_id) DO UPDATE SET
            is_late = EXCLUDED.is_late, reason = EXCLUDED.reason, minutes_late = EXCLUDED.minutes_late,
            details = EXCLUDED.details, classified_at = clock_timestamp()
        `;

        classified.push({
          order_id: detail.id,
          status: detail.status,
          payment_status: detail.payment_status,
          is_late: classification.is_late,
          reason: classification.reason as DelayReason,
          minutes_late: classification.minutes_late,
          summary: classification.summary,
          promised_at: classification.promised_at,
        });
      }

      return {
        window_minutes: windowMinutes,
        evaluated_at: new Date(nowMs).toISOString(),
        totals: { orders: classified.length, late: lateCount, by_reason: byReason },
        orders: classified,
      };
    },
  );

  app.get(
    '/api/ops/surge',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Current demand/supply multiplier by pickup cell',
        description:
          'Admin only. Cells are 0.01 degree buckets around pickup points. The multiplier is used as dispatch priority and shown on offers; it never changes an order total after creation.',
        security: [{ bearerAuth: [] }],
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'admin');
      enforceRateLimit(reply, `ops:surge:${user.userId}`, 120, 60_000);

      const demandRows = await sql<{ lat: number; lng: number; waiting: number; oldest_ready_at: Date | string | null }[]>`
        SELECT round(r.lat::numeric, 2)::float8 AS lat, round(r.lng::numeric, 2)::float8 AS lng,
               count(*)::int AS waiting, min(o.ready_at) AS oldest_ready_at
        FROM orders o
        JOIN restaurants r ON r.id = o.restaurant_id
        WHERE o.status = 'READY' AND o.rider_id IS NULL
        GROUP BY 1, 2
      `;
      const supplyRows = await sql<{ lat: number; lng: number; free_slots: number }[]>`
        SELECT round(l.lat::numeric, 2)::float8 AS lat, round(l.lng::numeric, 2)::float8 AS lng,
               COALESCE(sum(GREATEST(0, r.capacity - r.active_count - r.reserved_count)), 0)::int AS free_slots
        FROM riders r
        JOIN rider_locations l ON l.rider_id = r.id
        WHERE r.status = 'ONLINE'
          AND r.last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})
        GROUP BY 1, 2
      `;

      const cells = new Map<string, { lat: number; lng: number; waiting: number; free_slots: number; multiplier: number; oldest_ready_at: string | null }>();
      const keyOf = (lat: number, lng: number) => `${lat.toFixed(2)},${lng.toFixed(2)}`;
      const ensure = (lat: number, lng: number) => {
        const key = keyOf(lat, lng);
        let cell = cells.get(key);
        if (!cell) {
          cell = { lat, lng, waiting: 0, free_slots: 0, multiplier: 1, oldest_ready_at: null };
          cells.set(key, cell);
        }
        return cell;
      };
      for (const row of demandRows) {
        const cell = ensure(row.lat, row.lng);
        cell.waiting = row.waiting;
        cell.oldest_ready_at = row.oldest_ready_at ? toIso(row.oldest_ready_at) : null;
      }
      for (const row of supplyRows) {
        ensure(row.lat, row.lng).free_slots = row.free_slots;
      }
      const result = [...cells.values()].map((cell) => ({
        ...cell,
        multiplier: surgeMultiplier(cell.waiting, cell.free_slots),
      }));
      result.sort((a, b) => b.multiplier - a.multiplier || b.waiting - a.waiting);
      return { generated_at: new Date().toISOString(), surge_enabled: config.surgeEnabled, cells: result };
    },
  );

  app.get(
    '/api/ops/audit',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Check dispatch invariants',
        description:
          'Admin only. Reports duplicate active assignments, riders whose counters disagree with the assignment/offer rows, over-capacity riders, and stale running jobs. Used by tests and the simulator.',
        security: [{ bearerAuth: [] }],
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'admin');
      enforceRateLimit(reply, `ops:audit:${user.userId}`, 120, 60_000);

      const duplicateAssignments = await sql`
        SELECT order_id, count(*)::int AS active_assignments
        FROM assignments WHERE status = 'ACTIVE'
        GROUP BY order_id HAVING count(*) > 1
      `;
      const duplicatePendingOffers = await sql`
        SELECT order_id, count(*)::int AS pending_offers
        FROM offers WHERE status = 'PENDING'
        GROUP BY order_id HAVING count(*) > 1
      `;
      const counterMismatches = await sql`
        SELECT r.id AS rider_id, r.capacity, r.active_count, r.reserved_count,
               (SELECT count(*)::int FROM assignments a WHERE a.rider_id = r.id AND a.status = 'ACTIVE') AS actual_active,
               (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING') AS actual_pending
        FROM riders r
        WHERE r.active_count <> (SELECT count(*)::int FROM assignments a WHERE a.rider_id = r.id AND a.status = 'ACTIVE')
           OR r.reserved_count <> (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')
           OR r.active_count + r.reserved_count > r.capacity
      `;
      const staleJobs = await sql`
        SELECT id, kind, dedupe_key, locked_until FROM jobs
        WHERE status = 'RUNNING' AND locked_until < clock_timestamp()
      `;

      const violations: Array<Record<string, unknown>> = [];
      for (const row of duplicateAssignments) violations.push({ type: 'duplicate_active_assignment', ...row });
      for (const row of duplicatePendingOffers) violations.push({ type: 'duplicate_pending_offer', ...row });
      for (const row of counterMismatches) violations.push({ type: 'rider_counter_mismatch', ...row });
      for (const row of staleJobs) violations.push({ type: 'stale_running_job', ...row });

      return { ok: violations.length === 0, checked_at: new Date().toISOString(), violations };
    },
  );
}
