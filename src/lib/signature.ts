import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.js';

export interface VerifiedSignature {
  timestamp: number;
}

export function parseSignatureHeader(header: string | undefined): { timestamp: number; signatures: string[] } {
  if (!header) throw new AppError(401, 'INVALID_SIGNATURE', 'X-Signature header is required');

  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const segment of header.split(',')) {
    const separator = segment.indexOf('=');
    if (separator === -1) continue;
    const key = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (key === 't') {
      if (!/^\d{1,20}$/.test(value)) throw new AppError(401, 'INVALID_SIGNATURE', 'Signature timestamp is malformed');
      timestamp = Number(value);
      if (!Number.isSafeInteger(timestamp)) {
        throw new AppError(401, 'INVALID_SIGNATURE', 'Signature timestamp is malformed');
      }
    } else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || !Number.isFinite(timestamp) || signatures.length === 0) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'X-Signature must include t and v1');
  }
  return { timestamp, signatures };
}

export function signWebhook(secret: string, timestamp: number, rawBody: Buffer | string): string {
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const digest = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), raw]))
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  toleranceSeconds: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): VerifiedSignature {
  const { timestamp, signatures } = parseSignatureHeader(header);

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new AppError(401, 'STALE_WEBHOOK', 'Webhook timestamp is outside the allowed tolerance');
  }

  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]))
    .digest();
  const expectedBuffer = Buffer.from(expected.toString('hex'), 'utf8');

  const matches = signatures.some((candidate) => {
    const candidateBuffer = Buffer.from(candidate, 'utf8');
    return candidateBuffer.length === expectedBuffer.length && timingSafeEqual(candidateBuffer, expectedBuffer);
  });
  if (!matches) throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature does not match');

  return { timestamp };
}
