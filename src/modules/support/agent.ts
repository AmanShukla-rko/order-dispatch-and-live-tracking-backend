import type { AuthUser } from '../../lib/auth.js';
import { jsonValue, type Db } from '../../db/pool.js';
import { UUID_RE, getOrderDetail, isUuid, toIso, type OrderDetail } from '../orders/service.js';
import { classifyDelay, type DelayClassification } from './delay.js';

export type SupportIntent = 'location' | 'delay';

export interface SupportAnswer {
  answer: string;
  intent: SupportIntent;
  grounded: true;
  order_id: string | null;
  status: string | null;
  delay: DelayClassification | null;
  facts: {
    order_found: boolean;
    status: string | null;
    payment_status: string | null;
    rider_id: string | null;
    rider_location: Record<string, unknown> | null;
    eta_seconds: number | null;
    promised_at: string | null;
  };
  tools_called: string[];
}

interface RiderLocationFact {
  rider_id: string;
  name: string;
  online: boolean;
  last_seen_at: string | null;
  age_seconds: number | null;
  lat: number | null;
  lng: number | null;
  location_updated_at: string | null;
}

function detectIntent(question: string): SupportIntent {
  return /(late|delay|delayed|behind|why.*(taking|long)|taking so long)/i.test(question) ? 'delay' : 'location';
}

function secondsSince(iso: string | null, nowMs: number): number | null {
  if (!iso) return null;
  return Math.max(0, Math.round((nowMs - new Date(iso).getTime()) / 1000));
}

function describeLocation(detail: OrderDetail, location: RiderLocationFact | null, nowMs: number): string {
  const eta = detail.eta;
  const etaText =
    eta.eta_seconds === null
      ? null
      : eta.eta_seconds === 0
        ? 'already delivered'
        : `about ${Math.max(1, Math.ceil(eta.eta_seconds / 60))} minutes`;

  const pingText = (() => {
    if (!location || location.lat === null || location.lng === null) return null;
    const age = secondsSince(location.last_seen_at, nowMs);
    const ageText = age === null ? 'time unknown' : `${age}s ago`;
    if (!location.online) {
      return `The rider's last location ping was at ${location.lat.toFixed(5)}, ${location.lng.toFixed(5)} (${ageText}); the rider is currently offline or silent, so this is the last known position.`;
    }
    return `The rider's latest location ping was at ${location.lat.toFixed(5)}, ${location.lng.toFixed(5)} (${ageText}).`;
  })();

  switch (detail.status) {
    case 'PLACED':
      return detail.payment_status === 'PENDING'
        ? 'It is waiting for payment, so it has not been sent to the restaurant yet.'
        : 'Payment is confirmed and the order is waiting for the restaurant to accept it.';
    case 'ACCEPTED':
      return 'The restaurant has accepted the order and is preparing it. A rider is requested once the food is ready.';
    case 'READY': {
      if (!detail.rider_id) {
        return 'The order is ready for pickup and is waiting for a nearby rider to accept an offer. There is no rider assigned yet, so no live location or ETA is available.';
      }
      const riderName = detail.rider?.name ?? 'The assigned rider';
      if (!pingText) {
        return `${riderName} is assigned and heading to the restaurant, but no location ping has been received yet, so I cannot give a live position or ETA.`;
      }
      const etaPart = etaText ? ` ETA is ${etaText}${eta.stale ? ' based on the last known location' : ''}.` : '';
      return `${riderName} is assigned and heading to the restaurant to pick up the order. ${pingText}${etaPart}`;
    }
    case 'PICKED_UP': {
      const riderName = detail.rider?.name ?? 'The assigned rider';
      if (!pingText) {
        return `${riderName} has picked up the order, but no location ping has been received yet, so I cannot give a live position or ETA.`;
      }
      const etaPart = etaText ? ` ETA is ${etaText}${eta.stale ? ' based on the last known location' : ''}.` : '';
      return `${riderName} has picked up the order and is on the way. ${pingText}${etaPart}`;
    }
    case 'DELIVERED':
      return detail.delivered_at ? `It was delivered at ${detail.delivered_at}.` : 'It has been delivered.';
    case 'CANCELLED':
      return detail.cancelled_at
        ? `It was cancelled at ${detail.cancelled_at}${detail.cancel_reason ? ` (${detail.cancel_reason})` : ''}.`
        : 'It was cancelled.';
    default:
      return 'No further status detail is available.';
  }
}

