import { config } from '../../config.js';
import type { Db, Queryable } from '../../db/pool.js';
import { AppError, conflict, forbidden, notFound } from '../../lib/errors.js';
import { computeEta } from '../../lib/eta.js';
import { enqueueDispatch, enqueueExpireOffer, dispatchPriority } from '../../workers/queue.js';
import { getOrderDetail, isUuid, notifyOrderLocation, recordOrderEvent, toIso, type OrderDetail } from '../orders/service.js';
import type { OrderStatus } from '../orders/state.js';

export interface JobRow {
  id: string;
  kind: 'DISPATCH' | 'EXPIRE_OFFER';
  dedupe_key: string;
  order_id: string | null;
  offer_id: string | null;
  priority: number;
  status: 'PENDING' | 'RUNNING';
  attempts: number;
}

interface LockedOrder {
  id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  rider_id: string | null;
  dispatch_round: number;
  dropoff_lat: number;
  dropoff_lng: number;
}

interface PendingOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  expires_at: Date | string;
}

interface CandidateRow {
  id: string;
  distance_meters: number;
}

interface OfferExpiryRow {
  id: string;
  expires_at: Date | string;
}

export async function claimJobs(client: Db, limit: number): Promise<JobRow[]> {
  return client.begin(async (tx) => {
    return tx<JobRow[]>`
      WITH due AS (
        SELECT id FROM jobs
        WHERE (status = 'PENDING' AND available_at <= clock_timestamp())
           OR (status = 'RUNNING' AND locked_until < clock_timestamp())
        ORDER BY priority DESC, available_at ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE jobs j
      SET status = 'RUNNING', locked_until = clock_timestamp() + interval '30 seconds',
          attempts = j.attempts + 1, updated_at = clock_timestamp()
      FROM due
      WHERE j.id = due.id
      RETURNING j.id::text AS id, j.kind, j.dedupe_key, j.order_id, j.offer_id, j.priority, j.status, j.attempts
    `;
  });
}

async function finishJob(tx: Queryable, jobId: string): Promise<void> {
  await tx`DELETE FROM jobs WHERE id = ${jobId}`;
}

async function rescheduleJob(tx: Queryable, job: JobRow, delayMs: number, orderId?: string): Promise<void> {
  let priority = job.priority;
  if (job.kind === 'DISPATCH' && orderId) priority = await dispatchPriority(tx, orderId);
  await tx`
    UPDATE jobs
    SET status = 'PENDING', available_at = clock_timestamp() + (${delayMs} * interval '1 millisecond'),
        locked_until = NULL, priority = ${priority}, updated_at = clock_timestamp()
    WHERE id = ${job.id}
  `;
}

async function findCandidates(
  tx: Queryable,
  orderId: string,
  pickup: { lat: number; lng: number },
  round: number,
  excludedAlreadyTried: boolean,
): Promise<CandidateRow[]> {
  return tx<CandidateRow[]>`
    WITH pickup AS (
      SELECT ST_SetSRID(ST_MakePoint(${pickup.lng}, ${pickup.lat}), 4326)::geography AS g
    )
    SELECT r.id, ST_Distance(l.geog, pickup.g)::float8 AS distance_meters
    FROM riders r
    JOIN rider_locations l ON l.rider_id = r.id
    CROSS JOIN pickup
    WHERE r.status = 'ONLINE'
      AND r.last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})
      AND r.active_count + r.reserved_count < r.capacity
      AND ST_DWithin(l.geog, pickup.g, ${config.offerRadiusMeters})
      AND (
        ${excludedAlreadyTried} = false
        OR NOT EXISTS (
          SELECT 1 FROM offers f
          WHERE f.order_id = ${orderId} AND f.rider_id = r.id AND f.dispatch_round = ${round}
        )
      )
    ORDER BY l.geog <-> pickup.g, distance_meters ASC
    LIMIT 25
  `;
}

