import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { config } from '../../src/config.js';
import { runMigrations } from '../../src/db/migrate.js';
import { closeDb, sql } from '../../src/db/pool.js';
import { signToken } from '../../src/lib/auth.js';
import {
  NEAR,
  buildPaymentEvent,
  createCustomer,
  makeIdempotencyKey,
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

async function registerCustomer() {
  const email = `security-${randomUUID()}@test.local`;
  const response = await request(app, 'POST', '/api/auth/register', {
    payload: {
      role: 'customer',
      name: 'Security Customer',
      email,
      password: 'correct-horse-battery',
      lat: NEAR.lat,
      lng: NEAR.lng,
    },
  });
  expect(response.status).toBe(201);
  return { email, body: response.body };
}

describe('auth session hardening', () => {
  it('issues refresh tokens, rotates them once, and revokes the family on reuse', async () => {
    const registered = await registerCustomer();
    expect(typeof registered.body.refresh_token).toBe('string');
    expect(registered.body.refresh_expires_in).toBeGreaterThan(0);

    const rotated = await request(app, 'POST', '/api/auth/refresh', {
      payload: { refresh_token: registered.body.refresh_token },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body.token).not.toBe(registered.body.token);
    expect(rotated.body.refresh_token).not.toBe(registered.body.refresh_token);
    expect((await request(app, 'GET', '/api/auth/me', { token: rotated.body.token })).status).toBe(200);

    const reuse = await request(app, 'POST', '/api/auth/refresh', {
      payload: { refresh_token: registered.body.refresh_token },
    });
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('REFRESH_TOKEN_REUSED');

    const afterReuse = await request(app, 'POST', '/api/auth/refresh', {
      payload: { refresh_token: rotated.body.refresh_token },
    });
    expect(afterReuse.status).toBe(401);

    const unknown = await request(app, 'POST', '/api/auth/refresh', {
      payload: { refresh_token: 'x'.repeat(40) },
    });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_REFRESH_TOKEN');

    const [active] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM refresh_tokens
      WHERE user_id = ${registered.body.user.id} AND revoked_at IS NULL
    `;
    expect(active.n).toBe(0);
  });

  it('revokes access and refresh tokens on logout', async () => {
    const registered = await registerCustomer();
    const logout = await request(app, 'POST', '/api/auth/logout', { token: registered.body.token });
    expect(logout.status).toBe(200);
    expect(logout.body).toEqual({ ok: true });

    const me = await request(app, 'GET', '/api/auth/me', { token: registered.body.token });
    expect(me.status).toBe(401);
    expect(me.body.error.code).toBe('INVALID_TOKEN');

    const refresh = await request(app, 'POST', '/api/auth/refresh', {
      payload: { refresh_token: registered.body.refresh_token },
    });
    expect(refresh.status).toBe(401);

    const [user] = await sql<{ token_version: number }[]>`
      SELECT token_version FROM users WHERE id = ${registered.body.user.id}
    `;
    expect(user.token_version).toBe(1);
  });

  it('invalidates old tokens and refresh tokens after a password change', async () => {
    const registered = await registerCustomer();
    const newPassword = 'a-new-correct-horse-battery';

    const wrong = await request(app, 'POST', '/api/auth/password', {
      token: registered.body.token,
      payload: { current_password: 'wrong-password', new_password: newPassword },
    });
    expect(wrong.status).toBe(401);

    const changed = await request(app, 'POST', '/api/auth/password', {
      token: registered.body.token,
      payload: { current_password: 'correct-horse-battery', new_password: newPassword },
    });
    expect(changed.status).toBe(200);

    expect((await request(app, 'GET', '/api/auth/me', { token: registered.body.token })).status).toBe(401);
    expect(
      (
        await request(app, 'POST', '/api/auth/refresh', {
          payload: { refresh_token: registered.body.refresh_token },
        })
      ).status,
    ).toBe(401);

    const oldLogin = await request(app, 'POST', '/api/auth/login', {
      payload: { email: registered.email, password: 'correct-horse-battery' },
    });
    expect(oldLogin.status).toBe(401);
    expect(oldLogin.body.error.code).toBe('INVALID_CREDENTIALS');

    const newLogin = await request(app, 'POST', '/api/auth/login', {
      payload: { email: registered.email, password: newPassword },
    });
    expect(newLogin.status).toBe(200);
    expect((await request(app, 'GET', '/api/auth/me', { token: newLogin.body.token })).status).toBe(200);
  });

  it('rejects tokens whose claims no longer match the database session', async () => {
    const customer = await createCustomer();
    const base = { userId: customer.userId, name: customer.name };
    const cases = [
      await signToken({ ...base, role: 'customer', actorId: randomUUID() }),
      await signToken({ ...base, role: 'admin', actorId: customer.userId }),
      await signToken({ ...base, role: 'customer', actorId: customer.id }, { tokenVersion: 1 }),
      await signToken({ ...base, role: 'customer', actorId: customer.id }, { ttlSeconds: -60 }),
      `${customer.token.slice(0, -2)}xx`,
    ];
    const ghostId = randomUUID();
    cases.push(await signToken({ userId: ghostId, role: 'admin', actorId: ghostId, name: 'Ghost Admin' }));

    for (const token of cases) {
      const response = await request(app, 'GET', '/api/auth/me', { token });
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('INVALID_TOKEN');
    }
  });
});

describe('API hardening', () => {
  it('serves the interactive docs and OpenAPI schema', async () => {
    const docs = await app.inject({ method: 'GET', url: '/docs' });
    expect(docs.statusCode).toBe(200);
    expect(docs.headers['content-type']).toContain('text/html');

    const spec = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(spec.statusCode).toBe(200);
    const document = spec.json() as { openapi: string; paths: Record<string, unknown> };
    expect(document.openapi).toMatch(/^3\./);
    expect(document.paths['/api/auth/refresh']).toBeTruthy();
    expect(document.paths['/api/orders/{id}/track']).toBeTruthy();
  });

  it('sets baseline security headers and honours CORS configuration', async () => {
    const health = await request(app, 'GET', '/healthz');
    expect(health.status).toBe(200);
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['x-frame-options']).toBe('DENY');
    expect(health.headers['referrer-policy']).toBe('no-referrer');
    expect(health.headers['cross-origin-opener-policy']).toBe('same-origin');

    const cors = await request(app, 'GET', '/api/health', { headers: { origin: 'https://app.example.test' } });
    expect(cors.headers['access-control-allow-origin']).toBe('https://app.example.test');
  });

  it('rejects oversized order item lists and malformed webhook payloads before touching state', async () => {
    const customer = await createCustomer();
    const items = Array.from({ length: 51 }, (_, index) => ({ name: `Item ${index}`, price: 100, quantity: 1 }));
    const order = await request(app, 'POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': makeIdempotencyKey('oversized') },
      payload: { restaurant_id: randomUUID(), items },
    });
    expect(order.status).toBe(400);
    expect(order.body.error.code).toBe('VALIDATION_ERROR');

    const largeAmount = await sendWebhook(
      app,
      buildPaymentEvent(randomUUID(), 3_000_000_000),
    );
    expect(largeAmount.status).toBe(400);
    expect(largeAmount.body.error.code).toBe('VALIDATION_ERROR');

    const longType = await sendWebhook(app, {
      id: 'evt_long_type',
      type: 'x'.repeat(101),
      data: { order_id: randomUUID(), amount: 100 },
    });
    expect(longType.status).toBe(400);
    expect(longType.body.error.code).toBe('VALIDATION_ERROR');

    const shortRefresh = await request(app, 'POST', '/api/auth/refresh', {
      payload: { refresh_token: 'too-short' },
    });
    expect(shortRefresh.status).toBe(400);
    expect(shortRefresh.body.error.code).toBe('VALIDATION_ERROR');
  });
});
