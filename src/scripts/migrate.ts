import { config } from '../config.js';
import { runMigrations } from '../db/migrate.js';
import { closeDb } from '../db/pool.js';

async function main(): Promise<void> {
  const applied = await runMigrations(config.databaseUrl);
  if (applied.length === 0) {
    console.log('Database is already up to date.');
  } else {
    for (const name of applied) console.log(`applied ${name}`);
  }
}

main()
  .catch((error) => {
    console.error('migration failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => {});
  });
