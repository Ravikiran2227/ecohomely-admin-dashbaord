/**
 * Health and readiness. plan.md §12 Phase 1 exit criterion.
 *
 * /v1/health   — liveness. Cheap, no dependencies. Cloud Run restarts on fail.
 * /v1/ready    — readiness. Probes dependencies. Cloud Run withholds traffic.
 *
 * They are separate on purpose: if Redis is down the process is alive and must
 * not be restarted (restarting fixes nothing and loses warm state), but it
 * should stop receiving traffic.
 */

import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { Redis } from 'ioredis';
import {
  HealthResponseSchema,
  ReadinessResponseSchema,
  ProblemSchema,
} from '@eco/contracts';
import type { Config } from '@eco/config';

const startedAt = Date.now();

export interface HealthRouteOptions {
  readonly config: Config;
}

type CheckStatus = 'up' | 'down' | 'degraded' | 'skipped';

interface DependencyCheck {
  name: string;
  status: CheckStatus;
  latencyMs?: number;
  detail?: string;
}

/**
 * Probe Redis with a PING.
 *
 * A readiness probe must have its own timeout. Without one, a hung dependency
 * makes the probe hang, the platform reports the instance unhealthy, and the
 * restart loop that follows is worse than the original fault.
 */
async function probeRedis(url: string, timeoutMs = 2000): Promise<DependencyCheck> {
  const startedMs = Date.now();
  const client = new Redis(url, {
    connectTimeout: timeoutMs,
    commandTimeout: timeoutMs,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    // The probe must never emit its own unhandled error event.
    retryStrategy: () => null,
  });

  try {
    await client.connect();
    const reply = await client.ping();
    const latencyMs = Date.now() - startedMs;
    return reply === 'PONG'
      ? { name: 'redis', status: 'up', latencyMs }
      : { name: 'redis', status: 'degraded', latencyMs, detail: `unexpected reply: ${reply}` };
  } catch (error) {
    return {
      name: 'redis',
      status: 'down',
      latencyMs: Date.now() - startedMs,
      // The URL can carry a password, so only the error type is reported.
      detail: error instanceof Error ? error.name : 'connection failed',
    };
  } finally {
    client.disconnect();
  }
}

export async function registerHealthRoutes(
  app: FastifyInstance,
  opts: HealthRouteOptions,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const { config } = opts;

  typed.route({
    method: 'GET',
    url: '/health',
    // Liveness must never be rate limited: throttling it makes the platform
    // conclude the instance is dead and restart a healthy process.
    config: { rateLimit: false },
    schema: {
      summary: 'Liveness probe',
      tags: ['platform'],
      response: { 200: HealthResponseSchema },
    },
    handler: async () => ({
      status: 'ok' as const,
      version: config.SERVICE_VERSION,
      env: config.APP_ENV,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    }),
  });

  typed.route({
    method: 'GET',
    url: '/ready',
    config: { rateLimit: false },
    schema: {
      summary: 'Readiness probe',
      tags: ['platform'],
      response: { 200: ReadinessResponseSchema, 503: ProblemSchema },
    },
    handler: async (_req, reply) => {
      const checks: DependencyCheck[] = [];

      // A dependency that was never probed is reported as `skipped`, never as
      // `up`. Claiming health you did not verify is worse than no check.
      checks.push({
        name: 'postgres',
        status: 'skipped',
        detail: config.DATABASE_URL ? 'configured, probe not implemented' : 'not configured (Phase 3)',
      });

      if (config.REDIS_URL) {
        checks.push(await probeRedis(config.REDIS_URL));
      } else {
        checks.push({ name: 'redis', status: 'skipped', detail: 'not configured' });
      }

      const anyDown = checks.some((check) => check.status === 'down');
      const body = { status: anyDown ? ('not_ready' as const) : ('ready' as const), checks };
      return reply.status(anyDown ? 503 : 200).send(body);
    },
  });
}
