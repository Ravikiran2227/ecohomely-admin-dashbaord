/**
 * Admin operations contracts. plan.md §3.4 module 13, §11 (legacy route map).
 *
 * These replace the legacy Express routes, every one of which has no
 * authentication today (finding S3). Each gains a guard, a permission, input
 * validation and a response schema — the response schema matters as much as
 * the guard, because serialisation becomes an allowlist and a new database
 * column can never leak (which is how S5, /admin/login returning the password
 * field, happened).
 */

import { z } from 'zod';
import { strict, shape, PageQuerySchema, paginated, PhoneSchema, IsoDateTimeSchema } from './common.js';

/** Deliberately narrow. The legacy GET /users returned whole documents. */
export const AdminCustomerSchema = shape({
  id: z.string(),
  name: z.string(),
  phone: PhoneSchema.nullable(),
  email: z.string().nullable(),
  city: z.string().nullable(),
  blocked: z.boolean(),
  createdAt: IsoDateTimeSchema.nullable(),
});

export const AdminPartnerSchema = shape({
  id: z.string(),
  name: z.string(),
  phone: PhoneSchema.nullable(),
  approvalStatus: z.enum(['pending', 'approved', 'rejected', 'needs_changes']),
  profession: z.string().nullable(),
  rating: z.number().min(0).max(5).nullable(),
  areas: z.array(z.string()),
  createdAt: IsoDateTimeSchema.nullable(),
});

export const AdminListQuerySchema = PageQuerySchema.extend({
  search: z.string().max(120).optional(),
  status: z.string().max(40).optional(),
  city: z.string().max(120).optional(),
});

export const AdminCustomerListSchema = paginated(AdminCustomerSchema);
export const AdminPartnerListSchema = paginated(AdminPartnerSchema);

/** Only these fields may be changed, and never by a client-supplied blob. */
export const AdminCustomerPatchSchema = strict({
  name: z.string().min(1).max(120).optional(),
  city: z.string().max(120).optional(),
  blocked: z.boolean().optional(),
});

export const PartnerApprovalSchema = strict({
  decision: z.enum(['approved', 'rejected', 'needs_changes']),
  note: z.string().max(1000).optional(),
});

export const AdminKpiSchema = shape({
  customers: z.number().int().nonnegative(),
  partners: z.number().int().nonnegative(),
  partnersPendingApproval: z.number().int().nonnegative(),
  bookingsToday: z.number().int().nonnegative(),
  asOf: IsoDateTimeSchema,
});

/** Who the caller is, from the token's claims. Useful for the dashboard shell. */
export const AdminMeSchema = shape({
  uid: z.string(),
  email: z.string().nullable(),
  role: z.enum(['sub_admin', 'admin', 'super_admin']),
  areas: z.array(z.string()),
  cities: z.array(z.string()),
});

export type AdminCustomer = z.infer<typeof AdminCustomerSchema>;
export type AdminPartner = z.infer<typeof AdminPartnerSchema>;

// ---------------------------------------------------------------------------
// Remaining legacy routes (plan.md §11). Each gains what none of them had:
// a guard, a permission, validated input and an allowlisted response.
// ---------------------------------------------------------------------------

export const AdminBookingSchema = shape({
  id: z.string(),
  code: z.string().nullable(),
  customerId: z.string().nullable(),
  partnerId: z.string().nullable(),
  status: z.string(),
  total: z.number().int().nullable(),
  createdAt: IsoDateTimeSchema.nullable(),
});

export const AdminReviewSchema = shape({
  id: z.string(),
  partnerId: z.string().nullable(),
  customerId: z.string().nullable(),
  stars: z.number().min(0).max(5).nullable(),
  comment: z.string().nullable(),
  createdAt: IsoDateTimeSchema.nullable(),
});

export const AdminPartnerStatsSchema = shape({
  partnerId: z.string(),
  bookingsTotal: z.number().int().nonnegative(),
  bookingsCompleted: z.number().int().nonnegative(),
  rating: z.number().min(0).max(5).nullable(),
  reviewCount: z.number().int().nonnegative(),
});

