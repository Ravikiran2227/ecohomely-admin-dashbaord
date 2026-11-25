/**
 * Admin authentication and authorisation guard. plan.md §3.6, §11.
 *
 * Stage 3 ports the 40 legacy admin routes, every one of which currently has
 * NO authentication at all (finding S3). This is the guard each ported route
 * goes behind.
 *
 * Two things it does that the legacy API did not:
 *   - verifies a real Firebase ID token rather than comparing a plaintext
 *     password read from a world-readable collection
 *   - re-asserts the role from the token's custom claims on EVERY request,
 *     so a client cannot assert its own permissions (finding S6: RBAC was
 *     enforced only in React)
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { getAuth } from 'firebase-admin/auth';
import type { App } from 'firebase-admin/app';
import { AppError } from '@eco/core';

export type AdminRole = 'sub_admin' | 'admin' | 'super_admin';

export interface AdminPrincipal {
  readonly uid: string;
  readonly email: string | null;
  readonly role: AdminRole;
  readonly rank: number;
  readonly areas: readonly string[];
  readonly cities: readonly string[];
}

const RANK: Record<AdminRole, number> = { sub_admin: 1, admin: 2, super_admin: 3 };

/** Permission matrix, mirroring dashbord/src/config/rbac.js. */
const PERMISSIONS: Record<string, AdminRole> = {
  'dashboard.read': 'sub_admin',
  'customers.read': 'sub_admin',
  'customers.write': 'admin',
  'customers.delete': 'super_admin',
  'partners.read': 'sub_admin',
  'partners.write': 'admin',
  'partners.approve': 'admin',
  'partners.delete': 'super_admin',
  'bookings.read': 'sub_admin',
  'bookings.write': 'admin',
  'finance.read': 'admin',
  'finance.write': 'super_admin',
  'catalog.write': 'admin',
  'moderation.write': 'admin',
  'assistance.read': 'sub_admin',
  'assistance.write': 'admin',
};

declare module 'fastify' {
  interface FastifyRequest {
    admin?: AdminPrincipal;
  }
}

function roleFromClaims(claims: Record<string, unknown>): AdminRole | null {
  if (claims['superAdmin'] === true || claims['role'] === 'super_admin') return 'super_admin';
  if (claims['admin'] === true || claims['role'] === 'admin') return 'admin';
  if (claims['role'] === 'sub_admin') return 'sub_admin';
  return null;
}

/**
 * Verify the bearer token and attach the principal.
 *
 * Responses are deliberately vague — "Unauthorized", never "no such admin" or
 * "wrong password". A precise message turns this endpoint into an oracle for
 * enumerating valid accounts.
 */
export function makeRequireAdmin(app: App) {
  return async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw AppError.unauthenticated();
    }

    const token = header.slice(7).trim();
    if (!token) throw AppError.unauthenticated();

    let decoded;
    try {
      // checkRevoked: true so disabling an admin takes effect immediately
      // rather than whenever their token happens to expire (up to an hour).
      decoded = await getAuth(app).verifyIdToken(token, true);
    } catch {
      throw AppError.unauthenticated();
    }

    const role = roleFromClaims(decoded as unknown as Record<string, unknown>);
    if (!role) throw AppError.forbidden();

    req.admin = {
      uid: decoded.uid,
      email: decoded.email ?? null,
      role,
      rank: RANK[role],
      areas: Array.isArray(decoded['areas']) ? (decoded['areas'] as string[]) : [],
      cities: Array.isArray(decoded['cities']) ? (decoded['cities'] as string[]) : [],
    };

    void reply; // nothing to send on success
  };
}

/**
 * Require a named permission.
 *
 *   preHandler: [requireAdmin, requirePermission('partners.approve')]
 *
 * The permission name is checked against the table above rather than a role
 * being hardcoded at each route, so changing who may approve a partner is one
 * edit rather than forty.
 */
export function requirePermission(permission: string) {
  const needed = PERMISSIONS[permission];
  if (!needed) {
    // A typo in a permission name must fail loudly at startup, not silently
    // allow everyone through at runtime.
    throw new Error(`Unknown permission: ${permission}`);
  }

  return async function check(req: FastifyRequest): Promise<void> {
    if (!req.admin) throw AppError.unauthenticated();
    if (req.admin.rank < RANK[needed]) throw AppError.forbidden();
  };
}

export const __internals = { roleFromClaims, PERMISSIONS, RANK };
