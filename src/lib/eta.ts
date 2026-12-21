import { Point, haversineMeters } from './geo.js';

export interface EtaInput {
  status: string;
  hasRider: boolean;
  pickup: Point;
  dropoff: Point;
  riderLocation: Point | null;
  nowMs?: number;
  speedMps: number;
  roadFactor: number;
  pickupBufferSeconds: number;
}

export interface EtaResult {
  eta_seconds: number | null;
  eta_at: string | null;
  distance_meters: number | null;
  computed_at: string;
  reason: string | null;
}

export function computeEta(input: EtaInput): EtaResult {
  const nowMs = input.nowMs ?? Date.now();
  const computedAt = new Date(nowMs).toISOString();

  if (input.status === 'DELIVERED') {
    return { eta_seconds: 0, eta_at: computedAt, distance_meters: 0, computed_at: computedAt, reason: null };
  }
  if (input.status === 'CANCELLED') {
    return { eta_seconds: null, eta_at: null, distance_meters: null, computed_at: computedAt, reason: 'order_cancelled' };
  }
  if (!input.hasRider) {
    return { eta_seconds: null, eta_at: null, distance_meters: null, computed_at: computedAt, reason: 'no_rider_assigned' };
  }
  if (!input.riderLocation) {
    return {
      eta_seconds: null,
      eta_at: null,
      distance_meters: null,
      computed_at: computedAt,
      reason: 'rider_location_unavailable',
    };
  }

  const rider = input.riderLocation;
  let routeMeters: number;
  let bufferSeconds = 0;

  if (input.status === 'PICKED_UP') {
    routeMeters = haversineMeters(rider, input.dropoff) * input.roadFactor;
  } else {
    const toPickup = haversineMeters(rider, input.pickup);
    const toDropoff = haversineMeters(input.pickup, input.dropoff);
    routeMeters = (toPickup + toDropoff) * input.roadFactor;
    bufferSeconds = input.pickupBufferSeconds;
  }

  const travelSeconds = Math.ceil(routeMeters / input.speedMps);
  const etaSeconds = Math.max(30, travelSeconds + bufferSeconds);
  return {
    eta_seconds: etaSeconds,
    eta_at: new Date(nowMs + etaSeconds * 1000).toISOString(),
    distance_meters: Math.round(routeMeters),
    computed_at: computedAt,
    reason: null,
  };
}
