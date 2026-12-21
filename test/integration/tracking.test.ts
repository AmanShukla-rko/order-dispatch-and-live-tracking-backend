import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, sql } from '../../src/db/pool.js';
import { offsetPoint } from '../../src/lib/geo.js';
import { processDueJobs } from '../../src/modules/dispatch/service.js';
import {
  NEAR,
  changeStatus,
  createCustomer,
  createRestaurant,
  createRider,
  readyOrder,
  request,
  resetDb,
} from '../helpers.js';

let app: FastifyInstance;
let baseUrl: string;

beforeAll(async () => {
  await runMigrations(config.databaseUrl);
  ({ app } = await buildApp({ logger: false }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('expected a TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await app.close();
  await closeDb();
});

interface SseEvent {
  event: string;
  data: any;
  id?: string;
}

function sseReader(response: Response, controller: AbortController) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(timeoutMs = 5_000): Promise<SseEvent> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!frame.trim() || frame.startsWith(':')) continue;
          let event = 'message';
          let id: string | undefined;
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          const raw = dataLines.join('\n');
          let data: unknown = raw;
          try {
            data = JSON.parse(raw);
          } catch {
            // Keep raw text when a frame is not JSON.
          }
          return { event, data, id };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`timed out waiting for SSE event; buffered=${buffer}`);
        let timer: NodeJS.Timeout | undefined;
        const result = await Promise.race([
          reader.read(),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), remaining);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (result === 'timeout') throw new Error(`timed out waiting for SSE event; buffered=${buffer}`);
        if (result.done) throw new Error(`SSE stream closed early; buffered=${buffer}`);
        buffer += decoder.decode(result.value, { stream: true }).replace(/\r\n/g, '\n');
      }
    },
    async close(): Promise<void> {
      controller.abort();
      try {
        await reader.cancel();
      } catch {
        // The fetch body is already aborted.
      }
    },
  };
}

async function openTrack(orderId: string, token: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  });
  return { response, controller, reader: response.body ? sseReader(response, controller) : null };
}

