import type { Db } from '../../db/pool.js';
import { AppError, conflict } from '../../lib/errors.js';
import { isUuid, recordOrderEvent } from '../orders/service.js';

export interface PaymentEventInput {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export interface PaymentResult {
  received: true;
  duplicate?: true;
  already_paid?: true;
  processed?: boolean;
  refund_pending?: true;
}

export function parsePaymentEvent(value: unknown): PaymentEventInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Webhook body must be a JSON object');
  }
  const body = value as Record<string, unknown>;
  const data = body.data as Record<string, unknown> | undefined;
  if (typeof body.id !== 'string' || body.id.length < 1 || body.id.length > 200) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Webhook id must be a non-empty string');
  }
  if (typeof body.type !== 'string' || body.type.length < 1 || body.type.length > 100) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Webhook type must be a string of at most 100 characters');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Webhook data must be an object');
  }
  if (typeof data.order_id !== 'string' || !isUuid(data.order_id)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'data.order_id must be a valid order id');
  }
  if (
    typeof data.amount !== 'number' ||
    !Number.isInteger(data.amount) ||
    data.amount < 0 ||
    data.amount > 2_147_483_647
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'data.amount must be an integer in minor units');
  }
  return { id: body.id, type: body.type, data: { order_id: data.order_id, amount: data.amount } };
}

interface LockedOrder {
  id: string;
  status: string;
  payment_status: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  total_minor: number;
  currency: string;
}

interface ExistingEvent {
  payload_hash: string;
}

export async function processPaymentEvent(
  client: Db,
  event: PaymentEventInput,
  payloadHash: string,
): Promise<PaymentResult> {
  return client.begin(async (tx) => {
    const [order] = await tx<LockedOrder[]>`
      SELECT id, status, payment_status, total_minor, currency
      FROM orders WHERE id = ${event.data.order_id}
      FOR UPDATE
    `;
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found for this payment event');

    const [inserted] = await tx<{ event_id: string }[]>`
      INSERT INTO payment_events (event_id, type, order_id, amount_minor, payload_hash, processed_at)
      VALUES (${event.id}, ${event.type}, ${event.data.order_id}, ${event.data.amount}, ${payloadHash}, clock_timestamp())
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    `;
    if (!inserted) {
      const [existing] = await tx<ExistingEvent[]>`
        SELECT payload_hash FROM payment_events WHERE event_id = ${event.id}
      `;
      if (existing && existing.payload_hash !== payloadHash) {
        throw conflict('EVENT_ID_CONFLICT', 'This payment event id was already used with a different payload');
      }
      return { received: true, duplicate: true };
    }

    if (event.type !== 'payment.succeeded') {
      return { received: true, processed: false };
    }

    if (event.data.amount !== order.total_minor) {
      throw new AppError(400, 'AMOUNT_MISMATCH', 'Payment amount does not match the order total', {
        details: { expected: order.total_minor, received: event.data.amount },
      });
    }

    if (order.payment_status === 'PAID' || order.payment_status === 'REFUND_PENDING' || order.payment_status === 'REFUNDED') {
      return { received: true, already_paid: true };
    }

    if (order.status === 'CANCELLED') {
      await tx`
        INSERT INTO payments (order_id, amount_minor, currency, status, provider_event_id)
        VALUES (${order.id}, ${event.data.amount}, ${order.currency}, 'REFUND_PENDING', ${event.id})
        ON CONFLICT (order_id) DO NOTHING
      `;
      await tx`
        UPDATE orders
        SET payment_status = 'REFUND_PENDING', updated_at = clock_timestamp()
        WHERE id = ${order.id}
      `;
      return { received: true, refund_pending: true };
    }

    await tx`
      INSERT INTO payments (order_id, amount_minor, currency, status, provider_event_id)
      VALUES (${order.id}, ${event.data.amount}, ${order.currency}, 'PAID', ${event.id})
      ON CONFLICT (order_id) DO NOTHING
    `;
    await tx`
      UPDATE orders
      SET payment_status = 'PAID', updated_at = clock_timestamp()
      WHERE id = ${order.id}
    `;
    await recordOrderEvent(tx, order.id, 'payment_succeeded', {
      event: 'payment_succeeded',
      status: order.status,
      payment_status: 'PAID',
      amount: event.data.amount,
      payment_event_id: event.id,
    });
    return { received: true, processed: true };
  });
}
