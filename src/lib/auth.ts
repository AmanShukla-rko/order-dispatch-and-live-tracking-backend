import { scrypt, scryptSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';
import { sql } from '../db/pool.js';
import { AppError } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  userId: string;
  role: Role;
  actorId: string;
  name: string;
}

export interface VerifiedToken extends AuthUser {
  tokenVersion: number;
  jti: string;
}

const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];
const encoder = new TextEncoder();
const KEY_LENGTH = 64;
const scryptAsync = promisify(scrypt) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

function jwtKey(): Uint8Array {
  return encoder.encode(config.jwtSecret);
}

export async function signToken(
  user: AuthUser,
  options: { tokenVersion?: number; ttlSeconds?: number } = {},
): Promise<string> {
  const tokenVersion = options.tokenVersion ?? 0;
  if (!Number.isInteger(tokenVersion) || tokenVersion < 0) {
    throw new Error('tokenVersion must be a non-negative integer');
  }
  return new SignJWT({ role: user.role, actor_id: user.actorId, name: user.name, ver: tokenVersion })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.userId)
    .setIssuer('tomato-live')
    .setAudience('tomato-api')
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${options.ttlSeconds ?? config.jwtTtlSeconds}s`)
    .sign(jwtKey());
}

export async function verifyToken(token: string): Promise<VerifiedToken> {
  try {
    const { payload } = await jwtVerify(token, jwtKey(), {
      algorithms: ['HS256'],
      issuer: 'tomato-live',
      audience: 'tomato-api',
    });
    const role = payload.role as Role;
    const tokenVersion = payload.ver;
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.actor_id !== 'string' ||
      typeof payload.name !== 'string' ||
      typeof payload.jti !== 'string' ||
      !payload.jti ||
      typeof tokenVersion !== 'number' ||
      !Number.isInteger(tokenVersion) ||
      tokenVersion < 0 ||
      !ROLES.includes(role)
    ) {
      throw new Error('invalid claims');
    }
    return {
      userId: payload.sub,
      role,
      actorId: payload.actor_id,
      name: payload.name,
      tokenVersion,
      jti: payload.jti,
    };
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Access token is missing, invalid or expired');
  }
}

function parseStoredHash(stored: string | null): { salt: string; expected: Buffer } | null {
  if (!stored) return null;
  const parts = stored.split('$');
  if (parts.length !== 3) return null;
  const [scheme, salt, expectedHex] = parts;
  if (scheme !== 'scrypt' || !salt || salt.length > 128) return null;
  if (!/^[0-9a-f]+$/i.test(expectedHex) || expectedHex.length !== KEY_LENGTH * 2) return null;
  return { salt, expected: Buffer.from(expectedHex, 'hex') };
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, KEY_LENGTH).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  try {
    const actual = scryptSync(password, parsed.salt, parsed.expected.length);
    return actual.length === parsed.expected.length && timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

export async function verifyPasswordAsync(password: string, stored: string | null): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  try {
    const actual = (await scryptAsync(password, parsed.salt, parsed.expected.length)) as Buffer;
    return actual.length === parsed.expected.length && timingSafeEqual(actual, parsed.expected);
  } catch {
    return false;
  }
}

const DUMMY_PASSWORD_HASH = hashPassword('tomato-timing-safe-dummy-password');

export async function verifyPasswordOrDummy(password: string, stored: string | null): Promise<boolean> {
  if (!stored) {
    await verifyPasswordAsync(password, DUMMY_PASSWORD_HASH);
    return false;
  }
  return verifyPasswordAsync(password, stored);
}

interface RequestLike {
  headers: Record<string, string | string[] | undefined>;
  url?: string;
}

export function extractToken(request: RequestLike, allowQueryToken = false): string | null {
  const header = request.headers.authorization;
  if (typeof header === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) return match[1].trim();
  }
  if (allowQueryToken && request.url) {
    const url = new URL(request.url, 'http://internal');
    const queryToken = url.searchParams.get('token') ?? url.searchParams.get('access_token');
    if (queryToken) return queryToken;
  }
  return null;
}

interface SessionRow {
  role: Role;
  token_version: number;
  name: string;
  actor_id: string | null;
}

export async function authenticate(
  request: RequestLike,
  options: { allowQueryToken?: boolean } = {},
): Promise<AuthUser> {
  const token = extractToken(request, options.allowQueryToken);
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Authorization bearer token is required');
  const claims = await verifyToken(token);

  const [session] = await sql<SessionRow[]>`
    SELECT u.role, u.token_version, u.name,
           CASE u.role
             WHEN 'customer' THEN c.id
             WHEN 'restaurant' THEN r.id
             WHEN 'rider' THEN rd.id
             ELSE u.id
           END::text AS actor_id
    FROM users u
    LEFT JOIN customers c ON c.user_id = u.id
    LEFT JOIN restaurants r ON r.user_id = u.id
    LEFT JOIN riders rd ON rd.user_id = u.id
    WHERE u.id = ${claims.userId}
  `;
  if (
    !session ||
    session.role !== claims.role ||
    session.token_version !== claims.tokenVersion ||
    session.actor_id !== claims.actorId
  ) {
    throw new AppError(401, 'INVALID_TOKEN', 'Access token is missing, invalid or expired');
  }
  return { userId: claims.userId, role: session.role, actorId: session.actor_id, name: session.name };
}

export function requireRole(user: AuthUser, ...roles: Role[]): void {
  if (!roles.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `This endpoint requires role: ${roles.join(' or ')}`);
  }
}
