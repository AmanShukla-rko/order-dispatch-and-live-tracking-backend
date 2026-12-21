import { config } from '../config.js';
import { rateLimited } from './errors.js';

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 50_000;
let lastSweep = Date.now();

function sweepExpired(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
}

function sweep(now: number): void {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  sweepExpired(now);
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export function consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): RateLimitResult {
  sweep(now);
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (!bucket && buckets.size >= MAX_BUCKETS) {
      sweepExpired(now);
      if (buckets.size >= MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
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
