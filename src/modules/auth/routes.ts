import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { sql, isUniqueViolation, type Queryable } from '../../db/pool.js';
import { AppError, errorResponses } from '../../lib/errors.js';
import {
  authenticate,
  hashPasswordAsync,
  signToken,
  verifyPasswordAsync,
  verifyPasswordOrDummy,
} from '../../lib/auth.js';
import { isValidPoint } from '../../lib/geo.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { seedDefaultMenu } from '../restaurants/menu.js';
import {
  actorIdForUser,
  issueRefreshToken,
  revokeAllRefreshTokens,
  rotateRefreshToken,
  type AuthUserRow,
} from './tokens.js';

const RegisterBody = Type.Object({
  role: Type.Union([Type.Literal('customer'), Type.Literal('restaurant'), Type.Literal('rider')]),
  name: Type.String({ minLength: 1, maxLength: 80 }),
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 8, maxLength: 128 }),
  phone: Type.Optional(Type.String({ maxLength: 30 })),
  lat: Type.Optional(Type.Number({ minimum: -90, maximum: 90 })),
  lng: Type.Optional(Type.Number({ minimum: -180, maximum: 180 })),
  address: Type.Optional(Type.String({ maxLength: 300 })),
  capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  restaurant_name: Type.Optional(Type.String({ maxLength: 100 })),
});

const LoginBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 1, maxLength: 128 }),
});

const RefreshBody = Type.Object({
  refresh_token: Type.String({ minLength: 20, maxLength: 200 }),
});

const PasswordBody = Type.Object({
  current_password: Type.String({ minLength: 1, maxLength: 128 }),
  new_password: Type.String({ minLength: 8, maxLength: 128 }),
});

function validateEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email address is required');
  }
  return normalized;
}

interface SessionTokens {
  token: string;
  refreshToken: string;
}

async function createSession(client: Queryable, user: AuthUserRow, actorId: string): Promise<SessionTokens> {
  const refresh = await issueRefreshToken(client, user.id, user.token_version);
  const token = await signToken(
    { userId: user.id, role: user.role, actorId, name: user.name },
    { tokenVersion: user.token_version },
  );
  return { token, refreshToken: refresh.token };
}

