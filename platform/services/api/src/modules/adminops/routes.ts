/**
 * Admin operations routes. plan.md §3.4 module 13, §11.
 *
 * The first slice of the 40 legacy routes, ported with the four things every
 * one of them lacked: authentication, a permission, input validation and a
 * response schema.
 *
 * Legacy → new, from plan.md §11:
 *   GET    /users          → GET   /v1/admin/customers         customers.read
 *   GET    /users/:id      → GET   /v1/admin/customers/{id}    customers.read
 *   PUT    /users/:id      → PATCH /v1/admin/customers/{id}    customers.write
 *   GET    /servicemen     → GET   /v1/admin/partners          partners.read
 *   GET    /servicemen/:id → GET   /v1/admin/partners/{id}     partners.read
 *   PATCH  /servicemen/:id/approve → POST /v1/admin/partners/{id}/approval  partners.approve
 *   GET    /stats          → GET   /v1/admin/dashboard/kpis    dashboard.read
 *   GET    /__routes       → DELETED (route-enumeration disclosure)
 */

import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AdminCustomerSchema,
  AdminCustomerListSchema,
  AdminCustomerPatchSchema,
  AdminPartnerSchema,
  AdminPartnerListSchema,
  AdminListQuerySchema,
  PartnerApprovalSchema,
  AdminKpiSchema,
  AdminMeSchema,
  AdminBookingListSchema,
  AdminReviewListSchema,
  AdminPartnerStatsSchema,
  AdminAssistanceListSchema,
  AdminAssistanceSchema,
  AdminReferralListSchema,
  AdminReferralSchema,
  AdminCashbackListSchema,
  AdminCashbackSchema,
  AdminAreaListSchema,
  AdminAreaSchema,
  AdminProfessionListSchema,
  AdminProfessionSchema,
  AdminPartnerPatchSchema,
  AdminFlagSchema,
  AdminCorrectionSchema,
  AdminAreaWriteSchema,
  AdminProfessionWriteSchema,
  ReferralDecisionSchema,
  CashbackStatusSchema,
  AssistanceResolveSchema,
  ProblemSchema,
  envelope,
} from '@eco/contracts';
import { AppError } from '@eco/core';
import { requirePermission } from './guard.js';
import type { AdminRepository } from './repository.js';

export interface AdminRouteOptions {
  readonly repo: AdminRepository;
  readonly requireAdmin: (req: never, reply: never) => Promise<void>;
}

const IdParam = z.object({ id: z.string().min(1).max(200) });