async function expirePendingOfferTx(tx: Queryable, offer: PendingOfferRow, enqueueNext: boolean): Promise<void> {
  await tx`
    UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
    WHERE id = ${offer.id} AND status = 'PENDING'
  `;
  await tx`UPDATE riders SET reserved_count = GREATEST(reserved_count - 1, 0) WHERE id = ${offer.rider_id}`;
  if (enqueueNext) await enqueueDispatch(tx, offer.order_id);
}

async function handleDispatchJob(client: Db, job: JobRow): Promise<void> {
  if (!job.order_id) {
    await finishJob(client, job.id);
    return;
  }

  await client.begin(async (tx) => {
    const [order] = await tx<LockedOrder[]>`
      SELECT id, restaurant_id, status, payment_status, rider_id, dispatch_round, dropoff_lat, dropoff_lng
      FROM orders WHERE id = ${job.order_id}
      FOR UPDATE
    `;
    if (!order || order.status !== 'READY' || order.payment_status !== 'PAID' || order.rider_id !== null) {
      await finishJob(tx, job.id);
      return;
    }

    const [activeAssignment] = await tx`
      SELECT 1 FROM assignments WHERE order_id = ${order.id} AND status = 'ACTIVE'
    `;
    if (activeAssignment) {
      await finishJob(tx, job.id);
      return;
    }

    let round = order.dispatch_round;
    const [pending] = await tx<PendingOfferRow[]>`
      SELECT id, order_id, rider_id, expires_at FROM offers
      WHERE order_id = ${order.id} AND status = 'PENDING'
      FOR UPDATE
    `;
    if (pending) {
      const [clock] = await tx<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
      if (new Date(pending.expires_at).getTime() > new Date(clock.now).getTime()) {
        await finishJob(tx, job.id);
        return;
      }
      await expirePendingOfferTx(tx, pending, false);
    }

    const [restaurant] = await tx<{ lat: number; lng: number }[]>`
      SELECT lat, lng FROM restaurants WHERE id = ${order.restaurant_id}
    `;
    if (!restaurant) {
      await finishJob(tx, job.id);
      return;
    }
    const pickup = { lat: restaurant.lat, lng: restaurant.lng };

    const candidates = await findCandidates(tx, order.id, pickup, round, true);
    if (candidates.length === 0) {
      const [tried] = await tx<{ n: number }[]>`
        WITH pickup AS (
          SELECT ST_SetSRID(ST_MakePoint(${pickup.lng}, ${pickup.lat}), 4326)::geography AS g
        )
        SELECT count(*)::int AS n
        FROM riders r
        JOIN rider_locations l ON l.rider_id = r.id
        CROSS JOIN pickup
        WHERE r.status = 'ONLINE'
          AND r.last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})
          AND r.active_count + r.reserved_count < r.capacity
          AND ST_DWithin(l.geog, pickup.g, ${config.offerRadiusMeters})
          AND EXISTS (
            SELECT 1 FROM offers f
            WHERE f.order_id = ${order.id} AND f.rider_id = r.id AND f.dispatch_round = ${round}
          )
      `;
      if ((tried?.n ?? 0) > 0) {
        round += 1;
        await tx`UPDATE orders SET dispatch_round = ${round}, updated_at = clock_timestamp() WHERE id = ${order.id}`;
        await rescheduleJob(tx, job, 50, order.id);
      } else {
        await rescheduleJob(tx, job, config.dispatchRetryMs, order.id);
      }
      return;
    }

    for (const candidate of candidates) {
      const [reserved] = await tx<{ id: string }[]>`
        UPDATE riders
        SET reserved_count = reserved_count + 1
        WHERE id = ${candidate.id}
          AND status = 'ONLINE'
          AND last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})
          AND active_count + reserved_count < capacity
        RETURNING id
      `;
      if (!reserved) continue;

      const surgeMultiplier = config.surgeEnabled ? Math.max(1, Math.min(2, job.priority / 100)) : 1;
      const [offer] = await tx<OfferExpiryRow[]>`
        INSERT INTO offers (order_id, rider_id, expires_at, distance_meters, surge_multiplier, dispatch_round)
        VALUES (
          ${order.id}, ${reserved.id},
          clock_timestamp() + (${config.offerTtlMs} * interval '1 millisecond'),
          ${candidate.distance_meters}, ${surgeMultiplier}, ${round}
        )
        RETURNING id, expires_at
      `;
      await enqueueExpireOffer(tx, offer.id, order.id, offer.expires_at);
      await finishJob(tx, job.id);
      return;
    }

    await rescheduleJob(tx, job, 200, order.id);
  });
}