export const AdminAssistanceSchema = shape({
  id: z.string(),
  userId: z.string().nullable(),
  subject: z.string().nullable(),
  status: z.enum(['open', 'resolved']),
  createdAt: IsoDateTimeSchema.nullable(),
});

export const AdminReferralSchema = shape({
  id: z.string(),
  referrerId: z.string().nullable(),
  status: z.enum(['pending', 'approved', 'declined']),
  amount: z.number().int().nullable(),
  createdAt: IsoDateTimeSchema.nullable(),
});

export const AdminCashbackSchema = shape({
  id: z.string(),
  authId: z.string().nullable(),
  amount: z.number().int(),
  status: z.string(),
  paymentMethod: z.string().nullable(),
  createdAt: IsoDateTimeSchema.nullable(),
  // Bank details and UPI ids are DELIBERATELY not in this schema. An admin
  // list does not need them, and a response schema is an allowlist — so they
  // cannot leak even if the document carries them.
});

export const AdminAreaSchema = shape({
  id: z.string(),
  name: z.string(),
  city: z.string().nullable(),
  active: z.boolean(),
});

export const AdminProfessionSchema = shape({
  id: z.string(),
  name: z.string(),
  categoryId: z.string().nullable(),
  active: z.boolean(),
});

// --- inputs (strict: unknown keys rejected) ---

export const AdminPartnerPatchSchema = strict({
  name: z.string().min(1).max(160).optional(),
  profession: z.string().max(120).optional(),
  areas: z.array(z.string().max(80)).max(50).optional(),
  // approvalStatus and rating are absent on purpose: approval has its own
  // endpoint with its own permission, and rating is computed, never set.
});

export const AdminFlagSchema = strict({
  flagged: z.boolean(),
  reason: z.string().max(500).optional(),
});

export const AdminCorrectionSchema = strict({
  fields: z.array(z.string().max(80)).min(1).max(50),
  note: z.string().max(1000).optional(),
});

export const AdminAreaWriteSchema = strict({
  name: z.string().min(1).max(120),
  city: z.string().max(120).optional(),
  active: z.boolean().default(true),
});

export const AdminProfessionWriteSchema = strict({
  name: z.string().min(1).max(120),
  categoryId: z.string().max(140).optional(),
  active: z.boolean().default(true),
});

export const ReferralDecisionSchema = strict({
  decision: z.enum(['approved', 'declined']),
  note: z.string().max(500).optional(),
});

export const CashbackStatusSchema = strict({
  status: z.enum(['approved', 'rejected', 'paid']),
  note: z.string().max(500).optional(),
});

export const AssistanceResolveSchema = strict({
  note: z.string().max(1000).optional(),
});

export const AdminBookingListSchema = paginated(AdminBookingSchema);
export const AdminReviewListSchema = paginated(AdminReviewSchema);
export const AdminAssistanceListSchema = paginated(AdminAssistanceSchema);
export const AdminReferralListSchema = paginated(AdminReferralSchema);
export const AdminCashbackListSchema = paginated(AdminCashbackSchema);
export const AdminAreaListSchema = paginated(AdminAreaSchema);
export const AdminProfessionListSchema = paginated(AdminProfessionSchema);

export type AdminBooking = z.infer<typeof AdminBookingSchema>;
export type AdminReview = z.infer<typeof AdminReviewSchema>;
export type AdminAssistance = z.infer<typeof AdminAssistanceSchema>;
export type AdminReferral = z.infer<typeof AdminReferralSchema>;
export type AdminCashback = z.infer<typeof AdminCashbackSchema>;
export type AdminArea = z.infer<typeof AdminAreaSchema>;
export type AdminProfession = z.infer<typeof AdminProfessionSchema>;
export type AdminPartnerStats = z.infer<typeof AdminPartnerStatsSchema>;
