/**
 * The Postgres repository, against a real PostgreSQL.
 *
 * Not a mock. The things worth proving here — a transaction rolling back, a
 * unique constraint refusing a second row, soft delete hiding a row from every
 * query — are exactly the things a fake cannot prove.
 *
 * Start one first:  node scripts/local-postgres.mjs start
 *
 * If no database is reachable the suite SKIPS rather than fails, so a checkout
 * with no Postgres still runs the other 129 tests. A skipped test is visible in
 * the output; a silently passing one would not be.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { readFileSync, existsSync } from 'node:fs';
import { PostgresAdminRepository } from './postgres-repository.js';

function databaseUrl(): string | null {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  // local-postgres.mjs writes it here; the file is gitignored.
  if (!existsSync('.env.local')) return null;
  const match = /^DATABASE_URL=(.+)$/m.exec(readFileSync('.env.local', 'utf8'));
  return match?.[1]?.trim() ?? null;
}

const url = databaseUrl();

async function reachable(u: string): Promise<boolean> {
  const probe = new PrismaClient({ adapter: new PrismaPg({ connectionString: u, connectionTimeoutMillis: 2000 }) });
  try {
    await probe.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await probe.$disconnect();
  }
}

const live = url ? await reachable(url) : false;

describe.skipIf(!live)('PostgresAdminRepository', () => {
  let db: PrismaClient;
  let repo: PostgresAdminRepository;

  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url as string }) });
    repo = new PostgresAdminRepository(db);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    // Order matters: children before parents, or the foreign keys refuse.
    await db.auditLog.deleteMany();
    await db.slotLock.deleteMany();
    await db.ledgerEntry.deleteMany();
    await db.review.deleteMany();
    await db.withdrawal.deleteMany();
    await db.booking.deleteMany();
    await db.partner.deleteMany();
    await db.customer.deleteMany();
    await db.area.deleteMany();
    await db.profession.deleteMany();
  });

  // Synthetic only. +9199999xxxxx is a reserved test range (plan.md §6).
  const seedCustomer = (id: string, over: Record<string, unknown> = {}) =>
    db.customer.create({
      data: { id, name: `Customer ${id}`, phone: `+9199999${id.slice(-5)}`, city: 'Visakhapatnam', ...over },
    });

  const seedPartner = (id: string, over: Record<string, unknown> = {}) =>
    db.partner.create({
      data: { id, name: `Partner ${id}`, phone: `+9199998${id.slice(-5)}`, profession: 'Electrician', ...over },
    });

  describe('customers', () => {
    it('paginates by id, and the cursor is the last id of the page', async () => {
      await seedCustomer('cus_00001');
      await seedCustomer('cus_00002');
      await seedCustomer('cus_00003');

      const first = await repo.listCustomers({ limit: 2 });
      expect(first.data.map((c) => c.id)).toEqual(['cus_00001', 'cus_00002']);
      expect(first.page.hasMore).toBe(true);
      expect(first.page.nextCursor).toBe('cus_00002');

      const second = await repo.listCustomers({ limit: 2, cursor: first.page.nextCursor as string });
      expect(second.data.map((c) => c.id)).toEqual(['cus_00003']);
      expect(second.page.hasMore).toBe(false);
      expect(second.page.nextCursor).toBeNull();
    });

    it('searches by name without regard to case', async () => {
      await seedCustomer('cus_00001', { name: 'Ravi Kumar' });
      await seedCustomer('cus_00002', { name: 'Sita Devi' });

      const found = await repo.listCustomers({ limit: 10, search: 'ravi' });
      expect(found.data.map((c) => c.name)).toEqual(['Ravi Kumar']);
    });

    it('filters by city', async () => {
      await seedCustomer('cus_00001', { city: 'Visakhapatnam' });
      await seedCustomer('cus_00002', { city: 'Hyderabad' });

      const found = await repo.listCustomers({ limit: 10, city: 'Hyderabad' });
      expect(found.data.map((c) => c.id)).toEqual(['cus_00002']);
    });

    it('bumps version on update, so a concurrency check has something to read', async () => {
      await seedCustomer('cus_00001');
      await repo.updateCustomer('cus_00001', { blocked: true });

      const row = await db.customer.findUniqueOrThrow({ where: { id: 'cus_00001' } });
      expect(row.blocked).toBe(true);
      expect(row.version).toBe(1);
    });

    it('returns null for an unknown id rather than throwing', async () => {
      expect(await repo.getCustomer('cus_nope')).toBeNull();
      expect(await repo.updateCustomer('cus_nope', { blocked: true })).toBeNull();
      expect(await repo.deleteCustomer('cus_nope', 'admin_1')).toBe(false);
    });
  });

  describe('soft delete', () => {
    it('keeps the row but hides it from every read', async () => {
      await seedCustomer('cus_00001');
      expect(await repo.deleteCustomer('cus_00001', 'admin_1')).toBe(true);

      expect(await repo.getCustomer('cus_00001')).toBeNull();
      expect((await repo.listCustomers({ limit: 10 })).data).toHaveLength(0);

      // The row itself survives — this is what stops a delete taking the
      // customer's booking history with it.
      const raw = await db.customer.findUnique({ where: { id: 'cus_00001' } });
      expect(raw).not.toBeNull();
      expect(raw?.deletedAt).toBeInstanceOf(Date);
    });

    it('does not orphan bookings when a partner is deleted', async () => {
      await seedCustomer('cus_00001');
      await seedPartner('par_00001');
      await db.booking.create({
        data: { id: 'bkg_00001', code: 'EH-TEST-0001', customerId: 'cus_00001', partnerId: 'par_00001' },
      });

      expect(await repo.deletePartner('par_00001', 'admin_1')).toBe(true);
      // A hard delete would have failed on the foreign key, or cascaded.
      expect(await db.booking.count()).toBe(1);
    });
  });

  describe('audit', () => {
    it('writes an audit row in the same transaction as the change', async () => {
      await seedPartner('par_00001');
      await repo.setPartnerApproval('par_00001', { decision: 'approved', actorUid: 'admin_1' });

      const rows = await db.auditLog.findMany();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorUid: 'admin_1', action: 'partner.approval',
        resource: 'partner', resourceId: 'par_00001',
      });
      expect(rows[0]?.detail).toEqual({ decision: 'approved' });

      const partner = await db.partner.findUniqueOrThrow({ where: { id: 'par_00001' } });
      expect(partner.approvalStatus).toBe('APPROVED');
    });

    it('rolls the change back if the audit write fails', async () => {
      await seedPartner('par_00001');

      // Make the audit INSERT fail for real, inside the transaction. Patching
      // the Prisma client would not do it: auditWrite runs on the transaction
      // client, a different object, so a patched db.auditLog is never called —
      // the test would pass while proving nothing.
      await db.$executeRawUnsafe(
        `ALTER TABLE audit_logs ADD CONSTRAINT test_reject CHECK (actor_uid <> 'admin_explode')`,
      );

      try {
        await expect(
          repo.setPartnerApproval('par_00001', { decision: 'approved', actorUid: 'admin_explode' }),
        ).rejects.toThrow();

        // The approval must NOT have landed. Against Firestore it would have:
        // the document write succeeds and the audit write fails separately,
        // leaving a change with no record of who made it.
        const partner = await db.partner.findUniqueOrThrow({ where: { id: 'par_00001' } });
        expect(partner.approvalStatus).toBe('PENDING');
        expect(await db.auditLog.count()).toBe(0);
      } finally {
        await db.$executeRawUnsafe(`ALTER TABLE audit_logs DROP CONSTRAINT test_reject`);
      }
    });

    it('records who deleted what', async () => {
      await seedCustomer('cus_00001');
      await repo.deleteCustomer('cus_00001', 'admin_7');

      const rows = await db.auditLog.findMany();
      expect(rows[0]).toMatchObject({ actorUid: 'admin_7', action: 'customer.delete', resourceId: 'cus_00001' });
    });
  });

  describe('partners', () => {
    it('maps approval status between the contract and the enum, both ways', async () => {
      await seedPartner('par_00001');

      const approved = await repo.setPartnerApproval('par_00001', { decision: 'approved', actorUid: 'admin_1' });
      expect(approved?.approvalStatus).toBe('approved');

      const corrected = await repo.requestPartnerCorrections('par_00001', { fields: ['aadhaar'], actorUid: 'admin_1' });
      expect(corrected?.approvalStatus).toBe('needs_changes');

      const filtered = await repo.listPartners({ limit: 10, status: 'needs_changes' });
      expect(filtered.data.map((p) => p.id)).toEqual(['par_00001']);
    });

    it('ignores an unknown status filter instead of returning nothing', async () => {
      await seedPartner('par_00001');
      const all = await repo.listPartners({ limit: 10, status: 'not_a_status' });
      expect(all.data).toHaveLength(1);
    });

    it('computes rating from reviews, never from a partner-written field', async () => {
      await seedCustomer('cus_00001');
      await seedPartner('par_00001', { ratingAvg: '5.00', ratingCount: 999 });
      await db.booking.create({ data: { id: 'bkg_1', code: 'EH-T-1', customerId: 'cus_00001', partnerId: 'par_00001', status: 'COMPLETED' } });
      await db.booking.create({ data: { id: 'bkg_2', code: 'EH-T-2', customerId: 'cus_00001', partnerId: 'par_00001' } });
      await db.review.create({ data: { id: 'rev_1', bookingId: 'bkg_1', customerId: 'cus_00001', partnerId: 'par_00001', stars: 4 } });
      await db.review.create({ data: { id: 'rev_2', bookingId: 'bkg_2', customerId: 'cus_00001', partnerId: 'par_00001', stars: 2 } });

      const stats = await repo.partnerStats('par_00001');
      expect(stats).toMatchObject({
        partnerId: 'par_00001', bookingsTotal: 2, bookingsCompleted: 1, reviewCount: 2,
      });
      // 3, from the reviews — not the 5.00 the partner row claims.
      expect(stats?.rating).toBe(3);
    });

    it('reports no rating rather than zero when a partner has no reviews', async () => {
      await seedPartner('par_00001');
      const stats = await repo.partnerStats('par_00001');
      expect(stats?.rating).toBeNull();
      expect(stats?.reviewCount).toBe(0);
    });
  });

  describe('constraints the application used to enforce on a handset', () => {
    it('refuses a second booking for the same partner, date and hour', async () => {
      await seedCustomer('cus_00001');
      await seedPartner('par_00001');
      const slot = { partnerId: 'par_00001', slotDate: new Date('2026-12-01'), slotHour: 10, expiresAt: new Date(Date.now() + 9e5) };

      await db.slotLock.create({ data: { id: 'lock_1', bookingId: 'bkg_1', ...slot } });
      // The guard currently lives in bookingService.js on the customer's phone,
      // where two concurrent requests can both pass it.
      await expect(db.slotLock.create({ data: { id: 'lock_2', bookingId: 'bkg_2', ...slot } })).rejects.toThrow();
    });

    it('refuses a second review for the same booking', async () => {
      await seedCustomer('cus_00001');
      await seedPartner('par_00001');
      await db.booking.create({ data: { id: 'bkg_1', code: 'EH-T-1', customerId: 'cus_00001', partnerId: 'par_00001' } });
      const review = { bookingId: 'bkg_1', customerId: 'cus_00001', partnerId: 'par_00001', stars: 5 };

      await db.review.create({ data: { id: 'rev_1', ...review } });
      await expect(db.review.create({ data: { id: 'rev_2', ...review } })).rejects.toThrow();
    });
  });

  describe('money', () => {
    it('reports paise as a number and never leaks the encrypted payout reference', async () => {
      await seedPartner('par_00001');
      await db.withdrawal.create({
        data: {
          id: 'wd_00001', partnerId: 'par_00001',
          amount: 250000n, // ₹2,500 — stored as integer paise, never a float
          method: 'bank', monthKey: '2026-11',
          payoutRefEnc: 'ENCRYPTED-NEVER-RETURNED',
          payoutRefMasked: '****4321',
        },
      });

      const page = await repo.listCashback({ limit: 10 });
      expect(page.data[0]).toMatchObject({ id: 'wd_00001', amount: 250000, status: 'requested' });
      // The bank reference cannot leave through this layer at all.
      expect(JSON.stringify(page.data[0])).not.toContain('ENCRYPTED');
    });

    it('changes the status without touching the amount, and records the actor', async () => {
      await seedPartner('par_00001');
      await db.withdrawal.create({
        data: { id: 'wd_00001', partnerId: 'par_00001', amount: 250000n, method: 'bank', monthKey: '2026-11' },
      });

      const updated = await repo.setCashbackStatus('wd_00001', { status: 'approved', actorUid: 'admin_3' });
      expect(updated?.status).toBe('approved');
      expect(updated?.amount).toBe(250000);

      const row = await db.withdrawal.findUniqueOrThrow({ where: { id: 'wd_00001' } });
      expect(row.amount).toBe(250000n);
      expect(row.decidedBy).toBe('admin_3');

      const audit = await db.auditLog.findMany();
      expect(audit[0]).toMatchObject({ action: 'cashback.status', actorUid: 'admin_3' });
    });
  });

  describe('catalog', () => {
    it('creates, updates and soft-deletes an area', async () => {
      const created = await repo.createArea({ name: 'MVP Colony', city: 'Visakhapatnam', active: true });
      expect(created.name).toBe('MVP Colony');

      const updated = await repo.updateArea(created.id, { name: 'MVP Colony Phase 2', active: false });
      expect(updated).toMatchObject({ name: 'MVP Colony Phase 2', active: false, city: null });

      expect(await repo.deleteArea(created.id, 'admin_1')).toBe(true);
      expect((await repo.listAreas({ limit: 10 })).data).toHaveLength(0);
      expect(await repo.deleteArea(created.id, 'admin_1')).toBe(false);
    });

    it('creates, updates and soft-deletes a profession', async () => {
      const created = await repo.createProfession({ name: 'Plumber', active: true });
      const updated = await repo.updateProfession(created.id, { name: 'Plumbing', active: true });
      expect(updated?.name).toBe('Plumbing');

      expect(await repo.deleteProfession(created.id, 'admin_1')).toBe(true);
      expect((await repo.listProfessions({ limit: 10 })).data).toHaveLength(0);
    });
  });

  describe('kpis', () => {
    it('counts in the database, excludes deleted rows, and counts only today', async () => {
      await seedCustomer('cus_00001');
      await seedCustomer('cus_00002', { deletedAt: new Date() });
      await seedPartner('par_00001');
      await seedPartner('par_00002', { approvalStatus: 'APPROVED' });

      await db.booking.create({ data: { id: 'bkg_1', code: 'EH-T-1', customerId: 'cus_00001' } });
      await db.booking.create({
        data: { id: 'bkg_2', code: 'EH-T-2', customerId: 'cus_00001', createdAt: new Date('2026-01-01') },
      });

      const kpis = await repo.kpis();
      expect(kpis).toMatchObject({
        customers: 1,              // the deleted one is not counted
        partners: 2,
        partnersPendingApproval: 1,
        bookingsToday: 1,          // not the January one
      });
      expect(() => new Date(kpis.asOf).toISOString()).not.toThrow();
    });
  });

  describe('not yet in Postgres', () => {
    it('reports assistance and referrals as empty rather than inventing data', async () => {
      // These still live in Firestore. An empty page is honest; a thrown error
      // would break a dashboard screen that has working data elsewhere.
      expect((await repo.listAssistance({ limit: 10 })).data).toEqual([]);
      expect((await repo.listReferrals({ limit: 10 })).data).toEqual([]);
      expect(await repo.resolveAssistance()).toBeNull();
      expect(await repo.decideReferral()).toBeNull();
    });
  });
});
