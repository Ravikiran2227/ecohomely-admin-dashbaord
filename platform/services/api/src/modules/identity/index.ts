/**
 * Identity module wiring.
 *
 * Adapter selection lives in ./adapters/index.ts, which refuses to substitute a
 * fake outside local development. This file just wires the result to routes.
 */

import type { FastifyInstance } from 'fastify';
import type { Config } from '@eco/config';
import { IdentityService } from './service.js';
import { registerIdentityRoutes } from './routes.js';
import { buildIdentityDeps, identityAvailability } from './adapters/index.js';

export async function registerIdentityModule(
  app: FastifyInstance,
  config: Config,
): Promise<void> {
  const availability = identityAvailability(config);

  if (!availability.canRun) {
    // Not an error: the API is perfectly useful without auth routes while the
    // adapters are being provisioned, and /v1/health is Phase 1's exit
    // criterion. What must never happen is auth routes backed by fakes.
    app.log.warn(
      { missing: availability.missing },
      'identity routes NOT mounted — required adapters are not configured. ' +
        'Auth endpoints will return 404 until they are.',
    );
    return;
  }

  const built = buildIdentityDeps(config, app.log);
  const service = new IdentityService(built.deps);

  if (built.usingFakes.length > 0) {
    app.log.warn(
      { fakes: built.usingFakes },
      'identity running on IN-MEMORY FAKES — state is lost on restart and no SMS is sent',
    );
  }

  if (built.fakeSms) {
    // Local only — buildIdentityDeps only yields a FakeSms when isLocal.
    // Lets a developer finish a login without an SMS provider.
    app.get('/auth/dev/last-otp', async () => ({
      data: { code: built.fakeSms?.lastCode() ?? null },
    }));
  }

  // Close Redis cleanly on shutdown rather than leaving sockets to time out.
  app.addHook('onClose', async () => {
    await built.dispose();
  });

  await registerIdentityRoutes(app, { identity: service, tokens: built.tokens });
}

export * from './service.js';
export * from './tokens.js';
export * from './ports.js';
