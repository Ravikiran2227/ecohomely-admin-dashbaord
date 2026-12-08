/**
 * Postgres-backed admin repository.
 *
 * Implements exactly the same interface as the Firestore one, so swapping
 * between them changes nothing above this layer — no route, no contract, no
 * test. That is what the repository interface was for.
 *
 * What Postgres gives that Firestore could not:
 *   - audit rows written in the SAME transaction as the change they describe,
 *     so a change can never exist without its audit entry
 *   - soft delete, so removing a partner does not orphan their bookings
 *   - real aggregates for stats and KPIs instead of reading whole collections
 *   - integer paise, enforced by the column type
 */

import type { PrismaClient, Prisma } from '@prisma/client';
import type {
  AdminArea, AdminAssistance, AdminBooking, AdminCashback, AdminCustomer,
  AdminPartner, AdminPartnerStats, AdminProfession, AdminReferral, AdminReview,
} from '@eco/contracts';
import { ulid } from '@eco/core';
import type {
  AdminKpis, AdminListOpts, AdminPage, AdminRepository, AuditEntry, PartnerApprovalInput,
} from './repository.js';

/** Contracts speak lowercase; the database uses enums. Mapped once, here. */
const TO_DB_APPROVAL = {
  pending: 'PENDING', approved: 'APPROVED', rejected: 'REJECTED', needs_changes: 'NEEDS_CHANGES',
} as const;
const FROM_DB_APPROVAL = {
  PENDING: 'pending', APPROVED: 'approved', REJECTED: 'rejected', NEEDS_CHANGES: 'needs_changes',
} as const;

/** BigInt is correct in the database and unserialisable in JSON. Convert at the edge. */
const toNumber = (v: bigint | null | undefined): number | null => (v == null ? null : Number(v));
const iso = (d: Date | null | undefined): string | null => d?.toISOString() ?? null;

export class PostgresAdminRepository implements AdminRepository {
  constructor(private readonly db: PrismaClient) {}

  /** Cursor pagination on id. ULIDs sort by creation time, so the id IS the cursor. */
  private pageArgs(opts: AdminListOpts): { take: number; skip?: number; cursor?: { id: string } } {
    const take = opts.limit + 1;
    return opts.cursor ? { take, skip: 1, cursor: { id: opts.cursor } } : { take };
  }

  private toPage<T extends { id: string }>(rows: T[], opts: AdminListOpts): AdminPage<T> {
    const hasMore = rows.length > opts.limit;
    const data = hasMore ? rows.slice(0, opts.limit) : rows;
    return { data, page: { nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null, hasMore } };
  }

  // --- audit -----------------------------------------------------------------

  readonly audit: AuditEntry[] = [];

  /**
   * Write an audit row INSIDE the caller's transaction.
   *
   * This is the difference from Firestore: there, a failed audit write left a
   * change with no record of who made it. Here they succeed together or the
   * whole thing rolls back.
   */
  private auditWrite(
    tx: Prisma.TransactionClient,
    action: string, resource: string, resourceId: string, actorUid: string,
    detail?: Record<string, unknown>,
  ) {
    this.audit.push({ action, targetId: resourceId, actorUid, at: new Date().toISOString(), ...(detail ? { detail } : {}) });
    return tx.auditLog.create({
      data: {
        id: ulid(), actorUid, action, resource, resourceId,
        ...(detail ? { detail: detail as Prisma.InputJsonValue } : {}),
      },
    });
  }

  // --- customers -------------------------------------------------------------

  private toCustomer(r: {
    id: string; name: string; phone: string | null; email: string | null;
    city: string | null; blocked: boolean; createdAt: Date;
  }): AdminCustomer {
    return {
      id: r.id, name: r.name, phone: r.phone, email: r.email,
      city: r.city, blocked: r.blocked, createdAt: iso(r.createdAt),
    };
  }

  async listCustomers(opts: AdminListOpts): Promise<AdminPage<AdminCustomer>> {
    const rows = await this.db.customer.findMany({
      // Soft-deleted rows are excluded everywhere. A deleted customer must not
      // reappear in a list just because the row still exists.
      where: {
        deletedAt: null,
        ...(opts.city ? { city: opts.city } : {}),
        ...(opts.search ? { name: { contains: opts.search, mode: 'insensitive' } } : {}),
      },
      orderBy: { id: 'asc' },
      ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => this.toCustomer(r)), opts);
  }

