/**
 * In-memory catalog repository.
 *
 * Serves local development and tests, and is the reference implementation of
 * the cursor-pagination contract — if the Firestore adapter disagrees with
 * this, the Firestore adapter is wrong.
 *
 * Cursor pagination, not offsets (§3.3: "No offsets — Firestore/Postgres both
 * punish them"). The cursor is the last id seen, which works because ULIDs
 * sort by creation time.
 */

import type { Area, Category, Profession, Service } from '@eco/contracts';
import type { CatalogRepository, ListOpts, Page } from './repository.js';

function paginate<T extends { id: string }>(rows: T[], opts: ListOpts): Page<T> {
  const sorted = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  const start = opts.cursor ? sorted.findIndex((r) => r.id === opts.cursor) + 1 : 0;
  // Fetch one extra to know whether a next page exists, rather than issuing a
  // second count query.
  const slice = sorted.slice(start, start + opts.limit + 1);
  const hasMore = slice.length > opts.limit;
  const data = hasMore ? slice.slice(0, opts.limit) : slice;
  return {
    data,
    page: { nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null, hasMore },
  };
}

function applyFilters<T extends { active: boolean; name: string; categoryId?: string | null }>(
  rows: T[],
  opts: ListOpts,
): T[] {
  let out = rows;
  if (opts.active !== undefined) out = out.filter((r) => r.active === opts.active);
  if (opts.categoryId !== undefined) out = out.filter((r) => r.categoryId === opts.categoryId);
  if (opts.search) {
    const needle = opts.search.toLowerCase();
    out = out.filter((r) => r.name.toLowerCase().includes(needle));
  }
  return out;
}

export class MemoryCatalogRepository implements CatalogRepository {
  constructor(
    private readonly seed: {
      categories?: Category[];
      professions?: Profession[];
      services?: Service[];
      areas?: Area[];
    } = {},
  ) {}

  async listCategories(opts: ListOpts): Promise<Page<Category>> {
    return paginate(applyFilters(this.seed.categories ?? [], opts), opts);
  }

  async listProfessions(opts: ListOpts): Promise<Page<Profession>> {
    return paginate(applyFilters(this.seed.professions ?? [], opts), opts);
  }

  async listServices(opts: ListOpts): Promise<Page<Service>> {
    return paginate(applyFilters(this.seed.services ?? [], opts), opts);
  }

  async listAreas(opts: ListOpts): Promise<Page<Area>> {
    const rows = this.seed.areas ?? [];
    let out = rows;
    if (opts.active !== undefined) out = out.filter((r) => r.active === opts.active);
    if (opts.search) {
      const needle = opts.search.toLowerCase();
      out = out.filter((r) => r.name.toLowerCase().includes(needle));
    }
    return paginate(out, opts);
  }
}
