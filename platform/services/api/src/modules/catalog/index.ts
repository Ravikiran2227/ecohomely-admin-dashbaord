/**
 * Catalog module wiring.
 *
 * Phase 2 reality: the Firestore adapter is not written yet, so the module
 * runs on the in-memory repository with a small synthetic seed. Unlike
 * identity, that is harmless here — catalog holds no personal data and no
 * money, and an empty catalogue is visibly empty rather than silently wrong.
 */

import type { FastifyInstance } from 'fastify';
import type { Config } from '@eco/config';
import { getApps } from 'firebase-admin/app';
import { registerCatalogRoutes } from './routes.js';
import { MemoryCatalogRepository } from './memory-repository.js';
import { FirestoreCatalogRepository } from './firestore-repository.js';
import { initFirebase } from '../identity/adapters/firebase.js';
import type { CatalogRepository } from './repository.js';

export async function registerCatalogModule(
  app: FastifyInstance,
  config: Config,
): Promise<void> {
  const projectId = config.FIREBASE_PROJECT_ID ?? config.GCP_PROJECT_ID;
  let repo: CatalogRepository;

  if (projectId) {
    // Read-only. This adapter issues queries and never writes, so mounting it
    // cannot change anything the live apps depend on.
    const app0 = getApps()[0] ?? initFirebase({
      projectId,
      ...(config.FIREBASE_SERVICE_ACCOUNT_JSON
        ? { serviceAccountJson: config.FIREBASE_SERVICE_ACCOUNT_JSON }
        : {}),
    });
    repo = new FirestoreCatalogRepository(app0);
    app.log.info({ projectId }, 'catalog reading from Firestore');
  } else {
    repo = new MemoryCatalogRepository(SEED);
    app.log.warn('catalog running on an in-memory seed — no Firebase project configured');
  }

  await registerCatalogRoutes(app, { repo, cacheSeconds: config.isProd ? 300 : 30 });
}

const SEED = {
  categories: [
    { id: 'cat_cleaning', name: 'Cleaning', slug: 'cleaning', description: null, imageUrl: null, active: true, sortOrder: 1 },
    { id: 'cat_plumbing', name: 'Plumbing', slug: 'plumbing', description: null, imageUrl: null, active: true, sortOrder: 2 },
  ],
  professions: [
    { id: 'prof_cleaner', name: 'Cleaner', categoryId: 'cat_cleaning', active: true, sortOrder: 1 },
  ],
  services: [
    { id: 'svc_deep_clean', name: 'Deep Clean', professionId: 'prof_cleaner', categoryId: 'cat_cleaning', basePrice: 129900, visitCharge: 9900, active: true },
  ],
  areas: [
    { id: 'area_mvp', name: 'MVP Colony', city: 'Visakhapatnam', active: true },
  ],
};

export * from './repository.js';
export * from './memory-repository.js';
export * from './firestore-repository.js';
