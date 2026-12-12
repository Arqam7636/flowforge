import 'reflect-metadata';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit from '@fastify/rate-limit';
import { buildOpenApi } from '@flowforge/contracts';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Logger } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Writable } from 'node:stream';
import { AppModule } from './app.module.js';
import type { AppConfig } from './config/config.js';
import { DatabaseService } from './db/database.service.js';
import { MetricsService } from './observability/metrics.service.js';
import { RedisService } from './redis/redis.service.js';

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;
export const DEFAULT_BODY_LIMIT = 1024 * 1024;

/** Accept a well-formed caller-supplied X-Request-Id, otherwise mint one; logs and responses share it. */
function genReqId(raw: IncomingMessage): string {
  const header = raw.headers['x-request-id'];
  const id = typeof header === 'string' && REQUEST_ID.test(header) ? header : randomUUID();
  raw.headers['x-request-id'] = id;
  return id;
}

export async function createApp(
  config: AppConfig,
  options: { logDestination?: Writable } = {},
): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    bodyLimit: DEFAULT_BODY_LIMIT,
    trustProxy: config.TRUST_PROXY,
    requestIdHeader: false,
    genReqId,
    logger: false,
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 200 },
  });
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule.forRoot(config, options.logDestination),
    adapter,
    {
      bufferLogs: true,
      abortOnError: false,
      // We install our own JSON parser below (raw body for webhooks).
      bodyParser: false,
    },
  );
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  app.setGlobalPrefix('api/v1');
  if (config.corsOrigins.length > 0) {
    app.enableCors({ origin: config.corsOrigins, credentials: true, maxAge: 600 });
  }

  const fastify = app.getHttpAdapter().getInstance() as unknown as FastifyInstance;
  const redis = app.get(RedisService);
  const database = app.get(DatabaseService);
  const metrics = app.get(MetricsService);

  await app.register(fastifyCookie);
  await app.register(fastifyHelmet, {
    // JSON API: nothing here should ever be rendered as a document or framed.
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    hsts: config.production ? { maxAge: 31536000, includeSubDomains: true } : false,
  });
  await app.register(fastifyRateLimit, {
    global: true,
    max: config.RATE_LIMIT_GLOBAL_PER_MINUTE,
    timeWindow: 60_000,
    redis: redis.client,
    nameSpace: 'ff:rl:global:',
    skipOnError: true,
    allowList: (req: FastifyRequest) => req.url === '/healthz' || req.url === '/readyz',
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      retryAfterSeconds: Math.ceil(ctx.ttl / 1000),
      message: 'rate limited',
    }),
  });

  // Webhook signatures cover the exact request bytes, so the ingress route keeps the raw buffer
  // and parses JSON itself after verification. Every other route uses Fastify's hardened parser
  // (prototype-poisoning protection).
  const defaultJson = fastify.getDefaultJsonParser('error', 'error');
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    const buf = body as Buffer;
    if (req.url.startsWith('/api/v1/hooks/')) {
      req.rawBody = buf;
      done(null, undefined);
      return;
    }
    if (buf.length === 0) {
      done(null, undefined);
      return;
    }
    defaultJson(req, buf.toString('utf8'), done);
  });

  fastify.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', String(req.id));
    void reply.header('x-flowforge-mode', config.demo ? 'demo' : 'standard');
    void reply.header('cache-control', reply.getHeader('cache-control') ?? 'no-store');
  });
  fastify.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (route === '/healthz' || route === '/readyz') return;
    const labels = {
      method: req.method,
      route,
      status_class: `${Math.floor(reply.statusCode / 100)}xx`,
    };
    metrics.httpRequests.inc(labels);
    metrics.httpDuration.observe(labels, reply.elapsedTime / 1000);
    if (reply.statusCode >= 500) metrics.httpErrors.inc({ method: req.method, route });
  });

  fastify.get('/healthz', async () => ({ status: 'ok' }));
  fastify.get('/readyz', async (_req, reply) => {
    const checks = await Promise.allSettled([database.ping(), redis.ping()]);
    const [db, cache] = checks.map((c) => (c.status === 'fulfilled' ? 'ok' : 'unavailable'));
    const ready = db === 'ok' && cache === 'ok';
    return reply
      .status(ready ? 200 : 503)
      .send({ status: ready ? 'ready' : 'not-ready', checks: { database: db, redis: cache } });
  });
  const openapi = buildOpenApi(process.env.npm_package_version ?? '1.0.0');
  fastify.get('/api/v1/openapi.json', async () => openapi);

  await app.init();
  return app;
}
