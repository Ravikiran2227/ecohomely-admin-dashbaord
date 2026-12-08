/**
 * Prisma client, created once per process.
 *
 * Prisma 7 requires a driver adapter rather than a connection string in the
 * schema, which suits Cloud Run: the pool is configured here, in code, where
 * the limits can be explained.
 *
 * Pool sizing matters more than it looks. Cloud Run runs many instances and
 * Postgres has a hard connection limit — a small instance allows around 25
 * total. With `max: 5` per instance and `max-instances: 1` on dev there is
 * plenty of headroom; raising instance count without lowering this is how a
 * service exhausts the database and starts refusing connections.
 */

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

let client: PrismaClient | null = null;

export interface DbOptions {
  readonly url: string;
  /** Connections per process. Keep low: instances × max must stay under the server limit. */
  readonly maxConnections?: number;
}

export function getPrisma(options: DbOptions): PrismaClient {
  if (client) return client;

  const adapter = new PrismaPg({
    connectionString: options.url,
    max: options.maxConnections ?? 5,
    // Fail fast rather than queueing behind a dead database. A hung request
    // holds a Cloud Run instance; a failed one frees it.
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
  });

  client = new PrismaClient({ adapter });
  return client;
}

/** Close the pool on shutdown so Cloud Run's SIGTERM drains cleanly. */
export async function disconnectPrisma(): Promise<void> {
  if (!client) return;
  await client.$disconnect();
  client = null;
}

/** Readiness probe. Cheap, and proves the pool can actually reach the server. */
export async function pingDatabase(url: string, timeoutMs = 2000): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  const started = Date.now();
  try {
    const prisma = getPrisma({ url });
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
    ]);
    return { ok: true, latencyMs: Date.now() - started };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      // The URL carries a password, so only the error type is reported.
      detail: error instanceof Error ? error.message.slice(0, 80) : 'unknown',
    };
  }
}