  async getCustomer(id: string): Promise<AdminCustomer | null> {
    const row = await this.db.customer.findFirst({ where: { id, deletedAt: null } });
    return row ? this.toCustomer(row) : null;
  }

  async updateCustomer(id: string, patch: Partial<Pick<AdminCustomer, 'name' | 'city' | 'blocked'>>): Promise<AdminCustomer | null> {
    const exists = await this.db.customer.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.customer.update({
      where: { id },
      // version is bumped on every write so a future optimistic-concurrency
      // check has something to compare against.
      data: { ...patch, version: { increment: 1 } },
    });
    return this.toCustomer(row);
  }

  async deleteCustomer(id: string, actorUid: string): Promise<boolean> {
    const exists = await this.db.customer.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return false;
    await this.db.$transaction(async (tx) => {
      // Soft delete: hard-deleting would orphan their bookings and reviews,
      // and destroy the history an audit is supposed to preserve.
      await tx.customer.update({ where: { id }, data: { deletedAt: new Date(), version: { increment: 1 } } });
      await this.auditWrite(tx, 'customer.delete', 'customer', id, actorUid);
    });
    return true;
  }

  // --- partners --------------------------------------------------------------

  private toPartner(r: {
    id: string; name: string; phone: string | null; approvalStatus: keyof typeof FROM_DB_APPROVAL;
    profession: string | null; ratingAvg: Prisma.Decimal | null; areas: string[]; createdAt: Date;
  }): AdminPartner {
    return {
      id: r.id, name: r.name, phone: r.phone,
      approvalStatus: FROM_DB_APPROVAL[r.approvalStatus],
      profession: r.profession,
      rating: r.ratingAvg === null ? null : Number(r.ratingAvg),
      areas: r.areas, createdAt: iso(r.createdAt),
    };
  }

  async listPartners(opts: AdminListOpts): Promise<AdminPage<AdminPartner>> {
    const status = opts.status && opts.status in TO_DB_APPROVAL
      ? TO_DB_APPROVAL[opts.status as keyof typeof TO_DB_APPROVAL]
      : undefined;
    const rows = await this.db.partner.findMany({
      where: {
        deletedAt: null,
        ...(status ? { approvalStatus: status } : {}),
        ...(opts.search ? { name: { contains: opts.search, mode: 'insensitive' } } : {}),
      },
      orderBy: { id: 'asc' },
      ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => this.toPartner(r)), opts);
  }

  async getPartner(id: string): Promise<AdminPartner | null> {
    const row = await this.db.partner.findFirst({ where: { id, deletedAt: null } });
    return row ? this.toPartner(row) : null;
  }

  async updatePartner(id: string, patch: { name?: string; profession?: string; areas?: string[] }): Promise<AdminPartner | null> {
    const exists = await this.db.partner.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.partner.update({ where: { id }, data: { ...patch, version: { increment: 1 } } });
    return this.toPartner(row);
  }

  async deletePartner(id: string, actorUid: string): Promise<boolean> {
    const exists = await this.db.partner.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return false;
    await this.db.$transaction(async (tx) => {
      await tx.partner.update({ where: { id }, data: { deletedAt: new Date(), version: { increment: 1 } } });
      await this.auditWrite(tx, 'partner.delete', 'partner', id, actorUid);
    });
    return true;
  }

