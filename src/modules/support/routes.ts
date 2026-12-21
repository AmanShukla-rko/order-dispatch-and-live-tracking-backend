import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql } from '../../db/pool.js';
import { errorResponses } from '../../lib/errors.js';
import { authenticate, requireRole } from '../../lib/auth.js';
import { enforceRateLimit } from '../../lib/rate-limit.js';
import { runSupportAgent } from './agent.js';

const AskBody = Type.Object(
  {
    question: Type.String({
      minLength: 1,
      maxLength: 1000,
      description: 'Natural-language question such as "where is my order?" or "why is it late?"',
    }),
    order_id: Type.Optional(Type.String({ description: 'Order to inspect. If omitted, the latest active order is used for customers.' })),
  },
  { additionalProperties: true },
);

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['Support'],
        summary: 'Ask the support agent about an order',
        description:
          'A deterministic, tool-calling support agent. It routes "where is my order?" and "why is it late?" questions, calls order/payment/rider/ETA/timeline tools, and builds the answer only from those results. The response includes the exact order status, the facts used, the delay classification, and the tool names that were called. Customers can only inspect their own orders.',
        security: [{ bearerAuth: [] }],
        body: AskBody,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const user = await authenticate(request);
      requireRole(user, 'customer', 'admin');
      enforceRateLimit(reply, `support:ask:${user.userId}`, 120, 60_000);
      const body = request.body as { question: string; order_id?: string };
      const question = body.question.trim();
      if (!question) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'question must not be empty',
            request_id: request.id,
          },
        });
      }
      return runSupportAgent(sql, user, question, body.order_id);
    },
  );
}
