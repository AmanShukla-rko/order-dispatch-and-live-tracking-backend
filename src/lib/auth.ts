import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';
import { AppError } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export interface AuthUser {
  userId: string;
  role: Role;
  actorId: string;
  name: string;
}

const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];
const encoder = new TextEncoder();

function jwtKey(): Uint8Array {
  return encoder.encode(config.jwtSecret);
}

export async function signToken(user: AuthUser): Promise<string> {
  return new SignJWT({ role: user.role, actor_id: user.actorId, name: user.name })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.userId)
    .setIssuer('tomato-live')
    .setAudience('tomato-api')
    .setIssuedAt()
    .setExpirationTime(`${config.jwtTtlSeconds}s`)
    .sign(jwtKey());
}

export async function verifyToken(token: string): Promise<AuthUser> {
  try {
    const { payload } = await jwtVerify(token, jwtKey(), {
      algorithms: ['HS256'],
      issuer: 'tomato-live',
      audience: 'tomato-api',
    });
    const role = payload.role as Role;
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.actor_id !== 'string' ||
      typeof payload.name !== 'string' ||
      !ROLES.includes(role)
    ) {
      throw new Error('invalid claims');
    }
    return { userId: payload.sub, role, actorId: payload.actor_id, name: payload.name };
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Access token is missing, invalid or expired');
  }
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [scheme, salt, expectedHex] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = scryptSync(password, salt, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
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

export async function authenticate(
  request: RequestLike,
  options: { allowQueryToken?: boolean } = {},
): Promise<AuthUser> {
  const token = extractToken(request, options.allowQueryToken);
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Authorization bearer token is required');
  return verifyToken(token);
}

export function requireRole(user: AuthUser, ...roles: Role[]): void {
  if (!roles.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', `This endpoint requires role: ${roles.join(' or ')}`);
  }
}
