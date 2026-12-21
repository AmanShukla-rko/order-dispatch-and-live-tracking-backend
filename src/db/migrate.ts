import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const MIGRATION_LOCK_KEY = 481_516_113;

export async function runMigrations(databaseUrl: string): Promise<string[]> {
  const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  const appliedNow: string[] = [];

  try {
    await client`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;

    await client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`;
      const files = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
      const applied = new Set((await tx<{ name: string }[]>`SELECT name FROM schema_migrations`).map((row) => row.name));

      for (const file of files) {
        if (applied.has(file)) continue;
        const contents = await readFile(path.join(migrationsDir, file), 'utf8');
        await tx.unsafe(contents);
        await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
        appliedNow.push(file);
      }
    });
  } finally {
    await client.end({ timeout: 5 });
  }

  return appliedNow;
}
