import { describe, expect, it } from 'vitest';
import { computeEta } from '../../src/lib/eta.js';
import { haversineMeters, isValidPoint, jitterPoint, offsetPoint } from '../../src/lib/geo.js';
import { allowedTargets, isTransitionAllowed } from '../../src/modules/orders/state.js';
import { classifyDelay } from '../../src/modules/support/delay.js';
import type { OrderDetail } from '../../src/modules/orders/service.js';

const pickup = { lat: 12.9716, lng: 77.5946 };
const dropoff = { lat: 12.9816, lng: 77.6046 };

describe('geometry', () => {
  it('validates coordinates', () => {
    expect(isValidPoint({ lat: 12.9, lng: 77.5 })).toBe(true);
    expect(isValidPoint({ lat: 91, lng: 77.5 })).toBe(false);
    expect(isValidPoint({ lat: 12.9, lng: Number.NaN })).toBe(false);
    expect(isValidPoint({ lat: 12.9 })).toBe(false);
    expect(isValidPoint(null)).toBe(false);
  });

  it('computes a known haversine distance within a small tolerance', () => {
    // Bengaluru to Chennai is roughly 290 km.
    const km = haversineMeters({ lat: 12.9716, lng: 77.5946 }, { lat: 13.0827, lng: 80.2707 }) / 1000;
    expect(km).toBeGreaterThan(280);
    expect(km).toBeLessThan(295);
  });

  it('offsets and jitters points within the requested radius', () => {
    const offset = offsetPoint(pickup, 1_000, 0);
    expect(haversineMeters(pickup, offset)).toBeGreaterThan(950);
    expect(haversineMeters(pickup, offset)).toBeLessThan(1_050);
    for (const value of [0, 0.25, 0.5, 0.99]) {
      const point = jitterPoint(pickup, 300, () => value);
      expect(haversineMeters(pickup, point)).toBeLessThanOrEqual(302);
    }
  });
});

describe('ETA', () => {
  const base = { pickup, dropoff, speedMps: 5, roadFactor: 1.5, pickupBufferSeconds: 120 };

  it('returns no ETA until a rider is assigned and has a location', () => {
    expect(computeEta({ ...base, status: 'ACCEPTED', hasRider: false, riderLocation: null }).reason).toBe(
      'no_rider_assigned',
    );
    expect(computeEta({ ...base, status: 'READY', hasRider: true, riderLocation: null }).reason).toBe(
      'rider_location_unavailable',
    );
  });

  it('adds the pickup leg and pickup buffer while heading to the restaurant', () => {
    const eta = computeEta({
      ...base,
      status: 'READY',
      hasRider: true,
      riderLocation: pickup,
      nowMs: 1_800_000_000_000,
    });
    const expectedTravel = Math.ceil((haversineMeters(pickup, dropoff) * 1.5) / 5);
    expect(eta.eta_seconds).toBe(expectedTravel + 120);
    expect(eta.distance_meters).toBe(Math.round(haversineMeters(pickup, dropoff) * 1.5));
    expect(eta.eta_at).toBe(new Date(1_800_000_000_000 + (expectedTravel + 120) * 1000).toISOString());
    expect(eta.reason).toBeNull();
  });

  it('drops the pickup buffer once picked up and shrinks as the rider approaches the dropoff', () => {
    const far = computeEta({ ...base, status: 'PICKED_UP', hasRider: true, riderLocation: pickup });
    const near = computeEta({ ...base, status: 'PICKED_UP', hasRider: true, riderLocation: dropoff });
    expect(far.eta_seconds).toBe(Math.ceil((haversineMeters(pickup, dropoff) * 1.5) / 5));
    expect(near.eta_seconds).toBe(30);
    expect(near.distance_meters).toBe(0);
  });

  it('handles delivered and cancelled orders', () => {
    const delivered = computeEta({ ...base, status: 'DELIVERED', hasRider: true, riderLocation: dropoff });
    expect(delivered.eta_seconds).toBe(0);
    const cancelled = computeEta({ ...base, status: 'CANCELLED', hasRider: false, riderLocation: null });
    expect(cancelled.eta_seconds).toBeNull();
    expect(cancelled.reason).toBe('order_cancelled');
  });
});

describe('order state machine', () => {
  it('allows the forward path only to the right roles', () => {
    expect(isTransitionAllowed('PLACED', 'ACCEPTED', 'restaurant')).toBe(true);
    expect(isTransitionAllowed('PLACED', 'ACCEPTED', 'rider')).toBe(false);
    expect(isTransitionAllowed('ACCEPTED', 'READY', 'restaurant')).toBe(true);
    expect(isTransitionAllowed('READY', 'PICKED_UP', 'rider')).toBe(true);
    expect(isTransitionAllowed('PICKED_UP', 'DELIVERED', 'rider')).toBe(true);
    expect(isTransitionAllowed('PICKED_UP', 'DELIVERED', 'restaurant')).toBe(false);
  });

  it('applies cancellation rules per role', () => {
    expect(allowedTargets('PLACED', 'customer')).toContain('CANCELLED');
    expect(allowedTargets('ACCEPTED', 'customer')).toContain('CANCELLED');
    expect(allowedTargets('READY', 'customer')).not.toContain('CANCELLED');
    expect(allowedTargets('READY', 'restaurant')).toContain('CANCELLED');
    expect(allowedTargets('PICKED_UP', 'admin')).toContain('CANCELLED');
    expect(allowedTargets('PICKED_UP', 'restaurant')).not.toContain('CANCELLED');
    expect(allowedTargets('DELIVERED', 'admin')).toEqual([]);
    expect(allowedTargets('CANCELLED', 'admin')).toEqual([]);
  });
});