async function handleExpireJob(client: Db, job: JobRow): Promise<void> {
  if (!job.offer_id) {
    await finishJob(client, job.id);
    return;
  }

  await client.begin(async (tx) => {
    const [offer] = await tx<PendingOfferRow[]>`
      SELECT id, order_id, rider_id, expires_at FROM offers WHERE id = ${job.offer_id}
      FOR UPDATE
    `;
    if (!offer || offer.id === undefined) {
      await finishJob(tx, job.id);
      return;
    }
    const [statusRow] = await tx<{ status: string }[]>`SELECT status FROM offers WHERE id = ${offer.id}`;
    if (!statusRow || statusRow.status !== 'PENDING') {
      await finishJob(tx, job.id);
      return;
    }

    const [clock] = await tx<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (new Date(offer.expires_at).getTime() > new Date(clock.now).getTime()) {
      await tx`
        UPDATE jobs
        SET status = 'PENDING', available_at = ${offer.expires_at}, locked_until = NULL, updated_at = clock_timestamp()
        WHERE id = ${job.id}
      `;
      return;
    }

    await expirePendingOfferTx(tx, offer, true);
    await finishJob(tx, job.id);
  });
}

export async function processJob(client: Db, job: JobRow): Promise<void> {
  try {
    if (job.kind === 'DISPATCH') await handleDispatchJob(client, job);
    else await handleExpireJob(client, job);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await client`
      UPDATE jobs
      SET status = 'PENDING', available_at = clock_timestamp() + interval '2 seconds',
          locked_until = NULL, last_error = ${message.slice(0, 500)}, updated_at = clock_timestamp()
      WHERE id = ${job.id}
    `;
  }
}

export async function processDueJobs(client: Db, limit = config.workerBatchSize): Promise<number> {
  const jobs = await claimJobs(client, limit);
  if (jobs.length === 0) return 0;
  await Promise.all(jobs.map((job) => processJob(client, job)));
  return jobs.length;
}

export async function sweepOfflineRiders(client: Db): Promise<{ wentOffline: number; releasedOffers: number }> {
  return client.begin(async (tx) => {
    // Lock and release stale offers first. Accepting an offer takes locks in the
    // order -> offer -> rider order, so locking riders first here can deadlock.
    const staleOffers = await tx<PendingOfferRow[]>`
      SELECT f.id, f.order_id, f.rider_id, f.expires_at
      FROM offers f
      JOIN riders r ON r.id = f.rider_id
      WHERE f.status = 'PENDING'
        AND (
          r.status = 'OFFLINE'
          OR r.last_seen_at IS NULL
          OR r.last_seen_at <= clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})
        )
      FOR UPDATE OF f SKIP LOCKED
    `;
    for (const offer of staleOffers) {
      await expirePendingOfferTx(tx, offer, true);
    }

    const gone = await tx<{ id: string }[]>`
      UPDATE riders
      SET status = 'OFFLINE'
      WHERE status = 'ONLINE'
        AND (last_seen_at IS NULL OR last_seen_at <= clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds}))
      RETURNING id
    `;

    return { wentOffline: gone.length, releasedOffers: staleOffers.length };
  });
}

export interface RiderLocationRow {
  lat: number;
  lng: number;
  accuracy_m: number | null;
  heading: number | null;
  speed_mps: number | null;
  updated_at: Date | string;
}

