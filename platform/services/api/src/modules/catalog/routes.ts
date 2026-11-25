/**
 * Catalog routes. plan.md §3.4 module 2.
 *
 * Public and cacheable: no personal data, read-heavy, rarely written. These
 * are also the endpoints the apps hit before login (`app_config` and area
 * lists are read on the partner app's ContinueAs screen), so they must work
 * without a bearer token.
 *
 * Every response carries an ETag and Cache-Control (§3.9 L3). A 304 costs the
 * server nothing and the client a round trip it was making anyway.
 */

import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  CatalogListQuerySchema,
  CategoryListResponseSchema,
  ProfessionListResponseSchema,
  ServiceListResponseSchema,
  AreaListResponseSchema,
  CatalogBootstrapResponseSchema,
  ProblemSchema,
} from '@eco/contracts';
import { createHash } from 'node:crypto';
import type { CatalogRepository, ListOpts } from './repository.js';

/** Short stable fingerprint so a client can skip a refetch. */
function versionOf(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('base64url').slice(0, 16);
}

export interface CatalogRouteOptions {
  readonly repo: CatalogRepository;
  /** Seconds. Short, because a price change should not take an hour to appear. */
  readonly cacheSeconds?: number;
}

function toListOpts(q: {
  limit: number;
  // `| undefined` is explicit because the repo compiles with
  // exactOptionalPropertyTypes, where `cursor?: string` and
  // `cursor?: string | undefined` are different types.
  cursor?: string | undefined;
  active?: 'true' | 'false' | undefined;
  categoryId?: string | undefined;
  search?: string | undefined;
}): ListOpts {
  const opts: {
    limit: number; cursor?: string; active?: boolean; categoryId?: string; search?: string;
  } = { limit: q.limit };
  if (q.cursor !== undefined) opts.cursor = q.cursor;
  if (q.active !== undefined) opts.active = q.active === 'true';
  if (q.categoryId !== undefined) opts.categoryId = q.categoryId;
  if (q.search !== undefined) opts.search = q.search;
  return opts;
}

export async function registerCatalogRoutes(
  app: FastifyInstance,
  opts: CatalogRouteOptions,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const { repo } = opts;
  const cacheSeconds = opts.cacheSeconds ?? 60;
  // The ETag and the 304 are added by the onSend hook in http-cache.ts; a
  // route opts in simply by setting this header.
  const cacheControl = `public, max-age=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 4}`;

  typed.route({
    method: 'GET',
    url: '/catalog/categories',
    schema: {
      summary: 'List service categories',
      tags: ['catalog'],
      querystring: CatalogListQuerySchema,
      response: { 200: CategoryListResponseSchema, 400: ProblemSchema },
    },
    handler: async (req, reply) => {
      reply.header('Cache-Control', cacheControl);
      return repo.listCategories(toListOpts(req.query));
    },
  });

  typed.route({
    method: 'GET',
    url: '/catalog/professions',
    schema: {
      summary: 'List professions',
      tags: ['catalog'],
      querystring: CatalogListQuerySchema,
      response: { 200: ProfessionListResponseSchema, 400: ProblemSchema },
    },
    handler: async (req, reply) => {
      reply.header('Cache-Control', cacheControl);
      return repo.listProfessions(toListOpts(req.query));
    },
  });

  typed.route({
    method: 'GET',
    url: '/catalog/services',
    schema: {
      summary: 'List services',
      tags: ['catalog'],
      querystring: CatalogListQuerySchema,
      response: { 200: ServiceListResponseSchema, 400: ProblemSchema },
    },
    handler: async (req, reply) => {
      reply.header('Cache-Control', cacheControl);
      return repo.listServices(toListOpts(req.query));
    },
  });

  typed.route({
    method: 'GET',
    url: '/catalog/areas',
    schema: {
      summary: 'List service areas',
      tags: ['catalog'],
      querystring: CatalogListQuerySchema,
      response: { 200: AreaListResponseSchema, 400: ProblemSchema },
    },
    handler: async (req, reply) => {
      reply.header('Cache-Control', cacheControl);
      return repo.listAreas(toListOpts(req.query));
    },
  });

  /**
   * One call for the whole home screen (§9: "App home screen: 1 network call").
   * The customer app currently makes 7+ Firestore round trips to render home.
   */
  typed.route({
    method: 'GET',
    url: '/catalog/bootstrap',
    schema: {
      summary: 'Everything the home screen needs, in one call',
      tags: ['catalog'],
      response: { 200: CatalogBootstrapResponseSchema },
    },
    handler: async (_req, reply) => {
      reply.header('Cache-Control', cacheControl);
      const big = { limit: 200 } as const;
      // Issued together, not awaited one after the other — they do not depend
      // on each other and serialising them would triple the latency.
      const [categories, professions, areas] = await Promise.all([
        repo.listCategories(big),
        repo.listProfessions(big),
        repo.listAreas({ ...big, active: true }),
      ]);

      const body = {
        data: {
          categories: categories.data,
          professions: professions.data,
          areas: areas.data,
          version: versionOf([categories.data, professions.data, areas.data]),
        },
      };
      return body;
    },
  });
}
