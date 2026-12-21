import 'dotenv/config';
import { defineConfig } from 'vitest/config';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:54329/tomato_test';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      JWT_SECRET: 'tomato-test-jwt-secret',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      ENABLE_EVAL: 'true',
      RATE_LIMIT_ENABLED: 'false',
      WORKER_ENABLED: 'false',
      RUN_MIGRATIONS: 'false',
      LOG_LEVEL: 'silent',
    },
  },
});
