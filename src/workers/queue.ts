import { config } from '../config.js';
import type { Queryable } from '../db/pool.js';

export async function notifyDispatch(client: Queryable): Promise<void> {
  await client`SELECT pg_notify('dispatch_jobs', '')`;
}

export async function dispatchPriority(client: Queryable, orderId: string): Promise<number> {
  if (!config.surgeEnabled) return 100;
  const [row] = await client<{ demand: number; slots: number }[]>`
    WITH target AS (
      SELECT round(r.lat::numeric, 2) AS cell_lat, round(r.lng::numeric, 2) AS cell_lng
      FROM orders o
      JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = ${orderId}
    ),
    demand AS (
      SELECT count(*)::int AS n
      FROM orders o2
      JOIN restaurants r2 ON r2.id = o2.restaurant_id
      CROSS JOIN target t
      WHERE o2.status = 'READY'
        AND o2.rider_id IS NULL
        AND round(r2.lat::numeric, 2) = t.cell_lat
        AND round(r2.lng::numeric, 2) = t.cell_lng
    ),
    supply AS (
      SELECT COALESCE(sum(GREATEST(0, rd.capacity - rd.active_count - rd.reserved_count)), 0)::int AS slots
      FROM riders rd
      JOIN rider_locations l ON l.rider_id = rd.id
      CROSS JOIN target t
      WHERE rd.status = 'ONLINE'
        AND rd.last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})
        AND round(l.lat::numeric, 2) = t.cell_lat
        AND round(l.lng::numeric, 2) = t.cell_lng
    )
    SELECT d.n AS demand, s.slots AS slots FROM demand d CROSS JOIN supply s
  `;
  if (!row) return 100;
  const ratio = row.demand / Math.max(1, row.slots);
  const multiplier = 1 + Math.min(1, Math.max(0, ratio - 0.5) * 0.5);
  return Math.round(multiplier * 100);
}

export async function enqueueDispatch(client: Queryable, orderId: string, delayMs?: number): Promise<void> {
  const priority = await dispatchPriority(client, orderId);
  if (delayMs !== undefined) {
    await client`
      INSERT INTO jobs (kind, dedupe_key, order_id, priority, available_at)
      VALUES ('DISPATCH', ${`dispatch:${orderId}`}, ${orderId}, ${priority}, clock_timestamp() + (${delayMs} * interval '1 millisecond'))
      ON CONFLICT (dedupe_key) WHERE status IN ('PENDING', 'RUNNING') DO NOTHING
    `;
  } else {
    await client`
      INSERT INTO jobs (kind, dedupe_key, order_id, priority)
      VALUES ('DISPATCH', ${`dispatch:${orderId}`}, ${orderId}, ${priority})
      ON CONFLICT (dedupe_key) WHERE status IN ('PENDING', 'RUNNING') DO NOTHING
    `;
  }
  await notifyDispatch(client);
}

export async function enqueueExpireOffer(client: Queryable, offerId: string, orderId: string, expiresAt: Date | string): Promise<void> {
  await client`
    INSERT INTO jobs (kind, dedupe_key, order_id, offer_id, priority, available_at)
    VALUES ('EXPIRE_OFFER', ${`expire:${offerId}`}, ${orderId}, ${offerId}, 1000, ${expiresAt})
    ON CONFLICT (dedupe_key) WHERE status IN ('PENDING', 'RUNNING') DO NOTHING
  `;
  await notifyDispatch(client);
}

export async function wakeWaitingOrders(client: Queryable, limit = 20): Promise<number> {
  const rows = await client<{ id: string }[]>`
    SELECT o.id
    FROM orders o
    WHERE o.status = 'READY'
      AND o.rider_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
    ORDER BY o.ready_at ASC NULLS LAST
    LIMIT ${limit}
  `;
  for (const row of rows) {
    await enqueueDispatch(client, row.id);
  }
  return rows.length;
}
