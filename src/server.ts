import { buildApp } from './app.js';
import { config } from './config.js';
import { runMigrations } from './db/migrate.js';
import { closeDb, pingDb, sql } from './db/pool.js';
import { WorkerRunner } from './workers/runner.js';

async function main(): Promise<void> {
  if (config.runMigrations) {
    const applied = await runMigrations(config.databaseUrl);
    if (applied.length > 0) console.log(`[migrate] applied ${applied.join(', ')}`);
  }

  await pingDb();

  const { app, hub } = await buildApp();
  const worker = new WorkerRunner(sql, (message, error) => app.log.error({ err: error }, message));
  if (config.workerEnabled) {
    hub.setDispatchWake(() => worker.wake());
    worker.start();
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await worker.stop();
      await app.close();
      await closeDb();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, 'shutdown failed');
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    await app.listen({ port: config.port, host: config.host, backlog: 4096 });
    app.log.info(
      {
        docs: `http://localhost:${config.port}/docs`,
        evalEnabled: config.enableEval,
        workerEnabled: config.workerEnabled,
      },
      'Tomato Live API is listening',
    );
  } catch (error) {
    app.log.error({ err: error }, 'failed to start server');
    await worker.stop().catch(() => {});
    await app.close().catch(() => {});
    await closeDb().catch(() => {});
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection', reason);
});

main().catch((error) => {
  console.error('startup failed', error);
  process.exit(1);
});
