/**
 * Catalog module tests. plan.md §6: every endpoint gets at least a happy path.
 *
 * These assert the contract properties that matter for the apps — cursor
 * pagination, ETag revalidation, money as integer paise, and the bootstrap
 * call that replaces the home screen's 7+ Firestore round trips.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { installErrorHandling } from '../../errors.js';
import { installHttpCache } from '../../http-cache.js';
import { registerCatalogRoutes } from './routes.js';
import { MemoryCatalogRepository } from './memory-repository.js';
import { toPaise, slugify, toBool, toInt } from './repository.js';
import { __mappers } from './firestore-repository.js';
import { makeCategory } from '@eco/testing';

let app: FastifyInstance;

const categories = Array.from({ length: 7 }, (_, i) =>
  makeCategory({ id: `cat_${String(i + 1).padStart(2, '0')}`, active: i !== 6 }),
).map((c) => ({
  id: c.id, name: c.name, slug: c.slug, description: null, imageUrl: null,
  active: c.active, sortOrder: c.sortOrder,
}));

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // The SAME error handling production uses - a harness with its own would
  // prove nothing about the real behaviour.
  installErrorHandling(app);
  installHttpCache(app);

  const repo = new MemoryCatalogRepository({
    categories,
    professions: [
      { id: 'prof_1', name: 'Plumber', categoryId: 'cat_01', active: true, sortOrder: 1 },
      { id: 'prof_2', name: 'Cleaner', categoryId: 'cat_02', active: true, sortOrder: 2 },
    ],
    services: [
      { id: 'svc_1', name: 'Deep Clean', professionId: 'prof_2', categoryId: 'cat_02', basePrice: 129900, visitCharge: 9900, active: true },
    ],
    areas: [
      { id: 'area_1', name: 'MVP Colony', city: 'Visakhapatnam', active: true },
      { id: 'area_2', name: 'Gajuwaka', city: 'Visakhapatnam', active: false },
    ],
  });

  await app.register(async (i) => { await registerCatalogRoutes(i, { repo, cacheSeconds: 30 }); },
    { prefix: '/v1' });
  await app.ready();
});

afterAll(async () => { await app.close(); });

describe('GET /v1/catalog/categories', () => {
  it('returns a page with cursor info', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/catalog/categories?limit=3' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(3);
    expect(body.page.hasMore).toBe(true);
    expect(body.page.nextCursor).toBe('cat_03');
  });

  it('pages forward with the cursor, no overlap and no gap', async () => {
    const first = (await app.inject({ url: '/v1/catalog/categories?limit=3' })).json();
    const second = (await app.inject({
      url: `/v1/catalog/categories?limit=3&cursor=${first.page.nextCursor}`,
    })).json();

    const firstIds = first.data.map((c: { id: string }) => c.id);
    const secondIds = second.data.map((c: { id: string }) => c.id);
    expect(secondIds).toEqual(['cat_04', 'cat_05', 'cat_06']);
    expect(firstIds.some((id: string) => secondIds.includes(id))).toBe(false);
  });

  it('reports the last page honestly', async () => {
    const res = await app.inject({ url: '/v1/catalog/categories?limit=100' });
    const body = res.json();
    expect(body.data).toHaveLength(7);
    expect(body.page.hasMore).toBe(false);
    expect(body.page.nextCursor).toBeNull();
  });

  it('filters by active', async () => {
    const res = await app.inject({ url: '/v1/catalog/categories?limit=100&active=true' });
    expect(res.json().data).toHaveLength(6);
  });

  it('rejects an over-large limit rather than silently truncating', async () => {
    const res = await app.inject({ url: '/v1/catalog/categories?limit=5000' });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an unknown query parameter', async () => {
    // §3.7: unknown keys are rejected, not stripped.
    const res = await app.inject({ url: '/v1/catalog/categories?limit=3&sneaky=1' });
    expect(res.statusCode).toBe(400);
  });
});

describe('ETag revalidation', () => {
  it('returns 304 when the client already has the current copy', async () => {
    const first = await app.inject({ url: '/v1/catalog/categories?limit=3' });
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\//);

    const second = await app.inject({
      url: '/v1/catalog/categories?limit=3',
      headers: { 'if-none-match': etag },
    });
    expect(second.statusCode).toBe(304);
    expect(second.body).toBe('');
  });

  it('sets a cache-control header with stale-while-revalidate', async () => {
    const res = await app.inject({ url: '/v1/catalog/areas' });
    expect(res.headers['cache-control']).toContain('max-age=30');
    expect(res.headers['cache-control']).toContain('stale-while-revalidate');
  });
});

describe('GET /v1/catalog/bootstrap', () => {
  it('returns the whole home screen in one call', async () => {
    const res = await app.inject({ url: '/v1/catalog/bootstrap' });
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.categories.length).toBe(7);
    expect(data.professions.length).toBe(2);
    // Only active areas — an inactive one must not reach the app.
    expect(data.areas.map((a: { id: string }) => a.id)).toEqual(['area_1']);
    expect(typeof data.version).toBe('string');
  });
});

describe('money is integer paise, never a float', () => {
  it('serves prices in paise', async () => {
    const res = await app.inject({ url: '/v1/catalog/services' });
    const svc = res.json().data[0];
    expect(svc.basePrice).toBe(129900);
    expect(Number.isInteger(svc.basePrice)).toBe(true);
  });

  it('toPaise converts rupees without float drift', () => {
    expect(toPaise(1299)).toBe(129900);
    expect(toPaise('₹1,299')).toBe(129900);
    expect(toPaise(0.1)).toBe(10);
    expect(toPaise(null)).toBeNull();
    expect(toPaise('')).toBeNull();
    expect(toPaise('not a price')).toBeNull();
  });
});

describe('legacy value coercion', () => {
  it('treats the string flags the old data uses', () => {
    expect(toBool('false')).toBe(false);
    expect(toBool('inactive')).toBe(false);
    expect(toBool('yes')).toBe(true);
    expect(toBool(undefined, true)).toBe(true);
  });

  it('coerces sort order safely', () => {
    expect(toInt('3')).toBe(3);
    expect(toInt('abc', 9)).toBe(9);
  });

  it('slugifies names', () => {
    expect(slugify('Deep Clean & Sanitise')).toBe('deep-clean-sanitise');
  });
});

describe('Firestore mappers — legacy data is inconsistent', () => {
  // Production documents are not uniform: `active` is sometimes a boolean,
  // sometimes "false", sometimes 0; price is sometimes "₹1,299". Every one of
  // these shapes exists in the data the adapter will read.
  it('reads a name from whichever field holds it', () => {
    expect(__mappers.toCategory({ id: 'c1', data: { title: 'Plumbing' } }).name).toBe('Plumbing');
    expect(__mappers.toProfession({ id: 'p1', data: { profession: 'Electrician' } }).name).toBe('Electrician');
    expect(__mappers.toArea({ id: 'a1', data: { areaName: 'Gajuwaka' } }).name).toBe('Gajuwaka');
  });

  it('derives a slug when none is stored', () => {
    expect(__mappers.toCategory({ id: 'c1', data: { name: 'Deep Clean & Sanitise' } }).slug)
      .toBe('deep-clean-sanitise');
  });

  it('treats the string and numeric active flags correctly', () => {
    expect(__mappers.toCategory({ id: 'c', data: { name: 'x', active: 'false' } }).active).toBe(false);
    expect(__mappers.toCategory({ id: 'c', data: { name: 'x', isActive: 0 } }).active).toBe(false);
    // Absent means active — a legacy document with no flag is live today, and
    // defaulting it to inactive would hide real services from the apps.
    expect(__mappers.toCategory({ id: 'c', data: { name: 'x' } }).active).toBe(true);
  });

  it('converts formatted prices to paise and unknown ones to null', () => {
    expect(__mappers.toService({ id: 's', data: { name: 'x', price: '₹1,299' } }).basePrice).toBe(129900);
    expect(__mappers.toService({ id: 's', data: { name: 'x' } }).basePrice).toBeNull();
    // Not zero. A missing price must not read as free.
    expect(__mappers.toService({ id: 's', data: { name: 'x', price: 'TBD' } }).basePrice).toBeNull();
  });

  it('never invents an id', () => {
    expect(__mappers.toCategory({ id: 'real-doc-id', data: {} }).id).toBe('real-doc-id');
  });
});

describe('malformed documents must not break the endpoint', () => {
  // A profession with no recognisable name 500'd the whole list on dev.
  // One bad document must never blank the catalogue for every user.
  it('maps a nameless document to an empty name, which is then filtered out', () => {
    expect(__mappers.toProfession({ id: 'p', data: {} }).name).toBe('');
  });
});