function authResponse(user: AuthUserRow, actorId: string, session: SessionTokens) {
  return {
    token: session.token,
    token_type: 'Bearer',
    expires_in: config.jwtTtlSeconds,
    refresh_token: session.refreshToken,
    refresh_expires_in: config.refreshTtlSeconds,
    user: {
      id: user.id,
      role: user.role,
      actor_id: actorId,
      name: user.name,
      email: user.email,
    },
  };
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant or rider account',
        description:
          'Creates a user and its role profile, then returns a JWT access token and a rotating refresh token.',
        body: RegisterBody,
        response: { 201: Type.Any(), ...errorResponses },
      },
    },
    async (request, reply) => {
      enforceRateLimit(reply, `auth:register:${request.ip}`, 30, 60_000);
      const body = request.body as typeof RegisterBody.static;
      const email = validateEmail(body.email);
      const name = body.name.trim();
      if (!name) throw new AppError(400, 'VALIDATION_ERROR', 'name is required');
      if (body.lat !== undefined || body.lng !== undefined) {
        if (!isValidPoint({ lat: body.lat, lng: body.lng })) {
          throw new AppError(400, 'VALIDATION_ERROR', 'lat and lng must both be valid coordinates');
        }
      }
      const point = { lat: body.lat ?? 12.9716, lng: body.lng ?? 77.5946 };
      if (!isValidPoint(point)) throw new AppError(400, 'VALIDATION_ERROR', 'Invalid coordinates');
      const passwordHash = await hashPasswordAsync(body.password);

      try {
        const result = await sql.begin(async (tx) => {
          const [user] = await tx<AuthUserRow[]>`
            INSERT INTO users (role, name, email, phone, password_hash)
            VALUES (${body.role}, ${name}, ${email}, ${body.phone ?? null}, ${passwordHash})
            RETURNING id, role, name, email, phone, password_hash, token_version
          `;

          let actorId: string;
          if (body.role === 'customer') {
            const [profile] = await tx<{ id: string }[]>`
              INSERT INTO customers (user_id, name, lat, lng, address)
              VALUES (${user.id}, ${name}, ${point.lat}, ${point.lng}, ${body.address ?? null})
              RETURNING id
            `;
            actorId = profile.id;
          } else if (body.role === 'restaurant') {
            const [profile] = await tx<{ id: string }[]>`
              INSERT INTO restaurants (user_id, name, lat, lng, address)
              VALUES (${user.id}, ${body.restaurant_name?.trim() || name}, ${point.lat}, ${point.lng}, ${body.address ?? null})
              RETURNING id
            `;
            actorId = profile.id;
            await seedDefaultMenu(tx, actorId);
          } else {
            const [profile] = await tx<{ id: string }[]>`
              INSERT INTO riders (user_id, name, phone, capacity)
              VALUES (${user.id}, ${name}, ${body.phone ?? null}, ${body.capacity ?? 2})
              RETURNING id
            `;
            actorId = profile.id;
          }

          const session = await createSession(tx, user, actorId);
          return { user, actorId, session };
        });

        return reply.code(201).send(authResponse(result.user, result.actorId, result.session));
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
        }
        throw error;
      }
    },
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Log in and receive a JWT access token and refresh token',
        body: LoginBody,
        response: { 200: Type.Any(), ...errorResponses },
      },
    },
    async (request, reply) => {
      enforceRateLimit(reply, `auth:login:${request.ip}`, 30, 60_000);
      const body = request.body as typeof LoginBody.static;
      const email = body.email.trim().toLowerCase();
      enforceRateLimit(reply, `auth:login:email:${email}`, 20, 5 * 60_000);

      const [user] = await sql<AuthUserRow[]>`
        SELECT id, role, name, email, phone, password_hash, token_version
        FROM users WHERE lower(email) = ${email}
      `;
      const passwordOk = await verifyPasswordOrDummy(body.password, user?.password_hash ?? null);
      if (!user || !passwordOk) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
      }
      const actorId = await actorIdForUser(sql, user);
      const session = await createSession(sql, user, actorId);
      return reply.send(authResponse(user, actorId, session));
    },
  );

  app.post(
    '/api/auth/refresh',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Rotate a refresh token and receive a fresh access token',
        description:
          'Refresh tokens are single-use and stored only as SHA-256 hashes. Reusing an already rotated token revokes the whole token family.',
        body: RefreshBody,
        response: { 200: Type.Any(), ...errorResponses },
      },
    },
    async (request, reply) => {
      enforceRateLimit(reply, `auth:refresh:${request.ip}`, 120, 60_000);
      const body = request.body as typeof RefreshBody.static;
      const outcome = await rotateRefreshToken(sql, body.refresh_token.trim());
      if (!outcome.ok) throw outcome.error;
      const { user, actorId, refresh } = outcome.session;
      const token = await signToken(
        { userId: user.id, role: user.role, actorId, name: user.name },
        { tokenVersion: user.token_version },
      );
      return reply.send(authResponse(user, actorId, { token, refreshToken: refresh.token }));
    },
  );

  app.post(
    '/api/auth/logout',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Revoke all sessions for the authenticated account',
        description:
          'Increments the account token version and revokes every refresh token, invalidating all existing access and refresh tokens immediately.',
        security: [{ bearerAuth: [] }],
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const auth = await authenticate(request);
      enforceRateLimit(reply, `auth:logout:${auth.userId}`, 60, 60_000);
      await sql.begin(async (tx) => {
        await tx`UPDATE users SET token_version = token_version + 1 WHERE id = ${auth.userId}`;
        await revokeAllRefreshTokens(tx, auth.userId);
      });
      return { ok: true };
    },
  );

  app.get(
    '/api/auth/me',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Return the authenticated account and role profile',
        security: [{ bearerAuth: [] }],
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const auth = await authenticate(request);
      enforceRateLimit(reply, `auth:me:${auth.userId}`, 300, 60_000);
      const [user] = await sql<AuthUserRow[]>`
        SELECT id, role, name, email, phone, password_hash, token_version FROM users WHERE id = ${auth.userId}
      `;
      if (!user) throw new AppError(404, 'NOT_FOUND', 'Account not found');
      const actorId = await actorIdForUser(sql, user);
      let profile: Record<string, unknown> | null = null;
      if (user.role === 'customer') {
        const [row] = await sql`SELECT id, name, lat, lng, address FROM customers WHERE id = ${actorId}`;
        profile = row ?? null;
      } else if (user.role === 'restaurant') {
        const [row] = await sql`SELECT id, name, lat, lng, address, prep_time_seconds FROM restaurants WHERE id = ${actorId}`;
        profile = row ?? null;
      } else if (user.role === 'rider') {
        const [row] = await sql`
          SELECT id, name, phone, capacity, status, last_seen_at, active_count, reserved_count FROM riders WHERE id = ${actorId}
        `;
        profile = row ?? null;
      }
      return { user: { id: user.id, role: user.role, actor_id: actorId, name: user.name, email: user.email }, profile };
    },
  );

  app.post(
    '/api/auth/password',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Change password and revoke existing sessions',
        security: [{ bearerAuth: [] }],
        body: PasswordBody,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const auth = await authenticate(request);
      enforceRateLimit(reply, `auth:password:${auth.userId}`, 20, 60_000);
      const body = request.body as typeof PasswordBody.static;
      const [user] = await sql<AuthUserRow[]>`
        SELECT id, role, name, email, phone, password_hash, token_version FROM users WHERE id = ${auth.userId}
      `;
      if (!user || !(await verifyPasswordAsync(body.current_password, user.password_hash))) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
      }
      const newHash = await hashPasswordAsync(body.new_password);
      await sql.begin(async (tx) => {
        await tx`
          UPDATE users
          SET password_hash = ${newHash}, token_version = token_version + 1
          WHERE id = ${user.id}
        `;
        await revokeAllRefreshTokens(tx, user.id);
      });
      return { ok: true };
    },
  );
}
