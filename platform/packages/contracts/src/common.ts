/**
 * Shared schema primitives. plan.md §3.3.
 *
 * Every route's input and output is defined here before the route exists:
 * "A route does not exist until its Zod schema exists in @eco/contracts."
 */

import { z } from 'zod';

/**
 * INPUT schema. Unknown keys are REJECTED (§3.7) — a typo in a client payload
 * should fail loudly rather than silently do nothing.
 */
export const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

/**
 * OUTPUT schema. Unknown keys are STRIPPED.
 *
 * The asymmetry is deliberate. A response must never carry a field the
 * contract did not promise — that is how `/admin/login` returned the password
 * (S5) — but rejecting is the wrong failure: one stray database column would
 * 500 the endpoint for everyone instead of quietly not being sent.
 *
 * Strip keeps the security property (nothing unpromised leaves) without the
 * fragility.
 */
export const shape = <T extends z.ZodRawShape>(fields: T) => z.object(fields);

export const UlidSchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a ULID');

export const PrefixedIdSchema = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`), `must be a ${prefix}_ id`);

/** E.164, which is what MSG91 and Firebase both expect. */
export const PhoneSchema = z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, 'must be an E.164 phone number, e.g. +919876543210');

export const EmailSchema = z.string().email().max(254);

/** Money crosses the wire as integer paise (§3.3). */
export const MoneySchema = strict({
  amount: z.number().int().safe(),
  currency: z.literal('INR'),
});

export const IsoDateTimeSchema = z
  .string()
  .datetime({ offset: false })
  .describe('ISO-8601 UTC, e.g. 2026-11-16T10:15:00Z');

/** Cursor pagination only — no offsets (§3.3). */
export const PageQuerySchema = strict({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const PageInfoSchema = strict({
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

export const paginated = <T extends z.ZodTypeAny>(item: T) =>
  strict({ data: z.array(item), page: PageInfoSchema });

export const envelope = <T extends z.ZodTypeAny>(item: T) => strict({ data: item });

/** RFC 9457 problem+json, matching @eco/core's ProblemDocument. */
export const ProblemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  code: z.string(),
  detail: z.string().optional(),
  traceId: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});

/** Headers every app request must carry (§3.3) — drives force-update,
 *  telemetry and per-device rate limits. */
export const AppHeadersSchema = z.object({
  'x-request-id': z.string().max(128).optional(),
  'x-app-version': z.string().max(32).optional(),
  'x-platform': z.enum(['android', 'ios', 'web']).optional(),
  'x-device-id': z.string().max(128).optional(),
});

export type Problem = z.infer<typeof ProblemSchema>;
export type PageQuery = z.infer<typeof PageQuerySchema>;
