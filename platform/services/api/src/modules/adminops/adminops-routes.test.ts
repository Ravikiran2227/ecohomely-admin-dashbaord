/**
 * The rest of the ported admin routes (plan.md §11).
 *
 * The authorisation tests matter most here. Every route below replaces a
 * legacy route with NO authentication at all (finding S3), and RBAC was
 * enforced only in React (S6). These assert the server decides.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { installErrorHandling } from '../../errors.js';
import { registerAdminRoutes } from './routes.js';
import { MemoryAdminRepository } from './repository.js';
import type { AdminRole } from './guard.js';

let repo: MemoryAdminRepository;

async function appAs(role: AdminRole | null): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  installErrorHandling(app);

  const RANK = { sub_admin: 1, admin: 2, super_admin: 3 } as const;
  const requireAdmin = async (req: { admin?: unknown }) => {
    if (!role) {
      const { AppError } = await import('@eco/core');
      throw AppError.unauthenticated();
    }
    req.admin = { uid: 'adm_1', email: null, role, rank: RANK[role], areas: [], cities: [] };
  };

  await app.register(
    async (i) => { await registerAdminRoutes(i, { repo, requireAdmin: requireAdmin as never }); },
    { prefix: '/v1' },
  );
  await app.ready();
  return app;
}

beforeEach(() => {
  repo = new MemoryAdminRepository({
    customers: [
      { id: 'cus_01', name: 'Customer A', phone: '+919999900001', email: null, city: 'Visakhapatnam', blocked: false, createdAt: null },
    ],
    partners: [
      { id: 'prt_01', name: 'Partner A', phone: '+919999800001', approvalStatus: 'pending', profession: 'Plumber', rating: null, areas: ['MVP'], createdAt: null },
    ],
    bookings: [
      { id: 'bkg_01', code: null, customerId: 'cus_01', partnerId: 'prt_01', status: 'COMPLETED', total: 129900, createdAt: null },
      { id: 'bkg_02', code: null, customerId: 'cus_01', partnerId: 'prt_01', status: 'PENDING', total: 9900, createdAt: null },
    ],
    reviews: [
      { id: 'rev_01', partnerId: 'prt_01', customerId: 'cus_01', stars: 4, comment: null, createdAt: null },
    ],
    assistance: [
      { id: 'as_01', userId: 'cus_01', subject: 'Help', status: 'open', createdAt: null },
    ],
    areas: [{ id: 'area_1', name: 'MVP Colony', city: 'Visakhapatnam', active: true }],
    professions: [{ id: 'prof_1', name: 'Plumber', categoryId: null, active: true }],
    referrals: [{ id: 'ref_01', referrerId: 'cus_01', status: 'pending', amount: 10000, createdAt: null }],
    // Carries the fields the real documents carry. They must never come back
    // out of the API — the response schema has no place for them.
    cashback: [
      {
        id: 'cb_01', authId: 'prt_01', amount: 2750, status: 'requested',
        paymentMethod: 'bank', createdAt: null,
        accountNumber: '123456789012', paymentDetails: 'victim@upi',
      } as never,
    ],
  });
});

const ALL_ROUTES: Array<[string, string]> = [
  ['DELETE', '/v1/admin/customers/cus_01'],
  ['PATCH', '/v1/admin/partners/prt_01'],
  ['DELETE', '/v1/admin/partners/prt_01'],
  ['POST', '/v1/admin/partners/prt_01/flags'],
  ['POST', '/v1/admin/partners/prt_01/corrections'],
  ['GET', '/v1/admin/partners/prt_01/bookings'],
  ['GET', '/v1/admin/partners/prt_01/reviews'],
  ['GET', '/v1/admin/partners/prt_01/stats'],
  ['GET', '/v1/admin/bookings'],
  ['GET', '/v1/admin/assistance'],
  ['POST', '/v1/admin/assistance/as_01/resolve'],
  ['GET', '/v1/admin/areas'],
  ['POST', '/v1/admin/areas'],
  ['PUT', '/v1/admin/areas/area_1'],
  ['DELETE', '/v1/admin/areas/area_1'],
  ['GET', '/v1/admin/professions'],
  ['POST', '/v1/admin/professions'],
  ['PUT', '/v1/admin/professions/prof_1'],
  ['DELETE', '/v1/admin/professions/prof_1'],
  ['GET', '/v1/admin/referrals'],
  ['POST', '/v1/admin/referrals/ref_01/decision'],
  ['GET', '/v1/admin/cashbacks'],
  ['POST', '/v1/admin/cashbacks/cb_01/status'],
];

describe('every ported route rejects an unauthenticated caller', () => {
  for (const [method, url] of ALL_ROUTES) {
    it(`${method} ${url}`, async () => {
      const app = await appAs(null);
      const res = await app.inject({ method: method as 'GET', url, payload: {} });
      expect(res.statusCode).toBe(401);
      await app.close();
    });
  }
});

describe('destructive and financial routes need the higher roles', () => {
  it('an admin may NOT delete a customer', async () => {
    const app = await appAs('admin');
    expect((await app.inject({ method: 'DELETE', url: '/v1/admin/customers/cus_01' })).statusCode).toBe(403);
    await app.close();
  });

  it('a super_admin may, and it is audited against their uid', async () => {
    const app = await appAs('super_admin');
    expect((await app.inject({ method: 'DELETE', url: '/v1/admin/customers/cus_01' })).statusCode).toBe(204);
    expect(repo.audit.find((a) => a.action === 'customer.delete')?.actorUid).toBe('adm_1');
    await app.close();
  });

  it('an admin may NOT decide a referral', async () => {
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/referrals/ref_01/decision', payload: { decision: 'approved' },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('a sub_admin may not read finance at all', async () => {
    const app = await appAs('sub_admin');
    expect((await app.inject({ url: '/v1/admin/cashbacks' })).statusCode).toBe(403);
    await app.close();
  });
});

describe('cashback — the money path', () => {
  it('a super_admin may set a status, recorded against their uid', async () => {
    const app = await appAs('super_admin');
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/cashbacks/cb_01/status', payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);
    expect(repo.audit.find((a) => a.action === 'cashback.status')?.actorUid).toBe('adm_1');
    await app.close();
  });

  it('rejects a status outside the allowed set', async () => {
    const app = await appAs('super_admin');
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/cashbacks/cb_01/status', payload: { status: 'whatever' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('never returns bank details, though the record holds them', async () => {
    const app = await appAs('super_admin');
    const body = JSON.stringify((await app.inject({ url: '/v1/admin/cashbacks' })).json());
    expect(body).not.toContain('123456789012');
    expect(body).not.toContain('victim@upi');
    await app.close();
  });
});

describe('partners — what the generic patch may not touch', () => {
  it('BLOCKS approvalStatus', async () => {
    // Approval has its own endpoint and permission. Allowing it here would let
    // partners.write bypass partners.approve.
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'PATCH', url: '/v1/admin/partners/prt_01', payload: { approvalStatus: 'approved' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('BLOCKS rating', async () => {
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'PATCH', url: '/v1/admin/partners/prt_01', payload: { rating: 5 },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('allows a harmless field', async () => {
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'PATCH', url: '/v1/admin/partners/prt_01', payload: { name: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('computes stats instead of trusting a client-written field', async () => {
    const app = await appAs('admin');
    const data = (await app.inject({ url: '/v1/admin/partners/prt_01/stats' })).json().data;
    expect(data.bookingsTotal).toBe(2);
    expect(data.bookingsCompleted).toBe(1);
    expect(data.rating).toBe(4);
    await app.close();
  });

  it('corrections move the partner to needs_changes and are audited', async () => {
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/partners/prt_01/corrections',
      payload: { fields: ['aadhaar', 'photo'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.approvalStatus).toBe('needs_changes');
    expect(repo.audit.find((a) => a.action === 'partner.corrections')?.detail?.['fields']).toEqual(['aadhaar', 'photo']);
    await app.close();
  });
});

describe('catalog writes need catalog.write', () => {
  it('a sub_admin may not create an area', async () => {
    const app = await appAs('sub_admin');
    const res = await app.inject({ method: 'POST', url: '/v1/admin/areas', payload: { name: 'X' } });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('an admin may, and active defaults to true', async () => {
    const app = await appAs('admin');
    const res = await app.inject({ method: 'POST', url: '/v1/admin/areas', payload: { name: 'New Area' } });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.active).toBe(true);
    await app.close();
  });
});

describe('endpoints deliberately NOT ported', () => {
  it('has no /__routes — route enumeration disclosure', async () => {
    const app = await appAs('super_admin');
    expect((await app.inject({ url: '/v1/admin/__routes' })).statusCode).toBe(404);
    await app.close();
  });

  it('has no /areas/initialize — seeding is a migration, not an HTTP route', async () => {
    const app = await appAs('super_admin');
    expect((await app.inject({ method: 'POST', url: '/v1/admin/areas/initialize' })).statusCode).toBe(404);
    await app.close();
  });
});