function fakeOrder(overrides: Partial<OrderDetail> = {}): OrderDetail {
  return {
    id: 'order-1',
    status: 'ACCEPTED',
    total: 10000,
    subtotal: 8000,
    delivery_fee: 2000,
    currency: 'INR',
    payment_status: 'PAID',
    customer_id: 'cust-1',
    restaurant_id: 'rest-1',
    restaurant: { id: 'rest-1', name: 'Kitchen', lat: pickup.lat, lng: pickup.lng, address: null },
    dropoff: { lat: dropoff.lat, lng: dropoff.lng, address: null },
    items: [],
    rider_id: null,
    rider: null,
    eta: { eta_seconds: null, eta_at: null, distance_meters: null, computed_at: '2026-01-01T00:00:00.000Z', reason: 'no_rider_assigned', rider_online: false, stale: false },
    eta_seconds: null,
    eta_at: null,
    assigned_at: null,
    accepted_at: '2026-01-01T00:05:00.000Z',
    ready_at: null,
    picked_up_at: null,
    delivered_at: null,
    cancelled_at: null,
    cancel_reason: null,
    promised_at: '2026-01-01T00:30:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:05:00.000Z',
    ...overrides,
  };
}

describe('delay classification', () => {
  const promisedMs = new Date('2026-01-01T00:30:00.000Z').getTime();

  it('uses the promised window and lifecycle stage to attribute a delay', () => {
    expect(classifyDelay(fakeOrder(), { nowMs: promisedMs - 60_000 }).reason).toBe('ON_TIME');
    expect(classifyDelay(fakeOrder(), { nowMs: promisedMs + 360_000 }).reason).toBe('RESTAURANT_PREP_SLOW');
    expect(classifyDelay(fakeOrder({ status: 'PLACED', payment_status: 'PENDING' }), { nowMs: promisedMs + 360_000 }).reason).toBe(
      'PAYMENT_PENDING',
    );
    expect(classifyDelay(fakeOrder({ status: 'PLACED' }), { nowMs: promisedMs + 360_000 }).reason).toBe(
      'RESTAURANT_NOT_ACCEPTED',
    );
    expect(classifyDelay(fakeOrder({ status: 'READY' }), { nowMs: promisedMs + 360_000, pendingOffers: 1 }).reason).toBe(
      'AWAITING_RIDER_RESPONSE',
    );
    expect(classifyDelay(fakeOrder({ status: 'READY' }), { nowMs: promisedMs + 360_000, pendingOffers: 0 }).reason).toBe(
      'NO_RIDER_AVAILABLE',
    );
    expect(classifyDelay(fakeOrder({ status: 'READY', rider_id: 'r1' }), { nowMs: promisedMs + 360_000 }).reason).toBe(
      'PICKUP_DELAY',
    );
    expect(classifyDelay(fakeOrder({ status: 'PICKED_UP', rider_id: 'r1' }), { nowMs: promisedMs + 360_000 }).reason).toBe(
      'RIDER_EN_ROUTE_SLOW',
    );
  });

  it('treats delivered orders as late only when delivered after the promise', () => {
    const early = classifyDelay(fakeOrder({ status: 'DELIVERED', delivered_at: '2026-01-01T00:25:00.000Z' }), { nowMs: promisedMs + 999_999 });
    expect(early).toMatchObject({ is_late: false, reason: 'ON_TIME', minutes_late: 0 });
    const late = classifyDelay(fakeOrder({ status: 'DELIVERED', delivered_at: '2026-01-01T00:42:00.000Z' }), { nowMs: promisedMs + 999_999 });
    expect(late).toMatchObject({ is_late: true, reason: 'LATE_DELIVERY', minutes_late: 12 });
    expect(late.summary).toContain('12 minutes');
  });

  it('handles cancelled orders and missing promise timestamps', () => {
    const cancelled = classifyDelay(fakeOrder({ status: 'CANCELLED' }), { nowMs: promisedMs + 999_999 });
    expect(cancelled).toMatchObject({ is_late: false, reason: 'CANCELLED' });
    const missing = classifyDelay(fakeOrder({ promised_at: null }), { nowMs: promisedMs + 999_999 });
    expect(missing.reason).toBe('INSUFFICIENT_DATA');
  });
});
