/**
 * Process entrypoint. plan.md §9: "API cold start < 400 ms".
 *
 * Nothing heavyweight runs at import time — no DI container, no eager adapter
 * construction. Cloud Run charges for cold start on every scale-up, and
 * `partner/firebase.js` already documents what happens when a module does real
 * work at load: it crashes on launch in a Hermes release build.
 */

import { buildApp } from './app.js';
import { loadConfig } from '@eco/config';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await buildApp({ config });

  // Cloud Run sends SIGTERM and allows a grace period. Closing Fastify lets
  // in-flight requests finish instead of being cut off mid-response.
  const shutdown = (signal: string) => {
    app.log.info({ signal }, 'shutting down');
    void app
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        app.log.error({ err: error }, 'error during shutdown');
        process.exit(1);
      });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // A rejection that reaches here is a bug, not a request failure. Log it with
  // the full object and keep serving; crashing on it would turn one bad request
  // into an outage.
  process.on('unhandledRejection', (reason) => {
    app.log.error({ err: reason }, 'unhandled rejection');
  });

  await app.listen({ port: config.PORT, host: '0.0.0.0' });
}

main().catch((error: unknown) => {
  // Startup failures must be loud and fatal — a misconfigured process that
  // starts anyway is how a signature check ends up silently disabled.
  console.error('Failed to start API:', error);
  process.exit(1);
});
