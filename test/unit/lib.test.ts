import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import { canonicalJson, requestHash } from '../../src/lib/hash.js';
import { consumeRateLimit, clearRateLimits } from '../../src/lib/rate-limit.js';
import {
  parseSignatureHeader,
  signWebhook,
  verifyWebhookSignature,
} from '../../src/lib/signature.js';

function expectAppError(fn: () => unknown, code: string, statusCode: number): void {
  try {
    fn();
    throw new Error('expected function to throw');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    expect((error as AppError).statusCode).toBe(statusCode);
  }
}

describe('webhook signatures', () => {
  const secret = 'whsec_aiopen_r2_test';
  const now = 1_800_000_000;
  const body = Buffer.from('{"id":"evt_1","type":"payment.succeeded"}', 'utf8');

  it('accepts a freshly signed body', () => {
    const header = signWebhook(secret, now, body);
    expect(verifyWebhookSignature(body, header, secret, 300, now)).toEqual({ timestamp: now });
  });

  it('rejects a tampered body', () => {
    const header = signWebhook(secret, now, body);
    const tampered = Buffer.from(body.toString().replace('evt_1', 'evt_2'), 'utf8');
    expectAppError(() => verifyWebhookSignature(tampered, header, secret, 300, now), 'INVALID_SIGNATURE', 401);
  });

  it('rejects the wrong secret', () => {
    const header = signWebhook('whsec_wrong', now, body);
    expectAppError(() => verifyWebhookSignature(body, header, secret, 300, now), 'INVALID_SIGNATURE', 401);
  });

  it('rejects timestamps outside tolerance', () => {
    const oldHeader = signWebhook(secret, now - 301, body);
    expectAppError(() => verifyWebhookSignature(body, oldHeader, secret, 300, now), 'STALE_WEBHOOK', 401);
    const futureHeader = signWebhook(secret, now + 301, body);
    expectAppError(() => verifyWebhookSignature(body, futureHeader, secret, 300, now), 'STALE_WEBHOOK', 401);
  });

  it('accepts one matching signature among several and ignores malformed candidates', () => {
    const valid = signWebhook(secret, now, body).split('v1=')[1];
    const header = `t=${now},v1=nothex,v1=${'0'.repeat(64)},v1=${valid}`;
    expect(verifyWebhookSignature(body, header, secret, 300, now).timestamp).toBe(now);
  });

  it('rejects missing or malformed headers', () => {
    expectAppError(() => parseSignatureHeader(undefined), 'INVALID_SIGNATURE', 401);
    expectAppError(() => parseSignatureHeader('v1=' + 'a'.repeat(64)), 'INVALID_SIGNATURE', 401);
    expectAppError(() => parseSignatureHeader('t=abc,v1=' + 'a'.repeat(64)), 'INVALID_SIGNATURE', 401);
    expectAppError(() => parseSignatureHeader(`t=${now},v1=zz`), 'INVALID_SIGNATURE', 401);
  });
});

describe('request hashing', () => {
  it('is insensitive to object key order but sensitive to values and array order', () => {
    expect(canonicalJson({ b: 1, a: { d: 4, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 4 }, b: 1 }));
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }));
    expect(requestHash({ a: 1 })).not.toBe(requestHash({ a: 2 }));
    expect(requestHash([1, 2])).not.toBe(requestHash([2, 1]));
  });
});

describe('fixed-window rate limiter', () => {
  it('allows up to the limit then reports a retry delay until the window resets', () => {
    clearRateLimits();
    expect(consumeRateLimit('k', 2, 10_000, 1_000).allowed).toBe(true);
    expect(consumeRateLimit('k', 2, 10_000, 2_000).allowed).toBe(true);
    const blocked = consumeRateLimit('k', 2, 10_000, 7_500);
    expect(blocked).toEqual({ allowed: false, retryAfterSeconds: 4 });
    expect(consumeRateLimit('other-key', 2, 10_000, 7_500).allowed).toBe(true);
    expect(consumeRateLimit('k', 2, 10_000, 11_000).allowed).toBe(true);
  });
});
