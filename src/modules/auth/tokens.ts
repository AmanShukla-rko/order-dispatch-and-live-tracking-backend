import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { config } from '../../config.js';
import type { Db, Queryable } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import type { Role } from '../../lib/auth.js';

export interface AuthUserRow {
  id: string;
  role: Role;
  name: string;
  email: string;
  phone: string | null;
  password_hash: string | null;
  token_version: number;
}

export interface IssuedRefreshToken {
  id: string;
  token: string;
  expiresAt: Date;
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function actorIdForUser(client: Queryable, user: Pick<AuthUserRow, 'id' | 'role'>): Promise<string> {
  if (user.role === 'admin') return user.id;
  let table: 'customers' | 'restaurants' | 'riders';
  if (user.role === 'customer') table = 'customers';
  else if (user.role === 'restaurant') table = 'restaurants';
  else table = 'riders';

  let row: { id: string } | undefined;
  if (table === 'customers') {
    [row] = await client<{ id: string }[]>`SELECT id FROM customers WHERE user_id = ${user.id}`;
  } else if (table === 'restaurants') {
    [row] = await client<{ id: string }[]>`SELECT id FROM restaurants WHERE user_id = ${user.id}`;
  } else {
    [row] = await client<{ id: string }[]>`SELECT id FROM riders WHERE user_id = ${user.id}`;
  }
  if (!row) throw new AppError(401, 'PROFILE_MISSING', 'Account profile is missing');
  return row.id;
}

export async function issueRefreshToken(
  client: Queryable,
  userId: string,
  tokenVersion: number,
  familyId?: string,
): Promise<IssuedRefreshToken> {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashRefreshToken(token);
  const family = familyId ?? randomUUID();
  const [row] = await client<{ id: string; expires_at: Date | string }[]>`
    INSERT INTO refresh_tokens (user_id, token_hash, family_id, token_version, expires_at)
    VALUES (
      ${userId}, ${tokenHash}, ${family}, ${tokenVersion},
      clock_timestamp() + make_interval(secs => ${config.refreshTtlSeconds})
    )
    RETURNING id::text AS id, expires_at
  `;
  return { id: row.id, token, expiresAt: new Date(row.expires_at) };
}

export async function revokeAllRefreshTokens(client: Queryable, userId: string): Promise<void> {
  await client`
    UPDATE refresh_tokens
    SET revoked_at = clock_timestamp()
    WHERE user_id = ${userId} AND revoked_at IS NULL
  `;
}

interface RefreshTokenRow {
  id: string;
  user_id: string;
  family_id: string;
  token_version: number;
  expires_at: Date | string;
  revoked_at: Date | string | null;
}

export interface RotatedSession {
  user: AuthUserRow;
  actorId: string;
  refresh: IssuedRefreshToken;
}

export type RotateOutcome =
  | { ok: true; session: RotatedSession }
  | { ok: false; error: AppError };

export async function rotateRefreshToken(db: Db, rawToken: string): Promise<RotateOutcome> {
  const tokenHash = hashRefreshToken(rawToken);
  return db.begin(async (tx): Promise<RotateOutcome> => {
    const [row] = await tx<RefreshTokenRow[]>`
      SELECT id, user_id, family_id, token_version, expires_at, revoked_at
      FROM refresh_tokens
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;
    if (!row) {
      return { ok: false, error: new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is invalid or expired') };
    }
    if (row.revoked_at) {
      await tx`
        UPDATE refresh_tokens
        SET revoked_at = clock_timestamp()
        WHERE family_id = ${row.family_id} AND revoked_at IS NULL
      `;
      return {
        ok: false,
        error: new AppError(401, 'REFRESH_TOKEN_REUSED', 'Refresh token was already used or revoked; please log in again'),
      };
    }

    const [clock] = await tx<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    if (new Date(row.expires_at).getTime() <= new Date(clock.now).getTime()) {
      await tx`UPDATE refresh_tokens SET revoked_at = clock_timestamp() WHERE id = ${row.id}`;
      return {
        ok: false,
        error: new AppError(401, 'REFRESH_TOKEN_EXPIRED', 'Refresh token has expired; please log in again'),
      };
    }

    const [user] = await tx<AuthUserRow[]>`
      SELECT id, role, name, email, phone, password_hash, token_version
      FROM users WHERE id = ${row.user_id}
    `;
    if (!user || user.token_version !== row.token_version) {
      await tx`
        UPDATE refresh_tokens
        SET revoked_at = clock_timestamp()
        WHERE family_id = ${row.family_id} AND revoked_at IS NULL
      `;
      return {
        ok: false,
        error: new AppError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is no longer valid; please log in again'),
      };
    }

    const actorId = await actorIdForUser(tx, user);
    const refresh = await issueRefreshToken(tx, user.id, user.token_version, row.family_id);
    await tx`
      UPDATE refresh_tokens
      SET revoked_at = clock_timestamp(), replaced_by = ${refresh.id}
      WHERE id = ${row.id}
    `;
    return { ok: true, session: { user, actorId, refresh } };
  });
}
