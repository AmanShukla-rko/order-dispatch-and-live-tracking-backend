import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { sql, isUniqueViolation } from '../../db/pool.js';
import { AppError, errorResponses } from '../../lib/errors.js';
import { authenticate, hashPassword, signToken, verifyPassword, type AuthUser, type Role } from '../../lib/auth.js';
import { isValidPoint } from '../../lib/geo.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { seedDefaultMenu } from '../restaurants/menu.js';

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

interface UserRow {
  id: string;
  role: Role;
  name: string;
  email: string;
  phone: string | null;
  password_hash: string | null;
}

async function actorIdForUser(user: UserRow): Promise<string> {
  if (user.role === 'admin') return user.id;
  const table = user.role === 'customer' ? 'customers' : user.role === 'restaurant' ? 'restaurants' : 'riders';
  const [row] = await sql.unsafe<{ id: string }[]>(`SELECT id FROM ${table} WHERE user_id = $1`, [user.id]);
  if (!row) throw new AppError(401, 'PROFILE_MISSING', 'Account profile is missing');
  return row.id;
}

function validateEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A valid email address is required');
  }
  return normalized;
}

function authResponse(user: UserRow, actorId: string, token: string) {
  return {
    token,
    token_type: 'Bearer',
    expires_in: config.jwtTtlSeconds,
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
          'Creates a user and its role profile, then returns a JWT. The first 30 requests per IP per minute are allowed.',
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

      try {
        const result = await sql.begin(async (tx) => {
          const [user] = await tx<UserRow[]>`
            INSERT INTO users (role, name, email, phone, password_hash)
            VALUES (${body.role}, ${name}, ${email}, ${body.phone ?? null}, ${hashPassword(body.password)})
            RETURNING id, role, name, email, phone, password_hash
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

          const authUser: AuthUser = { userId: user.id, role: body.role, actorId, name };
          const token = await signToken(authUser);
          return { user, actorId, token };
        });

        return reply.code(201).send(authResponse(result.user, result.actorId, result.token));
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
        summary: 'Log in and receive a JWT',
        body: LoginBody,
        response: { 200: Type.Any(), ...errorResponses },
      },
    },
    async (request, reply) => {
      enforceRateLimit(reply, `auth:login:${request.ip}`, 30, 60_000);
      const body = request.body as typeof LoginBody.static;
      const email = body.email.trim().toLowerCase();
      const [user] = await sql<UserRow[]>`
        SELECT id, role, name, email, phone, password_hash FROM users WHERE lower(email) = ${email}
      `;
      if (!user || !verifyPassword(body.password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
      }
      const actorId = await actorIdForUser(user);
      const token = await signToken({ userId: user.id, role: user.role, actorId, name: user.name });
      return reply.send(authResponse(user, actorId, token));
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
    async (request) => {
      const auth = await authenticate(request);
      const [user] = await sql<UserRow[]>`
        SELECT id, role, name, email, phone, password_hash FROM users WHERE id = ${auth.userId}
      `;
      if (!user) throw new AppError(404, 'NOT_FOUND', 'Account not found');
      const actorId = await actorIdForUser(user);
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
        summary: 'Change password',
        security: [{ bearerAuth: [] }],
        body: Type.Object({ current_password: Type.String(), new_password: Type.String({ minLength: 8, maxLength: 128 }) }),
        response: errorResponses,
      },
    },
    async (request) => {
      const auth = await authenticate(request);
      const body = request.body as { current_password: string; new_password: string };
      const [user] = await sql<UserRow[]>`SELECT id, password_hash FROM users WHERE id = ${auth.userId}`;
      if (!user || !verifyPassword(body.current_password, user.password_hash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
      }
      await sql`UPDATE users SET password_hash = ${hashPassword(body.new_password)} WHERE id = ${user.id}`;
      return { ok: true };
    },
  );
}
