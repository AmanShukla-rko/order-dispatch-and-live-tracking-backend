import postgres from 'postgres';
import { config } from '../config.js';

export type Db = postgres.Sql;
export type Tx = postgres.TransactionSql;
export type Queryable = Db | Tx;

export function jsonValue(value: unknown): postgres.JSONValue {
  return value as postgres.JSONValue;
}

export function createDb(url: string, options: postgres.Options<Record<string, never>> = {}) {
  return postgres(url, {
    max: 20,
    connect_timeout: 10,
    idle_timeout: 20,
    onnotice: () => {},
    ...options,
  });
}

export const sql = createDb(config.databaseUrl);

export async function pingDb(): Promise<void> {
  await sql`SELECT 1`;
}

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === '23505';
}
