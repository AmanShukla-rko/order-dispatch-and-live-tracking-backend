import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { config } from '../../config.js';
import { sql } from '../../db/pool.js';
import { AppError, errorResponses } from '../../lib/errors.js';
import { requestHash } from '../../lib/hash.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { verifyWebhookSignature } from '../../lib/signature.js';
import { parsePaymentEvent, processPaymentEvent } from './service.js';

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async (instance) => {
    instance.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
      done(null, body);
    });

    instance.post(
      '/api/payments/webhook',
      {
        schema: {
          tags: ['Payments'],
          summary: 'Receive a signed mock payment webhook',
          description:
            'Body: {"id":"evt_...","type":"payment.succeeded","data":{"order_id":"<uuid>","amount":<integer paise>}}. Header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. The HMAC is checked over the exact raw bytes. Timestamps outside +/-300 seconds are rejected, and event ids are processed once. Duplicate deliveries return 200 with duplicate=true; forged signatures return 401; amount mismatches return 400.',
          headers: Type.Object(
            {
              'x-signature': Type.Optional(
                Type.String({ description: 't=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<raw body>">' }),
              ),
            },
            { additionalProperties: true },
          ),
          response: { 200: Type.Any(), ...errorResponses },
        },
      },
      async (request, reply) => {
        enforceRateLimit(reply, `payments:webhook:${request.ip}`, 600, 60_000);
        const raw = Buffer.isBuffer(request.body)
          ? request.body
          : Buffer.from(typeof request.body === 'string' ? request.body : '', 'utf8');
        const signatureHeader = request.headers['x-signature'];
        const headerValue = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;

        verifyWebhookSignature(raw, headerValue, config.paymentWebhookSecret, config.webhookToleranceSeconds);

        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new AppError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
        }
        const event = parsePaymentEvent(parsed);
        const result = await processPaymentEvent(sql, event, requestHash(event));
        return reply.code(200).send(result);
      },
    );
  });
}
