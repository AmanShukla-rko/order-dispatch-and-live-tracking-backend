import type { OrderDetail } from '../orders/service.js';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_NOT_ACCEPTED'
  | 'RESTAURANT_PREP_SLOW'
  | 'AWAITING_RIDER_RESPONSE'
  | 'NO_RIDER_AVAILABLE'
  | 'PICKUP_DELAY'
  | 'RIDER_EN_ROUTE_SLOW'
  | 'LATE_DELIVERY'
  | 'CANCELLED'
  | 'INSUFFICIENT_DATA';

export interface DelayClassification {
  is_late: boolean;
  reason: DelayReason;
  minutes_late: number;
  summary: string;
  promised_at: string | null;
  evaluated_at: string;
  evidence: Record<string, unknown>;
}

export interface DelayContext {
  pendingOffers?: number;
  missedOffers?: number;
  nowMs?: number;
}

function minutesBetween(laterMs: number, earlierMs: number): number {
  return Math.max(0, Math.round(((laterMs - earlierMs) / 60_000) * 10) / 10);
}

function summaryFor(reason: DelayReason, minutesLate: number, isLate: boolean): string {
  if (!isLate) {
    if (reason === 'CANCELLED') return 'The order was cancelled, so there is no delivery delay to explain.';
    return 'The order is still within its promised delivery window.';
  }
  switch (reason) {
    case 'PAYMENT_PENDING':
      return `The order is ${minutesLate} minutes past its promised time because payment has not been completed.`;
    case 'RESTAURANT_NOT_ACCEPTED':
      return `The order is ${minutesLate} minutes past its promised time because the restaurant has not accepted it yet.`;
    case 'RESTAURANT_PREP_SLOW':
      return `The order is ${minutesLate} minutes past its promised time and the restaurant is still preparing it.`;
    case 'AWAITING_RIDER_RESPONSE':
      return `The order is ${minutesLate} minutes past its promised time; it is ready and waiting for a rider to respond to the current offer.`;
    case 'NO_RIDER_AVAILABLE':
      return `The order is ${minutesLate} minutes past its promised time because no nearby rider with free capacity has accepted it yet.`;
    case 'PICKUP_DELAY':
      return `The order is ${minutesLate} minutes past its promised time; a rider is assigned but has not picked it up yet.`;
    case 'RIDER_EN_ROUTE_SLOW':
      return `The order is ${minutesLate} minutes past its promised time and the rider is still on the way.`;
    case 'LATE_DELIVERY':
      return `The order was delivered ${minutesLate} minutes after its promised time.`;
    case 'CANCELLED':
      return 'The order was cancelled.';
    default:
      return `The order is ${minutesLate} minutes past its promised time, but there is not enough data to attribute the delay.`;
  }
}

export function classifyDelay(order: OrderDetail, context: DelayContext = {}): DelayClassification {
  const nowMs = context.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const promisedMs = order.promised_at ? new Date(order.promised_at).getTime() : null;
  const evidence: Record<string, unknown> = {
    status: order.status,
    payment_status: order.payment_status,
    promised_at: order.promised_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    pending_offers: context.pendingOffers ?? null,
    missed_offers: context.missedOffers ?? null,
  };

  if (order.status === 'CANCELLED') {
    return {
      is_late: false,
      reason: 'CANCELLED',
      minutes_late: 0,
      summary: summaryFor('CANCELLED', 0, false),
      promised_at: order.promised_at,
      evaluated_at: evaluatedAt,
      evidence,
    };
  }

  if (promisedMs === null) {
    return {
      is_late: false,
      reason: 'INSUFFICIENT_DATA',
      minutes_late: 0,
      summary: 'This order has no promised delivery time, so lateness cannot be determined.',
      promised_at: null,
      evaluated_at: evaluatedAt,
      evidence,
    };
  }

  if (order.status === 'DELIVERED') {
    const deliveredMs = order.delivered_at ? new Date(order.delivered_at).getTime() : nowMs;
    const late = deliveredMs > promisedMs;
    const minutesLate = late ? minutesBetween(deliveredMs, promisedMs) : 0;
    const reason: DelayReason = late ? 'LATE_DELIVERY' : 'ON_TIME';
    return {
      is_late: late,
      reason,
      minutes_late: minutesLate,
      summary: summaryFor(reason, minutesLate, late),
      promised_at: order.promised_at,
      evaluated_at: evaluatedAt,
      evidence,
    };
  }

  const isLate = nowMs > promisedMs;
  const minutesLate = isLate ? minutesBetween(nowMs, promisedMs) : 0;
  if (!isLate) {
    return {
      is_late: false,
      reason: 'ON_TIME',
      minutes_late: 0,
      summary: summaryFor('ON_TIME', 0, false),
      promised_at: order.promised_at,
      evaluated_at: evaluatedAt,
      evidence,
    };
  }

  let reason: DelayReason;
  if (order.payment_status === 'PENDING') {
    reason = 'PAYMENT_PENDING';
  } else if (order.status === 'PLACED') {
    reason = 'RESTAURANT_NOT_ACCEPTED';
  } else if (order.status === 'ACCEPTED') {
    reason = 'RESTAURANT_PREP_SLOW';
  } else if (order.status === 'READY' && !order.rider_id) {
    reason = (context.pendingOffers ?? 0) > 0 ? 'AWAITING_RIDER_RESPONSE' : 'NO_RIDER_AVAILABLE';
  } else if (order.status === 'READY') {
    reason = 'PICKUP_DELAY';
  } else if (order.status === 'PICKED_UP') {
    reason = 'RIDER_EN_ROUTE_SLOW';
  } else {
    reason = 'INSUFFICIENT_DATA';
  }

  return {
    is_late: true,
    reason,
    minutes_late: minutesLate,
    summary: summaryFor(reason, minutesLate, true),
    promised_at: order.promised_at,
    evaluated_at: evaluatedAt,
    evidence,
  };
}
