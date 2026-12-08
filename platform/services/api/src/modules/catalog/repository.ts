/**
 * Catalog repository — a port, with a Firestore adapter.
 *
 * plan.md §3.5 makes Postgres the system of record "phased in from Phase 3".
 * Until then the data lives in Firestore, so this reads from there. Because it
 * sits behind an interface, swapping to Postgres later changes this file and
 * nothing above it.
 *
 * The alias problem (access-matrix.md F7) is handled HERE and nowhere else.
 * Categories live under more than one collection name, and the dashboard's
 * COLLECTION_ALIASES map proves it. Leaking that into route handlers would
 * spread the mess; containing it here is what eventually lets the canonical
 * naming migration (§3.5) delete it in one place.
 */

import type { Area, Category, Profession, Service } from '@eco/contracts';

export interface CatalogRepository {
  listCategories(opts: ListOpts): Promise<Page<Category>>;
  listProfessions(opts: ListOpts): Promise<Page<Profession>>;
  listServices(opts: ListOpts): Promise<Page<Service>>;
  listAreas(opts: ListOpts): Promise<Page<Area>>;
}

export interface ListOpts {
  readonly limit: number;
  readonly cursor?: string;
  readonly active?: boolean;
  readonly categoryId?: string;
  readonly search?: string;
}

export interface Page<T> {
  readonly data: T[];
  readonly page: { nextCursor: string | null; hasMore: boolean };
}

/** Collection names that may hold each entity, in priority order (F7). */
export const CATALOG_ALIASES = {
  categories: ['categories', 'serviceCategories', 'Categories'],
  professions: ['professions'],
  services: ['services', 'Services'],
  areas: ['areaNames', 'areanames'],
} as const;

/** Money arrives from Firestore as rupees, floats, or strings. Normalise once. */
export function toPaise(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else {
    // Strip currency symbols and separators. If nothing numeric remains,
    // Number('') is 0 — which would silently price a service at zero rather
    // than reporting it as unknown.
    const cleaned = String(value).replace(/[^\d.-]/g, '');
    if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
    n = Number(cleaned);
  }
  if (!Number.isFinite(n)) return null;
  // Legacy documents store rupees. Rounding here, once, is better than every
  // caller doing float arithmetic on money.
  return Math.round(n * 100);
}

export function toBool(value: unknown, fallback = true): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return !['false', '0', 'no', 'inactive'].includes(value.toLowerCase());
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

export function toInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? fallback : String(value);
}

export function strOrNull(value: unknown): string | null {
  const s = str(value, '');
  return s.length > 0 ? s : null;
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 140);
}