export async function recordRiderLocation(
  client: Db,
  riderId: string,
  input: { lat: number; lng: number; accuracy_m?: number; heading?: number; speed_mps?: number },
): Promise<{ receivedAt: string; activeOrders: number; cameOnline: boolean }> {
  return client.begin(async (tx) => {
    const [rider] = await tx<{ id: string; status: string; was_online: boolean }[]>`
      SELECT id, status,
             (status = 'ONLINE' AND last_seen_at IS NOT NULL
              AND last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})) AS was_online
      FROM riders WHERE id = ${riderId}
      FOR UPDATE
    `;
    if (!rider) throw notFound('Rider');

    await tx`
      INSERT INTO rider_locations (rider_id, lat, lng, geog, accuracy_m, heading, speed_mps, recorded_at, updated_at)
      VALUES (
        ${riderId}, ${input.lat}, ${input.lng},
        ST_SetSRID(ST_MakePoint(${input.lng}, ${input.lat}), 4326)::geography,
        ${input.accuracy_m ?? null}, ${input.heading ?? null}, ${input.speed_mps ?? null},
        clock_timestamp(), clock_timestamp()
      )
      ON CONFLICT (rider_id) DO UPDATE SET
        lat = EXCLUDED.lat, lng = EXCLUDED.lng, geog = EXCLUDED.geog,
        accuracy_m = EXCLUDED.accuracy_m, heading = EXCLUDED.heading, speed_mps = EXCLUDED.speed_mps,
        recorded_at = EXCLUDED.recorded_at, updated_at = EXCLUDED.updated_at
    `;
    const [updated] = await tx<{ now: Date }[]>`
      UPDATE riders
      SET last_seen_at = clock_timestamp(), status = 'ONLINE'
      WHERE id = ${riderId}
      RETURNING last_seen_at AS now
    `;

    const active = await tx<
      {
        id: string;
        status: OrderStatus;
        restaurant_id: string;
        dropoff_lat: number;
        dropoff_lng: number;
        restaurant_lat: number;
        restaurant_lng: number;
      }[]
    >`
      SELECT o.id, o.status, o.restaurant_id, o.dropoff_lat, o.dropoff_lng,
             r.lat AS restaurant_lat, r.lng AS restaurant_lng
      FROM assignments a
      JOIN orders o ON o.id = a.order_id
      JOIN restaurants r ON r.id = o.restaurant_id
      WHERE a.rider_id = ${riderId}
        AND a.status = 'ACTIVE'
        AND o.status IN ('READY', 'PICKED_UP')
    `;

    for (const order of active) {
      const eta = computeEta({
        status: order.status,
        hasRider: true,
        pickup: { lat: order.restaurant_lat, lng: order.restaurant_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: { lat: input.lat, lng: input.lng },
        speedMps: config.etaSpeedMps,
        roadFactor: config.etaRoadFactor,
        pickupBufferSeconds: config.etaPickupBufferSeconds,
      });
      await notifyOrderLocation(tx, order.id, {
        event: 'location',
        order_id: order.id,
        rider_id: riderId,
        status: order.status,
        lat: input.lat,
        lng: input.lng,
        ...eta,
        rider_online: true,
        stale: false,
      });
    }

    if (!rider.was_online) {
      const waiting = await tx<{ id: string }[]>`
        SELECT id FROM orders
        WHERE status = 'READY' AND rider_id IS NULL
        ORDER BY ready_at ASC NULLS LAST
        LIMIT 20
      `;
      for (const order of waiting) await enqueueDispatch(tx, order.id);
    }

    return {
      receivedAt: toIso(updated.now),
      activeOrders: active.length,
      cameOnline: !rider.was_online,
    };
  });
}

export interface OfferView {
  offer_id: string;
  order_id: string;
  status: 'PENDING';
  expires_at: string;
  expires_in_ms: number;
  pickup: { name: string; lat: number; lng: number; address: string | null };
  dropoff: { lat: number; lng: number; address: string | null };
  distance_meters: number;
  total: number;
  surge_multiplier: number;
  items: Array<{ name: string; quantity: number; unit_price: number }>;
}

export async function listOffersForRider(client: Db, riderId: string): Promise<OfferView[]> {
  const rows = await client<
    {
      offer_id: string;
      order_id: string;
      expires_at: Date | string;
      distance_meters: number | null;
      surge_multiplier: number;
      total_minor: number;
      dropoff_lat: number;
      dropoff_lng: number;
      dropoff_address: string | null;
      restaurant_name: string;
      restaurant_lat: number;
      restaurant_lng: number;
      restaurant_address: string | null;
      expires_in_ms: number;
    }[]
  >`
    SELECT f.id AS offer_id, f.order_id, f.expires_at, f.distance_meters,
           f.surge_multiplier::float8 AS surge_multiplier,
           o.total_minor, o.dropoff_lat, o.dropoff_lng, o.dropoff_address,
           r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
           r.address AS restaurant_address,
           GREATEST(0, EXTRACT(EPOCH FROM (f.expires_at - clock_timestamp())) * 1000)::int AS expires_in_ms
    FROM offers f
    JOIN orders o ON o.id = f.order_id
    JOIN restaurants r ON r.id = o.restaurant_id
    WHERE f.rider_id = ${riderId}
      AND f.status = 'PENDING'
      AND f.expires_at > clock_timestamp()
    ORDER BY f.expires_at ASC
  `;

  const offers: OfferView[] = [];
  for (const row of rows) {
    const items = await client<{ name: string; quantity: number; unit_price_minor: number }[]>`
      SELECT name, quantity, unit_price_minor FROM order_items WHERE order_id = ${row.order_id} ORDER BY id
    `;
    offers.push({
      offer_id: row.offer_id,
      order_id: row.order_id,
      status: 'PENDING',
      expires_at: toIso(row.expires_at),
      expires_in_ms: row.expires_in_ms,
      pickup: {
        name: row.restaurant_name,
        lat: row.restaurant_lat,
        lng: row.restaurant_lng,
        address: row.restaurant_address,
      },
      dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng, address: row.dropoff_address },
      distance_meters: Math.round(row.distance_meters ?? 0),
      total: row.total_minor,
      surge_multiplier: row.surge_multiplier,
      items: items.map((item) => ({ name: item.name, quantity: item.quantity, unit_price: item.unit_price_minor })),
    });
  }
  return offers;
}

