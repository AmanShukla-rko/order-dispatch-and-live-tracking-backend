import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { config } from './config.js';
import { sql } from './db/pool.js';
import { AppError, errorEnvelope } from './lib/errors.js';
import { authRoutes } from './modules/auth/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { opsRoutes } from './modules/ops/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { restaurantRoutes } from './modules/restaurants/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { OrderHub } from './realtime/hub.js';

export interface BuildAppOptions {
  logger?: FastifyServerOptions['logger'];
  hub?: OrderHub;
  startHub?: boolean;
}

export interface BuiltApp {
  app: FastifyInstance;
  hub: OrderHub;
}

interface ValidationIssue {
  instancePath?: string;
  message?: string;
  keyword?: string;
  params?: Record<string, unknown>;
  schemaPath?: string;
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url, 'http://internal');
    for (const key of ['token', 'access_token']) {
      if (parsed.searchParams.has(key)) parsed.searchParams.set(key, '[REDACTED]');
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url.split('?')[0] ?? '';
  }
}

function defaultLogger(): FastifyServerOptions['logger'] {
  if (config.logLevel === 'silent') return false;
  return {
    level: config.logLevel,
    redact: {
      paths: ['req.headers.authorization', 'req.headers["x-signature"]', '*.password', '*.token', '*.refresh_token'],
      censor: '[REDACTED]',
    },
    serializers: {
      req(request: {
        method?: string;
        url?: string;
        host?: string;
        ip?: string;
        socket?: { remotePort?: number };
      }) {
        return {
          method: request.method,
          url: redactUrl(request.url ?? ''),
          host: request.host,
          remoteAddress: request.ip,
          remotePort: request.socket?.remotePort,
        };
      },
    },
  };
}

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const app = Fastify({
    logger: options.logger === undefined ? defaultLogger() : options.logger,
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    genReqId: () => crypto.randomUUID(),
  });

  const log = (message: string, error?: unknown) => app.log.warn({ err: error }, message);
  const hub = options.hub ?? new OrderHub(config.databaseUrl, sql, log);
  if (!options.hub && options.startHub !== false) await hub.start();
  app.decorate('orderHub', hub);

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('permissions-policy', 'geolocation=(), camera=(), microphone=()');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-origin');
    if (config.nodeEnv === 'production') {
      reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
  });

  const allowedOrigins = config.corsOrigins;
  const originOption =
    allowedOrigins === true
      ? true
      : (origin: string | undefined, callback: (error: Error | null, allow: boolean) => void) => {
          callback(null, !origin || allowedOrigins.includes(origin));
        };

  await app.register(cors, {
    origin: originOption,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature', 'Last-Event-ID'],
    exposedHeaders: ['idempotent-replayed', 'retry-after'],
    maxAge: 600,
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live API',
        version: '1.0.0',
        description:
          'Food delivery backend: ordering, signed payment webhooks, dispatch offers, rider location tracking with SSE + ETA, and a grounded support agent. Amounts are integers in minor units (paise). Times are ISO-8601 UTC.',
      },
      servers: [{ url: '/', description: 'Current host' }],
      tags: [
        { name: 'Auth', description: 'Registration, login and account endpoints' },
        { name: 'Restaurants', description: 'Restaurant discovery and menus' },
        { name: 'Orders', description: 'Order creation, status changes and detail' },
        { name: 'Tracking', description: 'Server-Sent Events order tracking' },
        { name: 'Riders', description: 'Rider location pings and delivery offers' },
        { name: 'Payments', description: 'Signed payment provider webhook' },
        { name: 'Support', description: 'Grounded support agent' },
        { name: 'Ops', description: 'Delay classification, surge and invariant audit' },
        { name: 'Eval', description: 'Test fixture hook, disabled outside non-production environments' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          sseTokenQuery: {
            type: 'apiKey',
            in: 'query',
            name: 'token',
            description: 'Browser EventSource cannot set headers; pass the same JWT as ?token=',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: { docExpansion: 'list', deepLinking: true, tryItOutEnabled: true },
    staticCSP: true,
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      if (error.headers) {
        for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
      }
      return reply.code(error.statusCode).send(errorEnvelope(error.code, error.message, request.id, error.details));
    }

    const maybe = error as {
      validation?: ValidationIssue[];
      statusCode?: number;
      code?: string;
      message?: string;
      validationContext?: string;
    };

    if (maybe.validation?.length) {
      const details = maybe.validation.map((issue) => ({
        path: issue.instancePath || maybe.validationContext || '',
        message: issue.message ?? 'is invalid',
        keyword: issue.keyword,
        params: issue.params,
      }));
      return reply.code(400).send(errorEnvelope('VALIDATION_ERROR', 'Request validation failed', request.id, details));
    }

    if (maybe.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || maybe.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.code(400).send(errorEnvelope('INVALID_JSON', maybe.message ?? 'Request body must be valid JSON', request.id));
    }
    if (maybe.statusCode && maybe.statusCode >= 400 && maybe.statusCode < 500) {
      return reply
        .code(maybe.statusCode)
        .send(errorEnvelope(maybe.code ?? 'REQUEST_ERROR', maybe.message ?? 'Request failed', request.id));
    }

    request.log.error({ err: error }, 'unhandled request error');
    return reply.code(500).send(errorEnvelope('INTERNAL_ERROR', 'Something went wrong on our side', request.id));
  });

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send(errorEnvelope('NOT_FOUND', `Route ${request.method} ${request.url.split('?')[0]} was not found`, request.id));
  });

  app.get('/', { schema: { hide: true } }, async (_request, reply) => reply.redirect('/docs'));

  app.get(
    '/healthz',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Liveness and database readiness',
        description: 'Returns 200 when the process can reach PostgreSQL; 503 otherwise.',
      },
    },
    async (_request, reply) => {
      try {
        await sql`SELECT 1`;
        return {
          status: 'ok',
          db: 'up',
          uptime_seconds: Math.round(process.uptime()),
          timestamp: new Date().toISOString(),
        };
      } catch {
        return reply.code(503).send({
          status: 'unavailable',
          db: 'down',
          timestamp: new Date().toISOString(),
        });
      }
    },
  );

  app.get('/api/health', { schema: { hide: true } }, async () => ({ ok: true }));

  await app.register(authRoutes);
  await app.register(restaurantRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(opsRoutes);
  await app.register(evalRoutes);
  orderRoutes(app, hub);
  await app.register(riderRoutes);

  app.addHook('onClose', async () => {
    if (!options.hub || options.startHub) await hub.stop();
  });

  return { app, hub };
}
