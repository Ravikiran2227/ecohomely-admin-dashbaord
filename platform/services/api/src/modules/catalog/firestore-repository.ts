/**
 * Firestore catalog repository.
 *
 * READ-ONLY. This adapter never writes, so mounting it cannot affect the live
 * apps in any way — it issues the same kind of query the dashboard already
 * makes, and nothing else.
 *
 * It handles the alias problem (access-matrix.md F7) and the legacy value
 * shapes here, so nothing above this layer has to know that categories live
 * under three different collection names and that prices are sometimes
 * strings with a rupee sign in them.
 */

import { getFirestore, type Firestore, type Query } from 'firebase-admin/firestore';
import type { App } from 'firebase-admin/app';
import type { Area, Category, Profession, Service } from '@eco/contracts';
import {
  CATALOG_ALIASES,
  slugify,
  str,
  strOrNull,
  toBool,
  toInt,
  toPaise,
  type CatalogRepository,
  type ListOpts,
  type Page,
} from './repository.js';

type Row = Record<string, unknown>;

export class FirestoreCatalogRepository implements CatalogRepository {
  private readonly db: Firestore;

  constructor(app: App) {
    this.db = getFirestore(app);
  }

  async listCategories(opts: ListOpts): Promise<Page<Category>> {
    const rows = await this.readAliases(CATALOG_ALIASES.categories);
    return this.page(usable(rows.map(toCategory)), opts, (c) => c.name);
  }

  async listProfessions(opts: ListOpts): Promise<Page<Profession>> {
    const rows = await this.readAliases(CATALOG_ALIASES.professions);
    return this.page(usable(rows.map(toProfession)), opts, (p) => p.name);
  }

  async listServices(opts: ListOpts): Promise<Page<Service>> {
    const rows = await this.readAliases(CATALOG_ALIASES.services);
    return this.page(usable(rows.map(toService)), opts, (s) => s.name);
  }

  async listAreas(opts: ListOpts): Promise<Page<Area>> {
    const rows = await this.readAliases(CATALOG_ALIASES.areas);
    return this.page(usable(rows.map(toArea)), opts, (a) => a.name);
  }

  /**
   * Read every alias and merge by document id.
   *
   * One alias failing must not fail the whole request — `professions` is
   * locked by the security rules for CLIENTS, and a future rules change could
   * close another. The Admin SDK bypasses rules, but a collection that does
   * not exist still returns empty rather than throwing, and a genuine error on
   * one name should not blank the catalogue.
   */
  private async readAliases(names: readonly string[]): Promise<Array<{ id: string; data: Row }>> {
    const perAlias = await Promise.all(
      names.map(async (name) => {
        try {
          // Hard cap. A runaway collection must not pull unbounded documents
          // into memory on a 512 MiB Cloud Run instance.
          const query: Query = this.db.collection(name).limit(500);
          const snap = await query.get();
          return snap.docs.map((d) => ({ id: d.id, data: d.data() as Row }));
        } catch {
          return [];
        }
      }),
    );

    const byId = new Map<string, Row>();
    for (const rows of perAlias) {
      for (const row of rows) {
        // First alias wins: CATALOG_ALIASES lists them in priority order.
        if (!byId.has(row.id)) byId.set(row.id, row.data);
      }
    }
    return [...byId].map(([id, data]) => ({ id, data }));
  }

  /** Sort, filter and cursor-paginate in memory — the set is small and capped. */
  private page<T extends { id: string; active: boolean }>(
    rows: T[],
    opts: ListOpts,
    nameOf: (row: T) => string,
  ): Page<T> {
    let out = rows;
    if (opts.active !== undefined) out = out.filter((r) => r.active === opts.active);
    if (opts.categoryId !== undefined) {
      out = out.filter((r) => (r as { categoryId?: string | null }).categoryId === opts.categoryId);
    }
    if (opts.search) {
      const needle = opts.search.toLowerCase();
      out = out.filter((r) => nameOf(r).toLowerCase().includes(needle));
    }

    out = [...out].sort((a, b) => a.id.localeCompare(b.id));
    const start = opts.cursor ? out.findIndex((r) => r.id === opts.cursor) + 1 : 0;
    const slice = out.slice(start, start + opts.limit + 1);
    const hasMore = slice.length > opts.limit;
    const data = hasMore ? slice.slice(0, opts.limit) : slice;

    return { data, page: { nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null, hasMore } };
  }
}

/**
 * Drop rows that cannot satisfy the contract.
 *
 * The response schema requires a non-empty name. Real documents sometimes have
 * none — a draft, a deleted record, a stray write. Serving them is impossible
 * and failing the whole request because of one is worse: a single malformed
 * document would blank the catalogue for every user.
 *
 * So an unusable row is skipped, and the endpoint keeps working.
 */
function usable<T extends { name: string }>(rows: T[]): T[] {
  return rows
    .filter((row) => row.name.trim().length > 0)
    // The schema caps names; truncate rather than reject a long one.
    .map((row) => (row.name.length > 120 ? { ...row, name: row.name.slice(0, 120) } : row));
}

// --- mappers -----------------------------------------------------------------
// Legacy documents are inconsistent: `active` may be a boolean, "false" or 0;
// price may be a number, "₹1,299" or absent. Every oddity is absorbed here.

function pickName(data: Row): string {
  return str(data['name'] ?? data['title'] ?? data['categoryName'] ?? data['profession'] ?? '');
}

function toCategory(row: { id: string; data: Row }): Category {
  const name = pickName(row.data);
  return {
    id: row.id,
    name,
    slug: str(row.data['slug'], '') || slugify(name),
    description: strOrNull(row.data['description']),
    imageUrl: strOrNull(row.data['imageUrl'] ?? row.data['image'] ?? row.data['icon']),
    active: toBool(row.data['active'] ?? row.data['isActive'], true),
    sortOrder: toInt(row.data['sortOrder'] ?? row.data['order'], 0),
  };
}

function toProfession(row: { id: string; data: Row }): Profession {
  return {
    id: row.id,
    name: pickName(row.data),
    categoryId: strOrNull(row.data['categoryId'] ?? row.data['category']),
    active: toBool(row.data['active'] ?? row.data['isActive'], true),
    sortOrder: toInt(row.data['sortOrder'] ?? row.data['order'], 0),
  };
}

function toService(row: { id: string; data: Row }): Service {
  return {
    id: row.id,
    name: pickName(row.data),
    professionId: strOrNull(row.data['professionId'] ?? row.data['profession']),
    categoryId: strOrNull(row.data['categoryId'] ?? row.data['category']),
    basePrice: toPaise(row.data['basePrice'] ?? row.data['price']),
    visitCharge: toPaise(row.data['visitCharge'] ?? row.data['visitingCharge']),
    active: toBool(row.data['active'] ?? row.data['isActive'], true),
  };
}

function toArea(row: { id: string; data: Row }): Area {
  return {
    id: row.id,
    name: str(row.data['name'] ?? row.data['areaName'] ?? row.data['area'], ''),
    city: strOrNull(row.data['city'] ?? row.data['cityName']),
    active: toBool(row.data['active'] ?? row.data['isActive'], true),
  };
}

export const __mappers = { toCategory, toProfession, toService, toArea };