interface LockedRider {
  id: string;
  status: 'ONLINE' | 'OFFLINE';
  online: boolean;
  capacity: number;
  active_count: number;
  reserved_count: number;
}

interface LockedOffer {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';
  expires_at: Date | string;
}

type AcceptOutcome =
  | { ok: true; offerId: string; orderId: string; assignmentId: string; detail: OrderDetail }
  | { ok: false; error: AppError };

export async function acceptOffer(client: Db, riderId: string, offerId: string): Promise<OrderDetail> {
  if (!isUuid(offerId)) throw notFound('Offer');

  const outcome = await client.begin(async (tx): Promise<AcceptOutcome> => {
    const [lookup] = await tx<{ order_id: string; rider_id: string }[]>`
      SELECT order_id, rider_id FROM offers WHERE id = ${offerId}
    `;
    if (!lookup) throw notFound('Offer');
    if (lookup.rider_id !== riderId) throw forbidden('This offer belongs to a different rider');

    const [order] = await tx<LockedOrder[]>`
      SELECT id, restaurant_id, status, payment_status, rider_id, dispatch_round, dropoff_lat, dropoff_lng
      FROM orders WHERE id = ${lookup.order_id}
      FOR UPDATE
    `;
    if (!order) throw notFound('Order');

    const [offer] = await tx<LockedOffer[]>`
      SELECT id, order_id, rider_id, status, expires_at FROM offers WHERE id = ${offerId}
      FOR UPDATE
    `;
    if (!offer) throw notFound('Offer');

    if (offer.status === 'ACCEPTED') {
      const [assignment] = await tx<{ id: string }[]>`
        SELECT id FROM assignments WHERE offer_id = ${offer.id}
      `;
      const detail = await getOrderDetail(tx, offer.order_id);
      if (!detail || !assignment) throw new Error('Accepted offer is missing its assignment');
      return { ok: true, offerId: offer.id, orderId: offer.order_id, assignmentId: assignment.id, detail };
    }

    if (offer.status !== 'PENDING') {
      return {
        ok: false,
        error: conflict('OFFER_NOT_ACTIVE', `This offer is no longer active (${offer.status})`, { status: offer.status }),
      };
    }

    const [clock] = await tx<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const now = new Date(clock.now);

    const expireOffer = async (): Promise<void> => {
      await tx`
        UPDATE offers SET status = 'EXPIRED', responded_at = clock_timestamp()
        WHERE id = ${offer.id} AND status = 'PENDING'
      `;
      await tx`UPDATE riders SET reserved_count = GREATEST(reserved_count - 1, 0) WHERE id = ${offer.rider_id}`;
      await enqueueDispatch(tx, offer.order_id);
    };

    if (new Date(offer.expires_at).getTime() <= now.getTime()) {
      await expireOffer();
      return {
        ok: false,
        error: conflict('OFFER_EXPIRED', 'This offer has expired; it has been passed to the next rider', {
          offer_id: offer.id,
          order_id: offer.order_id,
        }),
      };
    }

    if (order.status !== 'READY' || order.rider_id !== null) {
      await expireOffer();
      return {
        ok: false,
        error: conflict('ORDER_NOT_AVAILABLE', 'This order is no longer waiting for a rider', {
          order_id: order.id,
          status: order.status,
        }),
      };
    }

    const [rider] = await tx<LockedRider[]>`
      SELECT id, status, capacity, active_count, reserved_count,
             (status = 'ONLINE' AND last_seen_at IS NOT NULL
              AND last_seen_at > clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds})) AS online
      FROM riders WHERE id = ${riderId}
      FOR UPDATE
    `;
    if (!rider) throw notFound('Rider');
    if (!rider.online) {
      await expireOffer();
      return {
        ok: false,
        error: conflict('RIDER_OFFLINE', 'You are offline; send a location ping and wait for the next offer', {
          offer_id: offer.id,
        }),
      };
    }

    const [converted] = await tx<{ id: string }[]>`
      UPDATE riders
      SET reserved_count = reserved_count - 1, active_count = active_count + 1
      WHERE id = ${riderId} AND reserved_count > 0
      RETURNING id
    `;
    if (!converted) {
      throw conflict('CAPACITY_EXCEEDED', 'Rider capacity is not available for this offer');
    }

    await tx`
      UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
      WHERE id = ${offer.id}
    `;
    const [assignment] = await tx<{ id: string }[]>`
      INSERT INTO assignments (order_id, rider_id, offer_id)
      VALUES (${order.id}, ${riderId}, ${offer.id})
      RETURNING id
    `;
    await tx`
      UPDATE orders
      SET rider_id = ${riderId}, assigned_at = clock_timestamp(), updated_at = clock_timestamp()
      WHERE id = ${order.id}
    `;
    await recordOrderEvent(tx, order.id, 'rider_assigned', {
      event: 'rider_assigned',
      status: 'READY',
      rider_id: riderId,
      assignment_id: assignment.id,
      offer_id: offer.id,
    });

    const detail = await getOrderDetail(tx, order.id);
    if (!detail) throw new Error('Order disappeared while accepting an offer');
    return { ok: true, offerId: offer.id, orderId: order.id, assignmentId: assignment.id, detail };
  });

  if (!outcome.ok) throw outcome.error;
  return outcome.detail;
}
