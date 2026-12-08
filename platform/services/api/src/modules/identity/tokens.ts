/**
 * Access and refresh tokens. plan.md §3.6.
 *
 *   access  — JWT, 15 min, sub/role/scopes/deviceId/jti
 *   refresh — opaque, 60 days, ROTATING with reuse detection, stored hashed
 *
 * Why opaque refresh tokens rather than JWTs: a JWT cannot be revoked without a
 * server-side list, at which point it may as well be opaque. Opaque also means
 * a stolen token is useless without the database row.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { AppError, ulid } from '@eco/core';
import type { Role } from '@eco/contracts';

export const ACCESS_TTL_SECONDS = 15 * 60;
export const REFRESH_TTL_SECONDS = 60 * 24 * 60 * 60;

export interface AccessClaims {
  readonly sub: string;
  readonly role: Role;
  readonly deviceId: string;
  readonly jti: string;
  readonly scopes: readonly string[];
}

export interface TokenPair {
  readonly accessToken: string;
  readonly accessExpiresAtMs: number;
  readonly refreshToken: string;
  readonly refreshExpiresAtMs: number;
  readonly refreshTokenHash: string;
  readonly familyId: string;
}

/** SHA-256 for token lookup. Not a password hash — these are already
 *  high-entropy random values, so a slow KDF would buy nothing. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export class TokenService {
  private readonly key: Uint8Array;

  constructor(
    secret: string,
    private readonly issuer = 'ecohomely-api',
    private readonly audience = 'ecohomely-apps',
  ) {
    // A short secret is a silent downgrade of every token in the system, so
    // refuse it at construction rather than discovering it in an incident.
    if (secret.length < 32) {
      throw new AppError('INTERNAL', 500, 'JWT secret must be at least 32 characters');
    }
    this.key = new TextEncoder().encode(secret);
  }

  async issue(input: {
    userId: string;
    role: Role;
    deviceId: string;
    scopes?: readonly string[];
    familyId?: string;
    nowMs: number;
  }): Promise<TokenPair> {
    const jti = ulid(input.nowMs);
    const accessExpiresAtMs = input.nowMs + ACCESS_TTL_SECONDS * 1000;

    const accessToken = await new SignJWT({
      role: input.role,
      deviceId: input.deviceId,
      scopes: input.scopes ?? [],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(input.userId)
      .setIssuer(this.issuer)
      .setAudience(this.audience)
      .setJti(jti)
      .setIssuedAt(Math.floor(input.nowMs / 1000))
      .setExpirationTime(Math.floor(accessExpiresAtMs / 1000))
      .sign(this.key);

    const refreshToken = newOpaqueToken();

    return {
      accessToken,
      accessExpiresAtMs,
      refreshToken,
      refreshExpiresAtMs: input.nowMs + REFRESH_TTL_SECONDS * 1000,
      refreshTokenHash: hashToken(refreshToken),
      // A family spans one device's chain of rotations. Replaying any link
      // kills the whole chain.
      familyId: input.familyId ?? ulid(input.nowMs),
    };
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    let payload: JWTPayload;
    try {
      const result = await jwtVerify(token, this.key, {
        issuer: this.issuer,
        audience: this.audience,
      });
      payload = result.payload;
    } catch {
      // Never tell the caller WHY: expired, wrong signature and malformed are
      // all useful signals to an attacker.
      throw AppError.unauthenticated('Invalid or expired token');
    }

    if (typeof payload.sub !== 'string' || typeof payload.jti !== 'string') {
      throw AppError.unauthenticated('Invalid token');
    }

    return {
      sub: payload.sub,
      role: payload['role'] as Role,
      deviceId: String(payload['deviceId'] ?? ''),
      jti: payload.jti,
      scopes: Array.isArray(payload['scopes']) ? (payload['scopes'] as string[]) : [],
    };
  }
}
