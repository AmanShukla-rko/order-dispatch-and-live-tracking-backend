import { config } from '../config.js';
import { rateLimited } from './errors.js';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();

function sweep(now: number): void {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
  sweep(now);
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count <= limit) return { allowed: true, retryAfterSeconds: 0 };
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
}

export function clearRateLimits(): void {
  buckets.clear();
}

interface ReplyLike {
  header(name: string, value: string): unknown;
}

export function enforceRateLimit(reply: ReplyLike, key: string, limit: number, windowMs: number): void {
  if (!config.rateLimitEnabled) return;
  const result = consumeRateLimit(key, limit, windowMs);
  if (!result.allowed) {
    reply.header('retry-after', String(result.retryAfterSeconds));
    throw rateLimited(result.retryAfterSeconds);
  }
}