export async function registerAdminRoutes(
  app: FastifyInstance,
  opts: AdminRouteOptions,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const { repo } = opts;
  const requireAdmin = opts.requireAdmin as never;

  // onRequest, NOT preHandler. Fastify validates the body before preHandler
  // runs, so an unauthenticated caller with a malformed body would get 400 and
  // learn the schema. Authentication has to be the first thing that happens.
  //
  // Mounted once so a route added later cannot be unprotected by accident —
  // the mistake the legacy API made forty times.
  typed.addHook('onRequest', requireAdmin);

  // Admin endpoints are never cached: a stale approval queue is worse than a
  // slow one, and these responses carry personal data.
  typed.addHook('onSend', async (_req, reply, payload) => {
    reply.header('Cache-Control', 'no-store');
    return payload;
  });

  typed.route({
    method: 'GET',
    url: '/admin/me',
    schema: {
      summary: 'Who the caller is, per the token claims',
      tags: ['adminops'],
      response: { 200: envelope(AdminMeSchema), 401: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      return {
        data: {
          uid: req.admin.uid,
          email: req.admin.email,
          role: req.admin.role,
          areas: [...req.admin.areas],
          cities: [...req.admin.cities],
        },
      };
    },
  });

  // --- customers -------------------------------------------------------------

  typed.route({
    method: 'GET',
    url: '/admin/customers',
    preHandler: [requirePermission('customers.read')],
    schema: {
      summary: 'List customers',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminCustomerListSchema, 401: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listCustomers(req.query),
  });

  typed.route({
    method: 'GET',
    url: '/admin/customers/:id',
    preHandler: [requirePermission('customers.read')],
    schema: {
      summary: 'Get one customer',
      tags: ['adminops'],
      params: IdParam,
      response: { 200: envelope(AdminCustomerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const found = await repo.getCustomer(req.params.id);
      if (!found) throw AppError.notFound('Customer not found');
      return { data: found };
    },
  });

  typed.route({
    method: 'PATCH',
    url: '/admin/customers/:id',
    preHandler: [requirePermission('customers.write')],
    schema: {
      summary: 'Update a customer',
      tags: ['adminops'],
      params: IdParam,
      // An allowlist, not a pass-through. The legacy PUT /users/:id wrote
      // whatever body it was given straight onto the document.
      body: AdminCustomerPatchSchema,
      response: { 200: envelope(AdminCustomerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const patch: { name?: string; city?: string; blocked?: boolean } = {};
      if (req.body.name !== undefined) patch.name = req.body.name;
      if (req.body.city !== undefined) patch.city = req.body.city;
      if (req.body.blocked !== undefined) patch.blocked = req.body.blocked;
      const updated = await repo.updateCustomer(req.params.id, patch);
      if (!updated) throw AppError.notFound('Customer not found');
      return { data: updated };
    },
  });

  // --- partners --------------------------------------------------------------

  typed.route({
    method: 'GET',
    url: '/admin/partners',
    preHandler: [requirePermission('partners.read')],
    schema: {
      summary: 'List partners',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminPartnerListSchema, 401: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listPartners(req.query),
  });

  typed.route({
    method: 'GET',
    url: '/admin/partners/:id',
    preHandler: [requirePermission('partners.read')],
    schema: {
      summary: 'Get one partner',
      tags: ['adminops'],
      params: IdParam,
      response: { 200: envelope(AdminPartnerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const found = await repo.getPartner(req.params.id);
      if (!found) throw AppError.notFound('Partner not found');
      return { data: found };
    },
  });

  typed.route({
    method: 'POST',
    url: '/admin/partners/:id/approval',
    preHandler: [requirePermission('partners.approve')],
    schema: {
      summary: 'Approve, reject or request changes on a partner',
      tags: ['adminops'],
      params: IdParam,
      body: PartnerApprovalSchema,
      response: { 200: envelope(AdminPartnerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      const updated = await repo.setPartnerApproval(req.params.id, {
        decision: req.body.decision,
        ...(req.body.note === undefined ? {} : { note: req.body.note }),
        // Who decided is recorded server-side from the token, never from the
        // request body — otherwise an admin could attribute a decision to
        // someone else.
        actorUid: req.admin.uid,
      });
      if (!updated) throw AppError.notFound('Partner not found');
      return { data: updated };
    },
  });

  // --- dashboard -------------------------------------------------------------

  typed.route({
    method: 'GET',
    url: '/admin/dashboard/kpis',
    preHandler: [requirePermission('dashboard.read')],
    schema: {
      summary: 'Headline counts',
      tags: ['adminops'],
      response: { 200: envelope(AdminKpiSchema), 401: ProblemSchema, 403: ProblemSchema },
    },
    handler: async () => ({ data: await repo.kpis() }),
  });

  // --- customers: delete ------------------------------------------------------

  typed.route({
    method: 'DELETE',
    url: '/admin/customers/:id',
    // super_admin only. The legacy DELETE /users/:id was open to the internet.
    preHandler: [requirePermission('customers.delete')],
    schema: {
      summary: 'Delete a customer',
      tags: ['adminops'],
      params: IdParam,
      response: { 204: { type: 'null' }, 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req, reply) => {
      if (!req.admin) throw AppError.unauthenticated();
      const done = await repo.deleteCustomer(req.params.id, req.admin.uid);
      if (!done) throw AppError.notFound('Customer not found');
      return reply.status(204).send();
    },
  });

  // --- partners ---------------------------------------------------------------

  typed.route({
    method: 'PATCH',
    url: '/admin/partners/:id',
    preHandler: [requirePermission('partners.write')],
    schema: {
      summary: 'Update a partner',
      tags: ['adminops'],
      params: IdParam,
      // approvalStatus and rating are NOT in this schema: approval has its own
      // endpoint and permission, and rating is computed, never set.
      body: AdminPartnerPatchSchema,
      response: { 200: envelope(AdminPartnerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const patch: { name?: string; profession?: string; areas?: string[] } = {};
      if (req.body.name !== undefined) patch.name = req.body.name;
      if (req.body.profession !== undefined) patch.profession = req.body.profession;
      if (req.body.areas !== undefined) patch.areas = [...req.body.areas];
      const updated = await repo.updatePartner(req.params.id, patch);
      if (!updated) throw AppError.notFound('Partner not found');
      return { data: updated };
    },
  });

  typed.route({
    method: 'DELETE',
    url: '/admin/partners/:id',
    preHandler: [requirePermission('partners.delete')],
    schema: {
      summary: 'Delete a partner',
      tags: ['adminops'],
      params: IdParam,
      response: { 204: { type: 'null' }, 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req, reply) => {
      if (!req.admin) throw AppError.unauthenticated();
      const done = await repo.deletePartner(req.params.id, req.admin.uid);
      if (!done) throw AppError.notFound('Partner not found');
      return reply.status(204).send();
    },
  });

  typed.route({
    method: 'POST',
    url: '/admin/partners/:id/flags',
    preHandler: [requirePermission('moderation.write')],
    schema: {
      summary: 'Flag or unflag a partner',
      tags: ['adminops'],
      params: IdParam,
      body: AdminFlagSchema,
      response: { 200: envelope(AdminPartnerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      const updated = await repo.setPartnerFlag(req.params.id, {
        flagged: req.body.flagged,
        ...(req.body.reason === undefined ? {} : { reason: req.body.reason }),
        actorUid: req.admin.uid,
      });
      if (!updated) throw AppError.notFound('Partner not found');
      return { data: updated };
    },
  });

  typed.route({
    method: 'POST',
    url: '/admin/partners/:id/corrections',
    preHandler: [requirePermission('partners.write')],
    schema: {
      summary: 'Ask a partner to correct named fields',
      tags: ['adminops'],
      params: IdParam,
      body: AdminCorrectionSchema,
      response: { 200: envelope(AdminPartnerSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      const updated = await repo.requestPartnerCorrections(req.params.id, {
        fields: [...req.body.fields],
        ...(req.body.note === undefined ? {} : { note: req.body.note }),
        actorUid: req.admin.uid,
      });
      if (!updated) throw AppError.notFound('Partner not found');
      return { data: updated };
    },
  });

  typed.route({
    method: 'GET',
    url: '/admin/partners/:id/bookings',
    preHandler: [requirePermission('bookings.read')],
    schema: {
      summary: "A partner's bookings",
      tags: ['adminops'],
      params: IdParam,
      querystring: AdminListQuerySchema,
      response: { 200: AdminBookingListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.partnerBookings(req.params.id, req.query),
  });

  typed.route({
    method: 'GET',
    url: '/admin/partners/:id/reviews',
    preHandler: [requirePermission('partners.read')],
    schema: {
      summary: "A partner's reviews",
      tags: ['adminops'],
      params: IdParam,
      querystring: AdminListQuerySchema,
      response: { 200: AdminReviewListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.partnerReviews(req.params.id, req.query),
  });

  typed.route({
    method: 'GET',
    url: '/admin/partners/:id/stats',
    preHandler: [requirePermission('partners.read')],
    schema: {
      summary: "A partner's computed stats",
      tags: ['adminops'],
      params: IdParam,
      response: { 200: envelope(AdminPartnerStatsSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const stats = await repo.partnerStats(req.params.id);
      if (!stats) throw AppError.notFound('Partner not found');
      return { data: stats };
    },
  });

  // --- bookings ---------------------------------------------------------------

  typed.route({
    method: 'GET',
    url: '/admin/bookings',
    preHandler: [requirePermission('bookings.read')],
    schema: {
      summary: 'List bookings',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminBookingListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listBookings(req.query),
  });

  // --- assistance -------------------------------------------------------------

  typed.route({
    method: 'GET',
    url: '/admin/assistance',
    preHandler: [requirePermission('assistance.read')],
    schema: {
      summary: 'List assistance requests',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminAssistanceListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listAssistance(req.query),
  });

  typed.route({
    method: 'POST',
    url: '/admin/assistance/:id/resolve',
    preHandler: [requirePermission('assistance.write')],
    schema: {
      summary: 'Resolve an assistance request',
      tags: ['adminops'],
      params: IdParam,
      body: AssistanceResolveSchema,
      response: { 200: envelope(AdminAssistanceSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      const updated = await repo.resolveAssistance(req.params.id, {
        ...(req.body.note === undefined ? {} : { note: req.body.note }),
        actorUid: req.admin.uid,
      });
      if (!updated) throw AppError.notFound('Request not found');
      return { data: updated };
    },
  });

  // --- catalog: areas ---------------------------------------------------------
  // The legacy /area-names/initialize seed endpoint is NOT ported: seeding data
  // is a migration, not an HTTP route anyone can call (plan.md 11).

  typed.route({
    method: 'GET',
    url: '/admin/areas',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'List areas',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminAreaListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listAreas(req.query),
  });

  typed.route({
    method: 'POST',
    url: '/admin/areas',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'Create an area',
      tags: ['adminops'],
      body: AdminAreaWriteSchema,
      response: { 201: envelope(AdminAreaSchema), 403: ProblemSchema },
    },
    handler: async (req, reply) => {
      const created = await repo.createArea({
        name: req.body.name,
        ...(req.body.city === undefined ? {} : { city: req.body.city }),
        active: req.body.active,
      });
      return reply.status(201).send({ data: created });
    },
  });

  typed.route({
    method: 'PUT',
    url: '/admin/areas/:id',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'Replace an area',
      tags: ['adminops'],
      params: IdParam,
      body: AdminAreaWriteSchema,
      response: { 200: envelope(AdminAreaSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const updated = await repo.updateArea(req.params.id, {
        name: req.body.name,
        ...(req.body.city === undefined ? {} : { city: req.body.city }),
        active: req.body.active,
      });
      if (!updated) throw AppError.notFound('Area not found');
      return { data: updated };
    },
  });

  typed.route({
    method: 'DELETE',
    url: '/admin/areas/:id',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'Delete an area',
      tags: ['adminops'],
      params: IdParam,
      response: { 204: { type: 'null' }, 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req, reply) => {
      if (!req.admin) throw AppError.unauthenticated();
      const done = await repo.deleteArea(req.params.id, req.admin.uid);
      if (!done) throw AppError.notFound('Area not found');
      return reply.status(204).send();
    },
  });

  // --- catalog: professions ---------------------------------------------------

  typed.route({
    method: 'GET',
    url: '/admin/professions',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'List professions',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminProfessionListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listProfessions(req.query),
  });

  typed.route({
    method: 'POST',
    url: '/admin/professions',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'Create a profession',
      tags: ['adminops'],
      body: AdminProfessionWriteSchema,
      response: { 201: envelope(AdminProfessionSchema), 403: ProblemSchema },
    },
    handler: async (req, reply) => {
      const created = await repo.createProfession({
        name: req.body.name,
        ...(req.body.categoryId === undefined ? {} : { categoryId: req.body.categoryId }),
        active: req.body.active,
      });
      return reply.status(201).send({ data: created });
    },
  });

  typed.route({
    method: 'PUT',
    url: '/admin/professions/:id',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'Replace a profession',
      tags: ['adminops'],
      params: IdParam,
      body: AdminProfessionWriteSchema,
      response: { 200: envelope(AdminProfessionSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      const updated = await repo.updateProfession(req.params.id, {
        name: req.body.name,
        ...(req.body.categoryId === undefined ? {} : { categoryId: req.body.categoryId }),
        active: req.body.active,
      });
      if (!updated) throw AppError.notFound('Profession not found');
      return { data: updated };
    },
  });

  typed.route({
    method: 'DELETE',
    url: '/admin/professions/:id',
    preHandler: [requirePermission('catalog.write')],
    schema: {
      summary: 'Delete a profession',
      tags: ['adminops'],
      params: IdParam,
      response: { 204: { type: 'null' }, 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req, reply) => {
      if (!req.admin) throw AppError.unauthenticated();
      const done = await repo.deleteProfession(req.params.id, req.admin.uid);
      if (!done) throw AppError.notFound('Profession not found');
      return reply.status(204).send();
    },
  });

  // --- finance ----------------------------------------------------------------
  // Reads need `finance.read` (admin); decisions need `finance.write`
  // (super_admin). These move money.

  typed.route({
    method: 'GET',
    url: '/admin/referrals',
    preHandler: [requirePermission('finance.read')],
    schema: {
      summary: 'List referrals',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      response: { 200: AdminReferralListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listReferrals(req.query),
  });

  typed.route({
    method: 'POST',
    url: '/admin/referrals/:id/decision',
    preHandler: [requirePermission('finance.write')],
    schema: {
      summary: 'Approve or decline a referral',
      tags: ['adminops'],
      params: IdParam,
      body: ReferralDecisionSchema,
      response: { 200: envelope(AdminReferralSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      const updated = await repo.decideReferral(req.params.id, {
        decision: req.body.decision,
        ...(req.body.note === undefined ? {} : { note: req.body.note }),
        actorUid: req.admin.uid,
      });
      if (!updated) throw AppError.notFound('Referral not found');
      return { data: updated };
    },
  });

  typed.route({
    method: 'GET',
    url: '/admin/cashbacks',
    preHandler: [requirePermission('finance.read')],
    schema: {
      summary: 'List cashback and withdrawal requests',
      tags: ['adminops'],
      querystring: AdminListQuerySchema,
      // The response schema omits bank details and UPI ids entirely, so they
      // cannot leak through this endpoint even though the documents hold them.
      response: { 200: AdminCashbackListSchema, 403: ProblemSchema },
    },
    handler: async (req) => repo.listCashback(req.query),
  });

  typed.route({
    method: 'POST',
    url: '/admin/cashbacks/:id/status',
    preHandler: [requirePermission('finance.write')],
    schema: {
      summary: 'Set the status of a withdrawal request',
      tags: ['adminops'],
      params: IdParam,
      body: CashbackStatusSchema,
      response: { 200: envelope(AdminCashbackSchema), 404: ProblemSchema, 403: ProblemSchema },
    },
    handler: async (req) => {
      if (!req.admin) throw AppError.unauthenticated();
      const updated = await repo.setCashbackStatus(req.params.id, {
        status: req.body.status,
        ...(req.body.note === undefined ? {} : { note: req.body.note }),
        actorUid: req.admin.uid,
      });
      if (!updated) throw AppError.notFound('Request not found');
      return { data: updated };
    },
  });
}