export async function runSupportAgent(
  db: Db,
  user: AuthUser,
  question: string,
  requestedOrderId?: string,
): Promise<SupportAnswer> {
  const intent = detectIntent(question);
  const toolsCalled: string[] = [];

  const callTool = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    toolsCalled.push(name);
    return fn();
  };

  let candidateId: string | null = requestedOrderId?.trim() || null;
  if (candidateId && !isUuid(candidateId)) candidateId = null;
  if (!candidateId) {
    const match = UUID_RE.exec(question);
    if (match) candidateId = match[0];
  }

  const findRecentOrder = async (): Promise<string | null> => {
    if (user.role !== 'customer') return null;
    const [row] = await db<{ id: string }[]>`
      SELECT id FROM orders
      WHERE customer_id = ${user.actorId}
      ORDER BY (status NOT IN ('DELIVERED', 'CANCELLED')) DESC, created_at DESC
      LIMIT 1
    `;
    return row?.id ?? null;
  };

  if (!candidateId) {
    candidateId = await callTool('find_recent_order', findRecentOrder);
  }

  const getOrder = async (): Promise<{ detail: OrderDetail; pendingOffers: number; missedOffers: number } | null> => {
    if (!candidateId) return null;
    const [owner] = await db<{ customer_id: string }[]>`SELECT customer_id FROM orders WHERE id = ${candidateId}`;
    if (!owner) return null;
    if (user.role === 'customer' && owner.customer_id !== user.actorId) return null;
    const detail = await getOrderDetail(db, candidateId);
    if (!detail) return null;
    const [offerCounts] = await db<{ pending: number; missed: number }[]>`
      SELECT
        count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
        count(*) FILTER (WHERE status IN ('EXPIRED', 'DECLINED', 'CANCELLED'))::int AS missed
      FROM offers WHERE order_id = ${candidateId}
    `;
    return { detail, pendingOffers: offerCounts?.pending ?? 0, missedOffers: offerCounts?.missed ?? 0 };
  };

  const orderInfo = await callTool('get_order', getOrder);

  if (!orderInfo) {
    return {
      answer: candidateId
        ? `I could not find order ${candidateId} on your account, so I cannot confirm its status. Please check the order id.`
        : 'I could not find an order on your account to look up. Please provide the order id.',
      intent,
      grounded: true,
      order_id: candidateId,
      status: null,
      delay: null,
      facts: {
        order_found: false,
        status: null,
        payment_status: null,
        rider_id: null,
        rider_location: null,
        eta_seconds: null,
        promised_at: null,
      },
      tools_called: toolsCalled,
    };
  }

  const { detail, pendingOffers, missedOffers } = orderInfo;

  const getPayment = async () => {
    const [payment] = await db<
      { amount_minor: number; currency: string; status: string; provider_event_id: string; created_at: Date | string }[]
    >`
      SELECT amount_minor, currency, status, provider_event_id, created_at
      FROM payments WHERE order_id = ${detail.id}
    `;
    return {
      order_payment_status: detail.payment_status,
      payment: payment
        ? {
            amount: payment.amount_minor,
            currency: payment.currency,
            status: payment.status,
            provider_event_id: payment.provider_event_id,
            created_at: toIso(payment.created_at),
          }
        : null,
    };
  };

  const getRiderLocation = async (): Promise<RiderLocationFact | null> => {
    if (!detail.rider_id || !detail.rider) return null;
    const nowMs = Date.now();
    return {
      rider_id: detail.rider.id,
      name: detail.rider.name,
      online: detail.rider.online,
      last_seen_at: detail.rider.last_seen_at,
      age_seconds: secondsSince(detail.rider.last_seen_at, nowMs),
      lat: detail.rider.location?.lat ?? null,
      lng: detail.rider.location?.lng ?? null,
      location_updated_at: detail.rider.location?.updated_at ?? null,
    };
  };

  const getEta = async () => detail.eta;

  const getTimeline = async () => {
    const rows = await db<{ id: string; type: string; payload: Record<string, unknown>; created_at: Date | string }[]>`
      SELECT id::text AS id, type, payload, created_at
      FROM order_events WHERE order_id = ${detail.id}
      ORDER BY id ASC LIMIT 100
    `;
    return rows.map((row) => ({
      event_id: row.id,
      type: row.type,
      payload: row.payload,
      created_at: toIso(row.created_at),
    }));
  };

  const getDelay = async (): Promise<DelayClassification> => {
    const classification = classifyDelay(detail, { pendingOffers, missedOffers });
    await db`
      INSERT INTO delay_classifications (order_id, is_late, reason, minutes_late, details, classified_at)
      VALUES (${detail.id}, ${classification.is_late}, ${classification.reason}, ${classification.minutes_late},
              ${db.json(jsonValue(classification))}, clock_timestamp())
      ON CONFLICT (order_id) DO UPDATE SET
        is_late = EXCLUDED.is_late, reason = EXCLUDED.reason, minutes_late = EXCLUDED.minutes_late,
        details = EXCLUDED.details, classified_at = clock_timestamp()
    `;
    return classification;
  };

  await callTool('get_payment', getPayment);
  const eta = await callTool('get_eta', getEta);
  const riderLocation = await callTool('get_rider_location', getRiderLocation);
  const nowMs = Date.now();
  const stageText = describeLocation(detail, riderLocation, nowMs);

  let delay: DelayClassification | null = null;
  let answer: string;

  if (intent === 'delay') {
    await callTool('get_timeline', getTimeline);
    delay = await callTool('classify_delay', getDelay);
    answer = `${delay.summary} Order ${detail.id} is currently ${detail.status}. ${stageText}`;
  } else {
    answer = `Order ${detail.id} is currently ${detail.status}. ${stageText}`;
  }

  return {
    answer,
    intent,
    grounded: true,
    order_id: detail.id,
    status: detail.status,
    delay,
    facts: {
      order_found: true,
      status: detail.status,
      payment_status: detail.payment_status,
      rider_id: detail.rider_id,
      rider_location: riderLocation as unknown as Record<string, unknown> | null,
      eta_seconds: eta.eta_seconds,
      promised_at: detail.promised_at,
    },
    tools_called: toolsCalled,
  };
}
