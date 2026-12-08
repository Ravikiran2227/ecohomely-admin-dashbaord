/**
 * Catalog contracts. plan.md §3.4 module 2, §12 Phase 2.
 *
 * Catalog is the right first domain to put on the API: it is read-heavy,
 * rarely written, has no personal data in it, and nothing breaks badly if a
 * response is briefly stale. plan.md §10 orders the migration
 * "catalog → discovery → profile → … → payments": low-risk reads first, money
 * last.
 *
 * It also removes a live exposure. Today the catalogue collections sit behind
 * `allow read, write: if true`, so anyone on the internet can rewrite what
 * services exist and what they cost. Slice 3 freezes client writes; serving
 * reads from the API is what eventually lets the collections close entirely.
 */

import { z } from 'zod';
import { strict, PageQuerySchema, paginated, envelope } from './common.js';

export const CategorySchema = strict({
  id: z.string(),
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(140),
  description: z.string().max(2000).nullable(),
  imageUrl: z.string().url().nullable(),
  active: z.boolean(),
  sortOrder: z.number().int(),
});

export const ProfessionSchema = strict({
  id: z.string(),
  name: z.string().min(1).max(120),
  categoryId: z.string().nullable(),
  active: z.boolean(),
  sortOrder: z.number().int(),
});

export const ServiceSchema = strict({
  id: z.string(),
  name: z.string().min(1).max(160),
  professionId: z.string().nullable(),
  categoryId: z.string().nullable(),
  /** Integer paise (§3.3). Never a float, never rupees. */
  basePrice: z.number().int().nonnegative().nullable(),
  visitCharge: z.number().int().nonnegative().nullable(),
  active: z.boolean(),
});

export const AreaSchema = strict({
  id: z.string(),
  name: z.string().min(1).max(120),
  city: z.string().max(120).nullable(),
  active: z.boolean(),
});

/** Listing filters are an explicit allowlist, never a pass-through query (§3.3). */
export const CatalogListQuerySchema = PageQuerySchema.extend({
  active: z.enum(['true', 'false']).optional(),
  categoryId: z.string().max(140).optional(),
  search: z.string().max(120).optional(),
});

export const CategoryListResponseSchema = paginated(CategorySchema);
export const ProfessionListResponseSchema = paginated(ProfessionSchema);
export const ServiceListResponseSchema = paginated(ServiceSchema);
export const AreaListResponseSchema = paginated(AreaSchema);

/**
 * The home-screen bootstrap (§3.3 "Batching", §9 "App home screen: 1 network
 * call"). The customer app currently makes 7+ Firestore round trips to render
 * home; this collapses them into one cacheable call.
 */
export const CatalogBootstrapResponseSchema = envelope(
  strict({
    categories: z.array(CategorySchema),
    professions: z.array(ProfessionSchema),
    areas: z.array(AreaSchema),
    /** Lets the client skip a refetch when nothing has changed. */
    version: z.string(),
  }),
);

export type Category = z.infer<typeof CategorySchema>;
export type Profession = z.infer<typeof ProfessionSchema>;
export type Service = z.infer<typeof ServiceSchema>;
export type Area = z.infer<typeof AreaSchema>;
export type CatalogListQuery = z.infer<typeof CatalogListQuerySchema>;
