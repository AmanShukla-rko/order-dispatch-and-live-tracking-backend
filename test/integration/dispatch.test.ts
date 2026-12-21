import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, sql } from '../../src/db/pool.js';
import { offsetPoint } from '../../src/lib/geo.js';
import { processDueJobs, sweepOfflineRiders } from '../../src/modules/dispatch/service.js';
import {
  NEAR,
  changeStatus,
  createAdmin,
  createCustomer,
  createRestaurant,
  createRider,
  readyOrder,
  request,
  resetDb,
  type TestActor,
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

async function offersFor(rider: TestActor) {
  const response = await request(app, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  expect(response.status).toBe(200);
  return response.body.offers as Array<{
    offer_id: string;
    order_id: string;
    distance_meters: number;
    total: number;
    expires_in_ms: number;
    expires_at: string;
    surge_multiplier: number;
    pickup: { name: string };
    items: Array<{ name: string; quantity: number; unit_price: number }>;
  }>;
}

async function accept(rider: TestActor, offerId: string) {
  return request(app, 'POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, {
    token: rider.token,
    payload: {},
  });
}

async function makeJobsDue(orderId?: string): Promise<void> {
  if (orderId) {
    await sql`UPDATE jobs SET available_at = clock_timestamp() WHERE order_id = ${orderId} AND status = 'PENDING'`;
  } else {
    await sql`UPDATE jobs SET available_at = clock_timestamp() WHERE status = 'PENDING'`;
  }
}

async function riderCounts(riderId: string) {
  const [row] = await sql<{ status: string; capacity: number; active_count: number; reserved_count: number }[]>`
    SELECT status, capacity, active_count, reserved_count FROM riders WHERE id = ${riderId}
  `;
  return row;
}

describe('dispatch offers', () => {
  it('offers a READY order only to the nearest online rider', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const nearRider = await createRider('Near Rider', NEAR);
    const farRider = await createRider('Far Rider', offsetPoint(NEAR, 1_500, 0));
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);

    const nearOffers = await offersFor(nearRider);
    const farOffers = await offersFor(farRider);
    expect(nearOffers).toHaveLength(1);
    expect(farOffers).toHaveLength(0);
    expect(nearOffers[0]).toMatchObject({ order_id: order.id, total: order.total, surge_multiplier: 1 });
    expect(nearOffers[0].pickup.name).toBe(restaurant.name);
    expect(nearOffers[0].items[0]).toMatchObject({ quantity: 1 });
    expect(nearOffers[0].expires_in_ms).toBeGreaterThan(0);
    expect(nearOffers[0].expires_in_ms).toBeLessThanOrEqual(config.offerTtlMs);
    expect(nearOffers[0].distance_meters).toBeLessThan(50);

    expect(await riderCounts(nearRider.id)).toMatchObject({ status: 'ONLINE', reserved_count: 1, active_count: 0 });
    expect(await riderCounts(farRider.id)).toMatchObject({ status: 'ONLINE', reserved_count: 0, active_count: 0 });

    const detail = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(detail.body.status).toBe('READY');
    expect(detail.body.rider_id).toBeNull();

    // Running the worker again while the offer is live must not create another offer.
    expect(await processDueJobs(sql, 50)).toBe(0);
    expect(await offersFor(nearRider)).toHaveLength(1);
    expect(await offersFor(farRider)).toHaveLength(0);
  });

  it('never sends an order to two riders at once', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const riderA = await createRider('Rider A', NEAR);
    const riderB = await createRider('Rider B', offsetPoint(NEAR, 100, 0));
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    const aOffers = await offersFor(riderA);
    const bOffers = await offersFor(riderB);
    expect(aOffers.length + bOffers.length).toBe(1);
    const winner = aOffers.length === 1 ? riderA : riderB;
    const loser = winner.id === riderA.id ? riderB : riderA;
    const offer = (winner.id === riderA.id ? aOffers : bOffers)[0];

    const accepted = await accept(winner, offer.offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.order.rider_id).toBe(winner.id);
    expect(accepted.body.order.status).toBe('READY');

    expect(await offersFor(loser)).toHaveLength(0);
    expect(await riderCounts(winner.id)).toMatchObject({ active_count: 1, reserved_count: 0 });
    expect(await riderCounts(loser.id)).toMatchObject({ active_count: 0, reserved_count: 0 });

    const [assignments] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM assignments WHERE order_id = ${order.id} AND status = 'ACTIVE'
    `;
    expect(assignments.n).toBe(1);
    const [pendingOffers] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM offers WHERE order_id = ${order.id} AND status = 'PENDING'
    `;
    expect(pendingOffers.n).toBe(0);

    // A retried accept is idempotent and does not create a second assignment.
    const retried = await accept(winner, offer.offer_id);
    expect(retried.status).toBe(200);
    expect(retried.body.order.rider_id).toBe(winner.id);
    const [assignmentsAfter] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM assignments WHERE order_id = ${order.id}
    `;
    expect(assignmentsAfter.n).toBe(1);
    expect(await riderCounts(winner.id)).toMatchObject({ active_count: 1, reserved_count: 0 });
  });

  it('enforces rider capacity and dispatches the overflow to another rider', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const riderOne = await createRider('Capacity Rider', NEAR, 2);
    const orders = [
      await readyOrder(app, customer, restaurant),
      await readyOrder(app, customer, restaurant),
      await readyOrder(app, customer, restaurant),
    ];

    await processDueJobs(sql, 50);
    const offers = await offersFor(riderOne);
    expect(offers).toHaveLength(2);
    const offeredOrderIds = new Set(offers.map((offer) => offer.order_id));
    expect(offeredOrderIds.size).toBe(2);
    for (const id of offeredOrderIds) {
      expect(orders.map((order) => order.id)).toContain(id);
    }
    expect(await riderCounts(riderOne.id)).toMatchObject({ capacity: 2, reserved_count: 2, active_count: 0 });

    const thirdOrderId = orders.find((order) => !offeredOrderIds.has(order.id))!.id;
    const [thirdPending] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM offers WHERE order_id = ${thirdOrderId} AND status = 'PENDING'
    `;
    expect(thirdPending.n).toBe(0);

    const firstAccept = await accept(riderOne, offers[0].offer_id);
    const secondAccept = await accept(riderOne, offers[1].offer_id);
    expect(firstAccept.status).toBe(200);
    expect(secondAccept.status).toBe(200);
    expect(await riderCounts(riderOne.id)).toMatchObject({ active_count: 2, reserved_count: 0 });

    const riderTwo = await createRider('Overflow Rider', offsetPoint(NEAR, 300, 0), 1);
    await makeJobsDue(thirdOrderId);
    await processDueJobs(sql, 50);

    expect(await offersFor(riderOne)).toHaveLength(0);
    const overflowOffers = await offersFor(riderTwo);
    expect(overflowOffers).toHaveLength(1);
    expect(overflowOffers[0].order_id).toBe(thirdOrderId);
    const overflowAccept = await accept(riderTwo, overflowOffers[0].offer_id);
    expect(overflowAccept.status).toBe(200);
    expect(overflowAccept.body.order.rider_id).toBe(riderTwo.id);

    const audit = await request(app, 'GET', '/api/ops/audit', { token: (await createAdmin()).token });
    expect(audit.status).toBe(200);
    expect(audit.body.violations).toEqual([]);
  });

  it('reassigns an expired offer to the next rider and rejects the stale offer', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const riderA = await createRider('First Rider', NEAR);
    const riderB = await createRider('Second Rider', offsetPoint(NEAR, 700, 0));
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    const firstOffer = (await offersFor(riderA))[0];
    expect(firstOffer.order_id).toBe(order.id);
    expect(await offersFor(riderB)).toHaveLength(0);

    await sql`UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = ${firstOffer.offer_id}`;
    await sql`UPDATE jobs SET available_at = clock_timestamp() WHERE kind = 'EXPIRE_OFFER' AND offer_id = ${firstOffer.offer_id}`;
    await processDueJobs(sql, 50);

    const [expired] = await sql<{ status: string }[]>`SELECT status FROM offers WHERE id = ${firstOffer.offer_id}`;
    expect(expired.status).toBe('EXPIRED');
    expect(await riderCounts(riderA.id)).toMatchObject({ reserved_count: 0, active_count: 0 });

    const staleAccept = await accept(riderA, firstOffer.offer_id);
    expect(staleAccept.status).toBe(409);
    expect(staleAccept.body.error.code).toBe('OFFER_NOT_ACTIVE');

    await processDueJobs(sql, 50);
    const secondOffers = await offersFor(riderB);
    expect(secondOffers).toHaveLength(1);
    expect(secondOffers[0].order_id).toBe(order.id);
    expect(await offersFor(riderA)).toHaveLength(0);

    const secondAccept = await accept(riderB, secondOffers[0].offer_id);
    expect(secondAccept.status).toBe(200);
    expect(secondAccept.body.order.rider_id).toBe(riderB.id);
    expect(await riderCounts(riderA.id)).toMatchObject({ reserved_count: 0, active_count: 0 });
    expect(await riderCounts(riderB.id)).toMatchObject({ reserved_count: 0, active_count: 1 });

    const offerStatuses = await sql<{ status: string; rider_id: string }[]>`
      SELECT status, rider_id FROM offers WHERE order_id = ${order.id} ORDER BY created_at, id
    `;
    expect(offerStatuses.map((row) => row.status).sort()).toEqual(['ACCEPTED', 'EXPIRED']);
  });

  it('expires an offer at accept time even if the expiry job has not run', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const riderA = await createRider('First Rider', NEAR);
    const riderB = await createRider('Second Rider', offsetPoint(NEAR, 700, 0));
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    const firstOffer = (await offersFor(riderA))[0];
    await sql`UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = ${firstOffer.offer_id}`;

    const lateAccept = await accept(riderA, firstOffer.offer_id);
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');
    expect(lateAccept.body.error.details).toMatchObject({ offer_id: firstOffer.offer_id, order_id: order.id });
    expect(await riderCounts(riderA.id)).toMatchObject({ reserved_count: 0, active_count: 0 });

    const [pendingDispatch] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM jobs WHERE kind = 'DISPATCH' AND order_id = ${order.id} AND status = 'PENDING'
    `;
    expect(pendingDispatch.n).toBe(1);

    await processDueJobs(sql, 50);
    const secondOffers = await offersFor(riderB);
    expect(secondOffers).toHaveLength(1);
    const accepted = await accept(riderB, secondOffers[0].offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.order.rider_id).toBe(riderB.id);
  });

  it('skips a silent rider before sweeping and reassigns their pending offer', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const silentRider = await createRider('Silent Rider', NEAR);
    const awakeRider = await createRider('Awake Rider', offsetPoint(NEAR, 600, 0));
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    const offer = (await offersFor(silentRider))[0];
    expect(offer.order_id).toBe(order.id);

    await sql`
      UPDATE riders SET last_seen_at = clock_timestamp() - make_interval(secs => ${config.offlineAfterSeconds + 5})
      WHERE id = ${silentRider.id}
    `;
    const sweep = await sweepOfflineRiders(sql);
    expect(sweep).toEqual({ wentOffline: 1, releasedOffers: 1 });
    expect(await riderCounts(silentRider.id)).toMatchObject({ status: 'OFFLINE', reserved_count: 0, active_count: 0 });
    const [released] = await sql<{ status: string }[]>`SELECT status FROM offers WHERE id = ${offer.offer_id}`;
    expect(released.status).toBe('EXPIRED');
    expect(await offersFor(silentRider)).toHaveLength(0);

    await processDueJobs(sql, 50);
    const awakeOffers = await offersFor(awakeRider);
    expect(awakeOffers).toHaveLength(1);
    expect(awakeOffers[0].order_id).toBe(order.id);
    const accepted = await accept(awakeRider, awakeOffers[0].offer_id);
    expect(accepted.status).toBe(200);

    const staleAccept = await accept(silentRider, offer.offer_id);
    expect(staleAccept.status).toBe(409);
    expect(staleAccept.body.error.code).toBe('OFFER_NOT_ACTIVE');
  });

  it('does not consider a silent rider as a candidate even before the offline sweep', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const silentRider = await createRider('Silent Rider', NEAR, 2, { offline: true });
    const awakeRider = await createRider('Awake Rider', offsetPoint(NEAR, 600, 0));
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    expect(await offersFor(silentRider)).toHaveLength(0);
    const awakeOffers = await offersFor(awakeRider);
    expect(awakeOffers).toHaveLength(1);
    expect(awakeOffers[0].order_id).toBe(order.id);
    expect(await riderCounts(silentRider.id)).toMatchObject({ reserved_count: 0, active_count: 0 });
  });

  it('brings a rider online on location ingest and wakes waiting orders', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const rider = await createRider('Sleepy Rider', NEAR, 2, { offline: true });
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    expect(await offersFor(rider)).toHaveLength(0);

    const ping = await request(app, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      payload: { lat: NEAR.lat, lng: NEAR.lng, accuracy_m: 5 },
    });
    expect(ping.status).toBe(200);
    expect(ping.body).toMatchObject({ ok: true, online: true, came_online: true, active_orders: 0 });
    expect(await riderCounts(rider.id)).toMatchObject({ status: 'ONLINE' });

    await makeJobsDue(order.id);
    await processDueJobs(sql, 50);
    const offers = await offersFor(rider);
    expect(offers).toHaveLength(1);
    expect(offers[0].order_id).toBe(order.id);

    const secondPing = await request(app, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      payload: { lat: NEAR.lat + 0.0001, lng: NEAR.lng, accuracy_m: 5 },
    });
    expect(secondPing.body.came_online).toBe(false);
  });

  it('releases reservations and pending jobs when a READY order is cancelled', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const rider = await createRider('Rider', NEAR);
    const order = await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);
    const offer = (await offersFor(rider))[0];
    expect(await riderCounts(rider.id)).toMatchObject({ reserved_count: 1, active_count: 0 });

    const cancel = await changeStatus(app, restaurant, order.id, 'CANCELLED');
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('CANCELLED');
    expect(cancel.body.rider_id).toBeNull();

    expect(await riderCounts(rider.id)).toMatchObject({ reserved_count: 0, active_count: 0 });
    const [offerRow] = await sql<{ status: string }[]>`SELECT status FROM offers WHERE id = ${offer.offer_id}`;
    expect(offerRow.status).toBe('CANCELLED');
    const [jobs] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE order_id = ${order.id}`;
    expect(jobs.n).toBe(0);
    expect(await offersFor(rider)).toHaveLength(0);

    const cancelAccept = await accept(rider, offer.offer_id);
    expect(cancelAccept.status).toBe(409);
    expect(cancelAccept.body.error.code).toBe('OFFER_NOT_ACTIVE');
  });

  it('releases active capacity when a READY order with an assigned rider is cancelled', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const rider = await createRider('Rider', NEAR);
    const order = await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);
    const offer = (await offersFor(rider))[0];
    expect((await accept(rider, offer.offer_id)).status).toBe(200);
    expect(await riderCounts(rider.id)).toMatchObject({ reserved_count: 0, active_count: 1 });

    const cancel = await changeStatus(app, restaurant, order.id, 'CANCELLED');
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('CANCELLED');
    expect(cancel.body.rider_id).toBeNull();
    expect(await riderCounts(rider.id)).toMatchObject({ reserved_count: 0, active_count: 0 });

    const [assignment] = await sql<{ status: string }[]>`SELECT status FROM assignments WHERE order_id = ${order.id}`;
    expect(assignment.status).toBe('CANCELLED');
    const [jobs] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM jobs WHERE order_id = ${order.id}`;
    expect(jobs.n).toBe(0);
  });

  it('finishes the delivery lifecycle from accept to DELIVERED and releases capacity', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const rider = await createRider('Delivery Rider', NEAR);
    const otherRider = await createRider('Other Rider', offsetPoint(NEAR, 100, 0));
    const order = await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);
    const offers = await offersFor(rider);
    if (offers.length === 0) throw new Error('expected the nearer rider to receive the offer');
    const accepted = await accept(rider, offers[0].offer_id);
    expect(accepted.status).toBe(200);
    expect(accepted.body.order.rider_id).toBe(rider.id);

    const otherPickup = await changeStatus(app, otherRider, order.id, 'PICKED_UP');
    expect(otherPickup.status).toBe(403);

    const pickup = await changeStatus(app, rider, order.id, 'PICKED_UP');
    expect(pickup.status).toBe(200);
    expect(pickup.body.status).toBe('PICKED_UP');
    expect(await riderCounts(rider.id)).toMatchObject({ active_count: 1, reserved_count: 0 });

    const restaurantPickup = await changeStatus(app, restaurant, order.id, 'PICKED_UP');
    expect(restaurantPickup.status).toBe(409);

    const delivered = await changeStatus(app, rider, order.id, 'DELIVERED');
    expect(delivered.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
    expect(delivered.body.eta_seconds).toBe(0);
    expect(delivered.body.delivered_at).toBeTruthy();
    expect(await riderCounts(rider.id)).toMatchObject({ active_count: 0, reserved_count: 0 });

    const [assignment] = await sql<{ status: string }[]>`SELECT status FROM assignments WHERE order_id = ${order.id}`;
    expect(assignment.status).toBe('COMPLETED');
    const [riderRow] = await sql<{ rider_id: string | null }[]>`SELECT rider_id FROM orders WHERE id = ${order.id}`;
    expect(riderRow.rider_id).toBe(rider.id);
  });
});

describe('dispatch concurrency', () => {
  it('keeps offer, assignment and capacity invariants under parallel workers and accepts', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const riders = [
      await createRider('Racer One', NEAR, 1),
      await createRider('Racer Two', offsetPoint(NEAR, 120, 0), 1),
      await createRider('Racer Three', offsetPoint(NEAR, 250, 0), 1),
    ];
    const orders = [];
    for (let i = 0; i < 5; i += 1) orders.push(await readyOrder(app, customer, restaurant));

    await Promise.all([processDueJobs(sql, 50), processDueJobs(sql, 50), processDueJobs(sql, 50)]);

    const pending = await sql<{ order_id: string; rider_id: string }[]>`
      SELECT order_id, rider_id FROM offers WHERE status = 'PENDING'
    `;
    expect(pending).toHaveLength(3);
    expect(new Set(pending.map((row) => row.order_id)).size).toBe(3);
    expect(new Set(pending.map((row) => row.rider_id)).size).toBe(3);
    for (const rider of riders) {
      const counts = await riderCounts(rider.id);
      expect(counts.reserved_count).toBe(1);
      expect(counts.active_count).toBe(0);
      expect(counts.active_count + counts.reserved_count).toBeLessThanOrEqual(counts.capacity);
    }

    const [duplicateOffers] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (
        SELECT order_id FROM offers WHERE status = 'PENDING' GROUP BY order_id HAVING count(*) > 1
      ) dup
    `;
    expect(duplicateOffers.n).toBe(0);

    const offersByRider = new Map<string, string>();
    for (const rider of riders) {
      const offers = await offersFor(rider);
      expect(offers.length).toBeLessThanOrEqual(1);
      if (offers[0]) offersByRider.set(rider.id, offers[0].offer_id);
    }
    expect(offersByRider.size).toBe(3);

    const acceptResults = await Promise.all(
      riders
        .filter((rider) => offersByRider.has(rider.id))
        .map((rider) => accept(rider, offersByRider.get(rider.id)!)),
    );
    expect(acceptResults.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(new Set(acceptResults.map((response) => response.body.order.id)).size).toBe(3);
    for (const rider of riders) {
      const counts = await riderCounts(rider.id);
      expect(counts).toMatchObject({ active_count: 1, reserved_count: 0 });
    }

    // Even if every pending job is forced due, no more offers can be created because every rider is at capacity.
    await makeJobsDue();
    for (let i = 0; i < 3; i += 1) await processDueJobs(sql, 50);
    const pendingAfter = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM offers WHERE status = 'PENDING'`;
    expect(pendingAfter[0].n).toBe(0);

    const admin = await createAdmin();
    const audit = await request(app, 'GET', '/api/ops/audit', { token: admin.token });
    expect(audit.status).toBe(200);
    expect(audit.body.ok).toBe(true);
    expect(audit.body.violations).toEqual([]);
    const [activeAssignments] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM assignments WHERE status = 'ACTIVE'
    `;
    expect(activeAssignments.n).toBe(3);
    expect(orders).toHaveLength(5);
  });

  it('accepts the same offer idempotently under concurrent retries', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const rider = await createRider('Retry Rider', NEAR, 2);
    const order = await readyOrder(app, customer, restaurant);
    await processDueJobs(sql, 50);
    const offer = (await offersFor(rider))[0];

    const responses = await Promise.all(Array.from({ length: 8 }, () => accept(rider, offer.offer_id)));
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
    for (const response of responses) {
      expect(response.body.order.id).toBe(order.id);
      expect(response.body.order.rider_id).toBe(rider.id);
    }

    const [assignments] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM assignments WHERE order_id = ${order.id}
    `;
    expect(assignments.n).toBe(1);
    expect(await riderCounts(rider.id)).toMatchObject({ active_count: 1, reserved_count: 0, capacity: 2 });
    const [acceptedOffers] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM offers WHERE order_id = ${order.id} AND status = 'ACCEPTED'
    `;
    expect(acceptedOffers.n).toBe(1);
  });
});
