/**
 * Admin routes tests. plan.md §6: "every endpoint has at least one happy-path
 * and one authz-denied test."
 *
 * The authz tests matter more than the happy paths here. Every one of these
 * routes replaces a legacy route with NO authentication (finding S3), and the
 * dashboard enforced RBAC only in React (S6). These assert the server does it.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { installErrorHandling } from '../../errors.js';
import { registerAdminRoutes } from './routes.js';
import { MemoryAdminRepository } from './repository.js';
import type { AdminRole } from './guard.js';

const customers = [
  { id: 'cus_01', name: 'Customer A', phone: '+919999900001', email: null, city: 'Visakhapatnam', blocked: false, createdAt: null },
  { id: 'cus_02', name: 'Customer B', phone: '+919999900002', email: null, city: 'Visakhapatnam', blocked: false, createdAt: null },
];
const partners = [
  { id: 'prt_01', name: 'Partner A', phone: '+919999800001', approvalStatus: 'pending' as const, profession: 'Plumber', rating: null, areas: ['MVP'], createdAt: null },
];

let repo: MemoryAdminRepository;

/** Build the app with a stubbed principal — the token path is tested in guard.test. */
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
    req.admin = { uid: 'adm_1', email: 'a@example.invalid', role, rank: RANK[role], areas: [], cities: [] };
  };

  await app.register(
    async (i) => { await registerAdminRoutes(i, { repo, requireAdmin: requireAdmin as never }); },
    { prefix: '/v1' },
  );
  await app.ready();
  return app;
}

beforeEach(() => {
  repo = new MemoryAdminRepository({ customers: [...customers], partners: [...partners] });
});

describe('every admin route rejects an unauthenticated caller', () => {
  const routes: Array<[string, string]> = [
    ['GET', '/v1/admin/me'],
    ['GET', '/v1/admin/customers'],
    ['GET', '/v1/admin/customers/cus_01'],
    ['PATCH', '/v1/admin/customers/cus_01'],
    ['GET', '/v1/admin/partners'],
    ['GET', '/v1/admin/partners/prt_01'],
    ['POST', '/v1/admin/partners/prt_01/approval'],
    ['GET', '/v1/admin/dashboard/kpis'],
  ];

  for (const [method, url] of routes) {
    it(`${method} ${url} → 401`, async () => {
      const app = await appAs(null);
      const res = await app.inject({ method: method as 'GET', url, payload: {} });
      expect(res.statusCode).toBe(401);
      await app.close();
    });
  }
});

describe('permissions are enforced by rank', () => {
  it('a sub_admin may READ customers', async () => {
    const app = await appAs('sub_admin');
    expect((await app.inject({ url: '/v1/admin/customers' })).statusCode).toBe(200);
    await app.close();
  });

  it('a sub_admin may NOT write customers', async () => {
    const app = await appAs('sub_admin');
    const res = await app.inject({
      method: 'PATCH', url: '/v1/admin/customers/cus_01', payload: { blocked: true },
    });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('a sub_admin may NOT approve a partner', async () => {
    const app = await appAs('sub_admin');
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/partners/prt_01/approval', payload: { decision: 'approved' },
    });
    expect(res.statusCode).toBe(403);
    // And nothing changed.
    expect((await repo.getPartner('prt_01'))?.approvalStatus).toBe('pending');
    await app.close();
  });

  it('an admin may approve a partner', async () => {
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'POST', url: '/v1/admin/partners/prt_01/approval', payload: { decision: 'approved' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.approvalStatus).toBe('approved');
    await app.close();
  });
});

describe('the approver is recorded from the token, not the body', () => {
  it('records the authenticated uid', async () => {
    const app = await appAs('admin');
    await app.inject({
      method: 'POST', url: '/v1/admin/partners/prt_01/approval',
      // A body trying to attribute the decision to someone else.
      payload: { decision: 'approved', actorUid: 'somebody-else' },
    });
    // Rejected outright: actorUid is not in the schema, and unknown keys are
    // refused rather than stripped (§3.7).
    expect(repo.approvals).toHaveLength(0);
    await app.close();
  });

  it('records the real uid on a valid request', async () => {
    const app = await appAs('admin');
    await app.inject({
      method: 'POST', url: '/v1/admin/partners/prt_01/approval', payload: { decision: 'rejected' },
    });
    expect(repo.approvals[0]?.actorUid).toBe('adm_1');
    await app.close();
  });
});

describe('input is an allowlist, not a pass-through', () => {
  it('rejects a field that is not in the patch schema', async () => {
    const app = await appAs('admin');
    // The legacy PUT /users/:id wrote whatever body it was given.
    const res = await app.inject({
      method: 'PATCH', url: '/v1/admin/customers/cus_01',
      payload: { blocked: true, role: 'super_admin' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('applies a valid patch', async () => {
    const app = await appAs('admin');
    const res = await app.inject({
      method: 'PATCH', url: '/v1/admin/customers/cus_01', payload: { blocked: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.blocked).toBe(true);
    await app.close();
  });
});

describe('responses carry only what the schema allows', () => {
  it('never leaks a password field even if the record has one', async () => {
    // How S5 happened: /admin/login spread the document and returned the
    // password. Serialisation is now an allowlist.
    repo = new MemoryAdminRepository({
      customers: [{ ...customers[0], password: 'hunter2' } as never],
      partners: [],
    });
    const app = await appAs('admin');
    const res = await app.inject({ url: '/v1/admin/customers/cus_01' });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json())).not.toContain('hunter2');
    await app.close();
  });

  it('is never cached', async () => {
    const app = await appAs('admin');
    const res = await app.inject({ url: '/v1/admin/customers' });
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });
});

describe('/v1/admin/me reflects the token', () => {
  it('returns the caller role', async () => {
    const app = await appAs('super_admin');
    const res = await app.inject({ url: '/v1/admin/me' });
    expect(res.json().data.role).toBe('super_admin');
    await app.close();
  });
});
