import 'dotenv/config';

export interface AppConfig {
  nodeEnv: string;
  port: number;
  host: string;
  databaseUrl: string;
  trustProxy: boolean;
  corsOrigins: string[] | true;
  jwtSecret: string;
  jwtTtlSeconds: number;
  refreshTtlSeconds: number;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  enableEval: boolean;
  offerTtlMs: number;
  offerRadiusMeters: number;
  offlineAfterSeconds: number;
  dispatchRetryMs: number;
  workerEnabled: boolean;
  workerPollMs: number;
  workerBatchSize: number;
  runMigrations: boolean;
  deliveryFeeMinor: number;
  etaSpeedMps: number;
  etaRoadFactor: number;
  etaPickupBufferSeconds: number;
  rateLimitEnabled: boolean;
  surgeEnabled: boolean;
  logLevel: string;
}

function int(name: string, fallback: number, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (['true', '1', 'yes'].includes(raw.toLowerCase())) return true;
  if (['false', '0', 'no'].includes(raw.toLowerCase())) return false;
  throw new Error(`${name} must be true or false`);
}

function number(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

function str(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function corsOrigins(nodeEnv: string): string[] | true {
  const raw = process.env.CORS_ORIGINS;
  if (raw === undefined || raw.trim() === '') return nodeEnv === 'production' ? [] : true;
  if (raw.trim() === '*') return true;
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function loadConfig(): AppConfig {
  const nodeEnv = str('NODE_ENV', 'development');
  const production = nodeEnv === 'production';
  const jwtSecret = str('JWT_SECRET', production ? '' : 'tomato-local-jwt-secret');
  const paymentWebhookSecret = str('PAYMENT_WEBHOOK_SECRET', production ? '' : 'whsec_aiopen_r2_test');
  if (!jwtSecret) throw new Error('JWT_SECRET is required in production');
  if (!paymentWebhookSecret) throw new Error('PAYMENT_WEBHOOK_SECRET is required in production');

  return {
    nodeEnv,
    port: int('PORT', 3000, 1, 65535),
    host: str('HOST', '0.0.0.0'),
    databaseUrl: str('DATABASE_URL', 'postgres://postgres@127.0.0.1:54329/tomato'),
    trustProxy: bool('TRUST_PROXY', false),
    corsOrigins: corsOrigins(nodeEnv),
    jwtSecret,
    jwtTtlSeconds: int('JWT_TTL_SECONDS', 86_400, 60, 30 * 86_400),
    refreshTtlSeconds: int('REFRESH_TTL_SECONDS', 30 * 86_400, 300, 90 * 86_400),
    paymentWebhookSecret,
    webhookToleranceSeconds: int('WEBHOOK_TOLERANCE_SECONDS', 300, 30, 3600),
    enableEval: bool('ENABLE_EVAL', nodeEnv !== 'production'),
    offerTtlMs: int('OFFER_TTL_MS', 30_000, 200, 600_000),
    offerRadiusMeters: int('OFFER_RADIUS_METERS', 5_000, 100, 100_000),
    offlineAfterSeconds: int('OFFLINE_AFTER_SECONDS', 60, 1, 3600),
    dispatchRetryMs: int('DISPATCH_RETRY_MS', 1_000, 50, 60_000),
    workerEnabled: bool('WORKER_ENABLED', true),
    workerPollMs: int('WORKER_POLL_MS', 100, 10, 5_000),
    workerBatchSize: int('WORKER_BATCH_SIZE', 10, 1, 100),
    runMigrations: bool('RUN_MIGRATIONS', true),
    deliveryFeeMinor: int('DELIVERY_FEE_MINOR', 2_000, 0, 100_000),
    etaSpeedMps: number('ETA_SPEED_MPS', 5.5, 0.5, 40),
    etaRoadFactor: number('ETA_ROAD_FACTOR', 1.3, 1, 3),
    etaPickupBufferSeconds: int('ETA_PICKUP_BUFFER_SECONDS', 120, 0, 1800),
    rateLimitEnabled: bool('RATE_LIMIT_ENABLED', nodeEnv !== 'test'),
    surgeEnabled: bool('SURGE_ENABLED', true),
    logLevel: str('LOG_LEVEL', nodeEnv === 'test' ? 'silent' : 'info'),
  };
}

export const config: AppConfig = loadConfig();
