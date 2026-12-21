import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, sql } from '../../src/db/pool.js';
import { signWebhook } from '../../src/lib/signature.js';
import {
  buildPaymentEvent,
  changeStatus,
  createCustomer,
  createRestaurant,
  payOrder,
  placeOrder,
  request,
  resetDb,
  sendWebhook,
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

describe('payment webhook verification', () => {
  it('rejects missing, forged, wrong-secret and stale signatures', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    const event = buildPaymentEvent(order.id, order.total);
    const rawBody = JSON.stringify(event);
    const now = Math.floor(Date.now() / 1000);

    const missing = await request(app, 'POST', '/api/payments/webhook', {
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe('INVALID_SIGNATURE');

    const tamperedBody = rawBody.replace(String(order.total), String(order.total - 1));
    const tampered = await sendWebhook(app, event, {
      rawBody: tamperedBody,
      signatureHeader: signWebhook(config.paymentWebhookSecret, now, rawBody),
    });
    expect(tampered.status).toBe(401);
    expect(tampered.body.error.code).toBe('INVALID_SIGNATURE');

    const wrongSecret = await sendWebhook(app, event, { secret: 'whsec_not_the_deployment_secret' });
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body.error.code).toBe('INVALID_SIGNATURE');

    const stale = await sendWebhook(app, event, { timestamp: now - config.webhookToleranceSeconds - 5 });
    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('STALE_WEBHOOK');

    const detail = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(detail.body.payment_status).toBe('PENDING');
    const [events] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM payment_events`;
    expect(events.n).toBe(0);
  });

  it('validates JSON, event shape and order existence after signature verification', async () => {
    const raw = '{"id": "evt_broken"';
    const signedBadJson = await sendWebhook(app, null, { rawBody: raw });
    expect(signedBadJson.status).toBe(400);
    expect(signedBadJson.body.error.code).toBe('INVALID_JSON');

    const badShape = await sendWebhook(app, { id: 'evt_x', type: 'payment.succeeded', data: { amount: 100 } });
    expect(badShape.status).toBe(400);
    expect(badShape.body.error.code).toBe('VALIDATION_ERROR');

    const missingOrder = await sendWebhook(app, buildPaymentEvent('00000000-0000-4000-8000-000000000000', 100));
    expect(missingOrder.status).toBe(404);
    expect(missingOrder.body.error.code).toBe('ORDER_NOT_FOUND');
  });

  it('rejects an amount mismatch without consuming the event id', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    const event = buildPaymentEvent(order.id, order.total - 1);

    const mismatch = await sendWebhook(app, event);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe('AMOUNT_MISMATCH');
    expect(mismatch.body.error.details).toEqual({ expected: order.total, received: order.total - 1 });

    const [payment] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM payments`;
    expect(payment.n).toBe(0);
    const [events] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM payment_events`;
    expect(events.n).toBe(0);

    const corrected = await sendWebhook(app, buildPaymentEvent(order.id, order.total, event.id));
    expect(corrected.status).toBe(200);
    expect(corrected.body).toEqual({ received: true, processed: true });
  });

  it('marks an order paid once and treats redeliveries as duplicates', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    const event = buildPaymentEvent(order.id, order.total);

    const first = await sendWebhook(app, event);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ received: true, processed: true });

    const detail = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(detail.body.payment_status).toBe('PAID');
    expect(detail.body.status).toBe('PLACED');

    const [payment] = await sql<{ status: string; amount_minor: number; provider_event_id: string }[]>`
      SELECT status, amount_minor, provider_event_id FROM payments WHERE order_id = ${order.id}
    `;
    expect(payment).toEqual({ status: 'PAID', amount_minor: order.total, provider_event_id: event.id });

    const [paidEvent] = await sql<{ type: string; payload: Record<string, unknown> }[]>`
      SELECT type, payload FROM order_events WHERE order_id = ${order.id} AND type = 'payment_succeeded'
    `;
    expect(paidEvent.payload).toMatchObject({ payment_status: 'PAID', amount: order.total, payment_event_id: event.id });

    const duplicate = await sendWebhook(app, event);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toEqual({ received: true, duplicate: true });

    const conflict = await sendWebhook(app, buildPaymentEvent(order.id, order.total + 1, event.id));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('EVENT_ID_CONFLICT');

    const anotherEvent = await sendWebhook(app, buildPaymentEvent(order.id, order.total));
    expect(anotherEvent.status).toBe(200);
    expect(anotherEvent.body).toEqual({ received: true, already_paid: true });

    const [paymentCount] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM payments WHERE order_id = ${order.id}`;
    expect(paymentCount.n).toBe(1);

    const accept = await changeStatus(app, restaurant, order.id, 'ACCEPTED');
    expect(accept.status).toBe(200);
  });

  it('ignores non-success event types while recording them once', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    const event = { id: 'evt_failed_1', type: 'payment.failed', data: { order_id: order.id, amount: order.total } };

    const response = await sendWebhook(app, event);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: true, processed: false });

    const detail = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(detail.body.payment_status).toBe('PENDING');
  });

  it('opens a refund when a late payment arrives for an already cancelled order', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);

    const cancel = await changeStatus(app, customer, order.id, 'CANCELLED');
    expect(cancel.status).toBe(200);

    const latePayment = await sendWebhook(app, buildPaymentEvent(order.id, order.total));
    expect(latePayment.status).toBe(200);
    expect(latePayment.body).toEqual({ received: true, refund_pending: true });

    const detail = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
    expect(detail.body.status).toBe('CANCELLED');
    expect(detail.body.payment_status).toBe('REFUND_PENDING');
    const [payment] = await sql<{ status: string }[]>`SELECT status FROM payments WHERE order_id = ${order.id}`;
    expect(payment.status).toBe('REFUND_PENDING');
    const accept = await changeStatus(app, restaurant, order.id, 'ACCEPTED');
    expect(accept.status).toBe(409);
  });

  it('moves an already-paid payment to refund pending when the order is cancelled', async () => {
    const customer = await createCustomer();
    const restaurant = await createRestaurant();
    const order = await placeOrder(app, customer, restaurant);
    expect((await payOrder(app, order)).status).toBe(200);
    expect((await changeStatus(app, restaurant, order.id, 'ACCEPTED')).status).toBe(200);

    const cancel = await changeStatus(app, customer, order.id, 'CANCELLED');
    expect(cancel.status).toBe(200);
    expect(cancel.body.payment_status).toBe('REFUND_PENDING');
    const [payment] = await sql<{ status: string }[]>`SELECT status FROM payments WHERE order_id = ${order.id}`;
    expect(payment.status).toBe('REFUND_PENDING');
  });
});
