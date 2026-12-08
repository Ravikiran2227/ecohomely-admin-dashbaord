/**
 * Admin operations module wiring.
 *
 * Mounts only where Firebase is configured, because the guard needs to verify
 * ID tokens. Without it the routes are absent rather than unprotected — an
 * admin API that mounts without a working guard is the exact defect being
 * fixed (S3).
 */

import type { FastifyInstance } from 'fastify';
import { getApps } from 'firebase-admin/app';
import type { Config } from '@eco/config';
import { registerAdminRoutes } from './routes.js';
import { MemoryAdminRepository } from './repository.js';
import { FirestoreAdminRepository } from './firestore-repository.js';
import { makeRequireAdmin } from './guard.js';
import { initFirebase } from '../identity/adapters/firebase.js';

export async function registerAdminModule(
  app: FastifyInstance,
  config: Config,
): Promise<void> {
  const projectId = config.FIREBASE_PROJECT_ID ?? config.GCP_PROJECT_ID;

  if (!projectId) {
    app.log.warn('admin routes NOT mounted — no Firebase project, so tokens cannot be verified');
    return;
  }

  const firebase = getApps()[0] ?? initFirebase({
    projectId,
    ...(config.FIREBASE_SERVICE_ACCOUNT_JSON
      ? { serviceAccountJson: config.FIREBASE_SERVICE_ACCOUNT_JSON }
      : {}),
  });

  // Reads and writes the same collections the dashboard uses, so the API is a
  // drop-in replacement for the legacy routes rather than a parallel world.
  const repo = new FirestoreAdminRepository(firebase);
  app.log.info({ projectId }, 'admin module reading from Firestore');

  await registerAdminRoutes(app, {
    repo,
    requireAdmin: makeRequireAdmin(firebase) as never,
  });
}

export * from './guard.js';
export * from './repository.js';
export * from './firestore-repository.js';