describe('order tracking over SSE', () => {
  it('streams a snapshot, location/ETA updates and status changes, and resumes from Last-Event-ID', async () => {
    const customer = await createCustomer('Tracked Customer', NEAR, 800);
    const restaurant = await createRestaurant();
    const rider = await createRider('Speedy Rider', NEAR, 2);
    const order = await readyOrder(app, customer, restaurant);

    await processDueJobs(sql, 50);
    const offers = await request(app, 'GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
    const accepted = await request(app, 'POST', `/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`, {
      token: rider.token,
      payload: {},
    });
    expect(accepted.status).toBe(200);

    const startPing = offsetPoint(NEAR, 60, 0);
    await request(app, 'POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      payload: { lat: startPing.lat, lng: startPing.lng, accuracy_m: 7 },
    });

    const first = await openTrack(order.id, customer.token);
    let pickedUpEventId = '';
    try {
      expect(first.response.status).toBe(200);
      expect(first.response.headers.get('content-type')).toContain('text/event-stream');
      const snapshot = await first.reader!.next();
      expect(snapshot.event).toBe('snapshot');
      expect(snapshot.data).toMatchObject({ id: order.id, status: 'READY', rider_id: rider.id });
      expect(snapshot.data.rider.name).toBe('Speedy Rider');
      expect(snapshot.data.rider.location.lat).toBeCloseTo(startPing.lat, 5);
      expect(snapshot.data.eta_seconds).toBeGreaterThan(0);
      expect(snapshot.data.eta.eta_at).toBeTruthy();
      expect(snapshot.id).toBe(snapshot.data.events_resume_after);

      const moved = offsetPoint(NEAR, 300, 0);
      const ping = await request(app, 'POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        payload: { lat: moved.lat, lng: moved.lng, accuracy_m: 6 },
      });
      expect(ping.status).toBe(200);

      const detailAfterPing = await request(app, 'GET', `/api/orders/${order.id}`, { token: customer.token });
      const locationEvent = await first.reader!.next();
      expect(locationEvent.event).toBe('location');
      expect(locationEvent.data).toMatchObject({
        event: 'location',
        order_id: order.id,
        rider_id: rider.id,
        status: 'READY',
        rider_online: true,
        stale: false,
      });
      expect(locationEvent.data.lat).toBeCloseTo(moved.lat, 5);
      expect(locationEvent.data.lng).toBeCloseTo(moved.lng, 5);
      expect(locationEvent.data.eta_seconds).toBe(detailAfterPing.body.eta_seconds);
      // The event is computed during the ping; the follow-up GET can land a few milliseconds later.
      const etaDriftMs = Math.abs(
        new Date(locationEvent.data.eta_at).getTime() - new Date(detailAfterPing.body.eta_at).getTime(),
      );
      expect(etaDriftMs).toBeLessThan(1_500);
      expect(locationEvent.data.distance_meters).toBe(detailAfterPing.body.eta.distance_meters);

      const picked = await changeStatus(app, rider, order.id, 'PICKED_UP');
      expect(picked.status).toBe(200);
      const statusEvent = await first.reader!.next();
      expect(statusEvent.event).toBe('status');
      expect(statusEvent.id).toMatch(/^\d+$/);
      expect(statusEvent.data).toMatchObject({
        event: 'status_changed',
        to: 'PICKED_UP',
        status: 'PICKED_UP',
        rider_id: rider.id,
        order_id: order.id,
      });
      pickedUpEventId = statusEvent.id!;

      const nearDropoff = offsetPoint(NEAR, 780, 0);
      await request(app, 'POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        payload: { lat: nearDropoff.lat, lng: nearDropoff.lng, accuracy_m: 6 },
      });
      const beforeClose = await first.reader!.next();
      expect(beforeClose.event).toBe('location');
      expect(beforeClose.data.eta_seconds).toBeLessThanOrEqual(60);

      await first.reader!.close();
    } catch (error) {
      await first.reader?.close();
      throw error;
    }

    const delivered = await changeStatus(app, rider, order.id, 'DELIVERED');
    expect(delivered.status).toBe(200);

    const resumed = await openTrack(order.id, customer.token, { 'last-event-id': pickedUpEventId });
    try {
      expect(resumed.response.status).toBe(200);
      const snapshot = await resumed.reader!.next();
      expect(snapshot.event).toBe('snapshot');
      expect(snapshot.id).toBe(pickedUpEventId);
      expect(snapshot.data.status).toBe('DELIVERED');
      expect(snapshot.data.events_resume_after).toBe(pickedUpEventId);

      const missed = await resumed.reader!.next();
      expect(missed.event).toBe('status');
      expect(Number(missed.id)).toBeGreaterThan(Number(pickedUpEventId));
      expect(missed.data).toMatchObject({ event: 'status_changed', to: 'DELIVERED', status: 'DELIVERED' });
      await resumed.reader!.close();
    } catch (error) {
      await resumed.reader?.close();
      throw error;
    }
  });

  it('authenticates the stream and rejects another customer', async () => {
    const customer = await createCustomer();
    const otherCustomer = await createCustomer('Other');
    const restaurant = await createRestaurant();
    const order = await readyOrder(app, customer, restaurant);

    const anonymous = await fetch(`${baseUrl}/api/orders/${order.id}/track`, { headers: { accept: 'text/event-stream' } });
    expect(anonymous.status).toBe(401);
    const anonymousBody = (await anonymous.json()) as { error: { code: string } };
    expect(anonymousBody.error.code).toBe('UNAUTHENTICATED');

    const forbidden = await fetch(`${baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(otherCustomer.token)}`, {
      headers: { accept: 'text/event-stream' },
    });
    expect(forbidden.status).toBe(403);
    const forbiddenBody = (await forbidden.json()) as { error: { code: string } };
    expect(forbiddenBody.error.code).toBe('FORBIDDEN');

    const missing = await request(app, 'GET', '/api/orders/00000000-0000-4000-8000-000000000000/track', {
      token: customer.token,
    });
    expect(missing.status).toBe(404);
  });
});
