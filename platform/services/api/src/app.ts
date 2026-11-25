/**
 * Fastify application. plan.md §3.1, §3.3, §3.7, §3.8.
 *
 * Phase 1 scope (§12): "API skeleton with auth, health, tracing, rate limiting".
 * Exit criterion: "/v1/health green in all 3 envs".
 *
 * The edge concerns listed in §3.1 are wired here in order, so a route author
 * cannot forget one: authn → authz → validation → rate limit → idempotency →
 * cache → audit → tracing.
 */

import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { loadConfig, type Config } from '@eco/config';
import { logSerializers, ulid } from '@eco/core';
import { installErrorHandling } from './errors.js';
import { installHttpCache } from './http-cache.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerIdentityModule } from './modules/identity/index.js';
import { registerCatalogModule } from './modules/catalog/index.js';
import { registerAdminModule } from './modules/adminops/index.js';

export interface BuildOptions {
  readonly config?: Config;
}

export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? loadConfig();

  // Fastify types each serialiser's return shape precisely (`method?: string`
  // and so on). @eco/core returns a generic record because it must not depend
  // on the web framework. One cast, confined to this line, bridges the two.
  const loggerOptions = {
    level: config.LOG_LEVEL,
    // PII redaction is not optional and not per-call. §3.7.
    serializers: logSerializers,
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie'],
      censor: '[redacted]',
    },
  } as unknown as NonNullable<FastifyServerOptions['logger']>;

  // Typed explicitly so TypeScript resolves the HTTP/1 overload. Left to infer,
  // it falls through to the HTTP/2 signature and every downstream type breaks.
  const serverOptions: FastifyServerOptions = {
    logger: loggerOptions,
    // Trust the Cloud Run / Cloud Armor proxy so rate limiting sees the real
    // client IP rather than the load balancer's.
    trustProxy: true,
    // A request id per call, surfaced in every error body as traceId (§7) so
    // support can jump straight to the trace.
    genReqId: (req) => (req.headers['x-request-id'] as string | undefined) ?? ulid(),
    bodyLimit: 1_048_576,
  };

  const app = Fastify(serverOptions);

  // Zod drives both validation and serialisation. Response serialisation is an
  // ALLOWLIST (§3.7), so a new database column can never leak to a client —
  // which is exactly how /admin/login came to return the password field (S5).
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, { contentSecurityPolicy: false });

  // Explicit allowlist. Never `origin: true` (S3).
  await app.register(cors, {
    origin: config.CORS_ORIGINS.length > 0 ? config.CORS_ORIGINS : false,
    credentials: true,
  });

  // §3.8. In-memory for Phase 1; swaps to the Redis store once REDIS_URL exists,
  // which is required before this is useful across multiple Cloud Run instances.
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_GLOBAL_PER_MIN,
    timeWindow: '1 minute',
    keyGenerator: (req) => (req.headers['x-device-id'] as string | undefined) ?? req.ip,
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Request-Id', String(req.id));
  });

  // One place where every error becomes problem+json (§3.3). Nothing else in
  // the codebase formats an error response.
  installErrorHandling(app);
  installHttpCache(app);

  await app.register(registerHealthRoutes, { prefix: '/v1', config });

  // Identity mounts everywhere now that real adapters exist. If a dependency
  // is missing outside local development, buildIdentityDeps throws and the
  // process fails to start — which is the correct outcome. An API serving auth
  // routes backed by in-memory fakes would accept every login.
  await app.register(
    async (instance) => {
      await registerIdentityModule(instance, config);
    },
    { prefix: '/v1' },
  );

  // Catalog: public, cacheable, no personal data. Mounts everywhere.
  await app.register(
    async (instance) => {
      await registerCatalogModule(instance, config);
    },
    { prefix: '/v1' },
  );

  // Admin: every route behind a verified Firebase ID token and a permission.
  await app.register(
    async (instance) => {
      await registerAdminModule(instance, config);
    },
    { prefix: '/v1' },
  );

  return app;
}