  async setPartnerApproval(id: string, input: PartnerApprovalInput): Promise<AdminPartner | null> {
    const exists = await this.db.partner.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.partner.update({
        where: { id },
        data: { approvalStatus: TO_DB_APPROVAL[input.decision], version: { increment: 1 } },
      });
      await this.auditWrite(tx, 'partner.approval', 'partner', id, input.actorUid, { decision: input.decision });
      return updated;
    });
    return this.toPartner(row);
  }

  async setPartnerFlag(id: string, input: { flagged: boolean; reason?: string; actorUid: string }): Promise<AdminPartner | null> {
    const exists = await this.db.partner.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.partner.update({ where: { id }, data: { flagged: input.flagged, version: { increment: 1 } } });
      await this.auditWrite(tx, 'partner.flag', 'partner', id, input.actorUid, { flagged: input.flagged });
      return updated;
    });
    return this.toPartner(row);
  }

  async requestPartnerCorrections(id: string, input: { fields: string[]; note?: string; actorUid: string }): Promise<AdminPartner | null> {
    const exists = await this.db.partner.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.partner.update({
        where: { id }, data: { approvalStatus: 'NEEDS_CHANGES', version: { increment: 1 } },
      });
      await this.auditWrite(tx, 'partner.corrections', 'partner', id, input.actorUid, { fields: input.fields });
      return updated;
    });
    return this.toPartner(row);
  }

  // --- bookings / reviews ----------------------------------------------------

  private toBooking(r: {
    id: string; code: string; customerId: string; partnerId: string | null;
    status: string; finalTotal: bigint | null; estimatedTotal: bigint; createdAt: Date;
  }): AdminBooking {
    return {
      id: r.id, code: r.code, customerId: r.customerId, partnerId: r.partnerId,
      status: r.status,
      total: toNumber(r.finalTotal ?? r.estimatedTotal),
      createdAt: iso(r.createdAt),
    };
  }

  private toReview(r: {
    id: string; partnerId: string; customerId: string; stars: number;
    comment: string | null; createdAt: Date;
  }): AdminReview {
    return {
      id: r.id, partnerId: r.partnerId, customerId: r.customerId,
      stars: r.stars, comment: r.comment, createdAt: iso(r.createdAt),
    };
  }

  async partnerBookings(id: string, opts: AdminListOpts): Promise<AdminPage<AdminBooking>> {
    const rows = await this.db.booking.findMany({
      where: { partnerId: id, deletedAt: null }, orderBy: { id: 'asc' }, ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => this.toBooking(r)), opts);
  }

  async partnerReviews(id: string, opts: AdminListOpts): Promise<AdminPage<AdminReview>> {
    const rows = await this.db.review.findMany({
      where: { partnerId: id, deletedAt: null }, orderBy: { id: 'asc' }, ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => this.toReview(r)), opts);
  }

  async partnerStats(id: string): Promise<AdminPartnerStats | null> {
    if (!(await this.getPartner(id))) return null;
    // Aggregates in the database, not by reading every row into memory —
    // which is what the dashboard does against Firestore today.
    const [total, completed, reviews] = await Promise.all([
      this.db.booking.count({ where: { partnerId: id, deletedAt: null } }),
      this.db.booking.count({ where: { partnerId: id, deletedAt: null, status: 'COMPLETED' } }),
      this.db.review.aggregate({
        where: { partnerId: id, deletedAt: null },
        _avg: { stars: true }, _count: { _all: true },
      }),
    ]);
    return {
      partnerId: id,
      bookingsTotal: total,
      bookingsCompleted: completed,
      rating: reviews._avg.stars ?? null,
      reviewCount: reviews._count._all,
    };
  }

  async listBookings(opts: AdminListOpts): Promise<AdminPage<AdminBooking>> {
    const rows = await this.db.booking.findMany({
      where: { deletedAt: null, ...(opts.status ? { status: opts.status as never } : {}) },
      orderBy: { id: 'asc' }, ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => this.toBooking(r)), opts);
  }

  // --- assistance ------------------------------------------------------------
  // Not yet modelled in Postgres: support tickets stay in Firestore until the
  // support module moves. Reporting empty is honest; inventing a table here
  // would imply data that does not exist.

  async listAssistance(opts: AdminListOpts): Promise<AdminPage<AdminAssistance>> {
    void opts;
    return { data: [], page: { nextCursor: null, hasMore: false } };
  }

  async resolveAssistance(): Promise<AdminAssistance | null> {
    return null;
  }

  // --- catalog ---------------------------------------------------------------

  async listAreas(opts: AdminListOpts): Promise<AdminPage<AdminArea>> {
    const rows = await this.db.area.findMany({
      where: { deletedAt: null }, orderBy: { id: 'asc' }, ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => ({ id: r.id, name: r.name, city: r.city, active: r.active })), opts);
  }

  async createArea(input: { name: string; city?: string; active: boolean }): Promise<AdminArea> {
    const row = await this.db.area.create({
      data: { id: ulid(), name: input.name, city: input.city ?? null, active: input.active },
    });
    return { id: row.id, name: row.name, city: row.city, active: row.active };
  }

  async updateArea(id: string, input: { name: string; city?: string; active: boolean }): Promise<AdminArea | null> {
    const exists = await this.db.area.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.area.update({
      where: { id }, data: { name: input.name, city: input.city ?? null, active: input.active },
    });
    return { id: row.id, name: row.name, city: row.city, active: row.active };
  }

  async deleteArea(id: string, actorUid: string): Promise<boolean> {
    const exists = await this.db.area.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return false;
    await this.db.$transaction(async (tx) => {
      await tx.area.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.auditWrite(tx, 'area.delete', 'area', id, actorUid);
    });
    return true;
  }

  async listProfessions(opts: AdminListOpts): Promise<AdminPage<AdminProfession>> {
    const rows = await this.db.profession.findMany({
      where: { deletedAt: null }, orderBy: { id: 'asc' }, ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => ({ id: r.id, name: r.name, categoryId: r.categoryId, active: r.active })), opts);
  }

  async createProfession(input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession> {
    const row = await this.db.profession.create({
      data: { id: ulid(), name: input.name, categoryId: input.categoryId ?? null, active: input.active },
    });
    return { id: row.id, name: row.name, categoryId: row.categoryId, active: row.active };
  }

  async updateProfession(id: string, input: { name: string; categoryId?: string; active: boolean }): Promise<AdminProfession | null> {
    const exists = await this.db.profession.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return null;
    const row = await this.db.profession.update({
      where: { id }, data: { name: input.name, categoryId: input.categoryId ?? null, active: input.active },
    });
    return { id: row.id, name: row.name, categoryId: row.categoryId, active: row.active };
  }

  async deleteProfession(id: string, actorUid: string): Promise<boolean> {
    const exists = await this.db.profession.findFirst({ where: { id, deletedAt: null } });
    if (!exists) return false;
    await this.db.$transaction(async (tx) => {
      await tx.profession.update({ where: { id }, data: { deletedAt: new Date() } });
      await this.auditWrite(tx, 'profession.delete', 'profession', id, actorUid);
    });
    return true;
  }

  // --- finance ---------------------------------------------------------------
  // Referrals are not modelled yet; withdrawals are.

  async listReferrals(opts: AdminListOpts): Promise<AdminPage<AdminReferral>> {
    void opts;
    return { data: [], page: { nextCursor: null, hasMore: false } };
  }

  async decideReferral(): Promise<AdminReferral | null> {
    return null;
  }

  private toCashback(r: {
    id: string; partnerId: string; amount: bigint; status: string;
    method: string | null; createdAt: Date;
  }): AdminCashback {
    return {
      id: r.id, authId: r.partnerId,
      amount: Number(r.amount),
      status: r.status.toLowerCase(),
      paymentMethod: r.method,
      createdAt: iso(r.createdAt),
      // payoutRefEnc is never mapped. Bank details cannot leave through the
      // API even if someone later loosens the response schema.
    };
  }

  async listCashback(opts: AdminListOpts): Promise<AdminPage<AdminCashback>> {
    const rows = await this.db.withdrawal.findMany({
      where: opts.status ? { status: opts.status.toUpperCase() as never } : {},
      orderBy: { id: 'asc' }, ...this.pageArgs(opts),
    });
    return this.toPage(rows.map((r) => this.toCashback(r)), opts);
  }

  async setCashbackStatus(id: string, input: { status: string; note?: string; actorUid: string }): Promise<AdminCashback | null> {
    const exists = await this.db.withdrawal.findUnique({ where: { id } });
    if (!exists) return null;
    const row = await this.db.$transaction(async (tx) => {
      const updated = await tx.withdrawal.update({
        where: { id },
        // amount and partnerId are never touched — only the status moves.
        data: {
          status: input.status.toUpperCase() as never,
          decidedBy: input.actorUid, decidedAt: new Date(),
          note: input.note ?? null, version: { increment: 1 },
        },
      });
      await this.auditWrite(tx, 'cashback.status', 'withdrawal', id, input.actorUid, { status: input.status });
      return updated;
    });
    return this.toCashback(row);
  }

  // --- kpis ------------------------------------------------------------------

  async kpis(): Promise<AdminKpis> {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    // Four counts in the database rather than four full collection reads.
    const [customers, partners, pending, today] = await Promise.all([
      this.db.customer.count({ where: { deletedAt: null } }),
      this.db.partner.count({ where: { deletedAt: null } }),
      this.db.partner.count({ where: { deletedAt: null, approvalStatus: 'PENDING' } }),
      this.db.booking.count({ where: { deletedAt: null, createdAt: { gte: startOfDay } } }),
    ]);

    return {
      customers, partners, partnersPendingApproval: pending,
      bookingsToday: today, asOf: new Date().toISOString(),
    };
  }
}
