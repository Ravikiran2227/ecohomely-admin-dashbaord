/**
 * Identity ports. plan.md §3.11 — every external system sits behind a port, with
 * a fake in @eco/testing. No vendor SDK type reaches a domain module.
 *
 * This matters more here than anywhere else: the OTP path currently runs on the
 * handset against MSG91 directly, with the widget token shipped in the app
 * bundle. Putting MSG91 behind SmsPort is what lets that credential move
 * server-side (closes F3) without the service knowing a vendor exists.
 */

import type { Role } from '@eco/contracts';

/** Outbound SMS. Today: MSG91. */
export interface SmsPort {
  /**
   * Send a one-time code. The service generates the code — the adapter must
   * never invent one, or the stored hash and the delivered code diverge.
   */
  sendOtp(input: { phone: string; code: string; purpose: string }): Promise<void>;
}

/** Where pending OTPs live. Today: Redis with TTL. */
export interface OtpStore {
  put(requestId: string, record: OtpRecord, ttlSeconds: number): Promise<void>;
  get(requestId: string): Promise<OtpRecord | null>;
  /** Replace atomically; used to increment attempts. */
  update(requestId: string, record: OtpRecord): Promise<void>;
  delete(requestId: string): Promise<void>;
  /**
   * Per-phone send counter for rate limiting (§3.8: 3 per 10 min per phone).
   * Returns the count AFTER incrementing.
   */
  incrementSendCount(phone: string, windowSeconds: number): Promise<number>;
}

export interface OtpRecord {
  readonly phone: string;
  readonly purpose: string;
  /** SHA-256 of the code. The plaintext code is never stored — that is F6. */
  readonly codeHash: string;
  readonly expiresAtMs: number;
  readonly attempts: number;
  readonly deviceId: string | null;
}

/** Mints Firebase custom tokens so apps can read their own realtime documents. */
export interface TokenMinter {
  mintCustomToken(uid: string, claims: Readonly<Record<string, unknown>>): Promise<string>;
}

/** Looks up (or creates) the platform user behind a phone number. */
export interface UserDirectory {
  /**
   * MUST return the EXISTING document id for a known phone number.
   *
   * security/AUTH-DESIGN.md: if a new uid is minted for an existing user, every
   * booking, invoice and wallet balance they own becomes unreachable, because
   * Firestore documents are keyed by that id.
   */
  findOrCreateByPhone(phone: string): Promise<DirectoryUser>;
  findById(userId: string): Promise<DirectoryUser | null>;
  setMpinHash(userId: string, hash: string): Promise<void>;
}

export interface DirectoryUser {
  readonly id: string;
  readonly phone: string;
  readonly role: Role;
  readonly mpinHash: string | null;
  readonly areas: readonly string[];
  readonly cities: readonly string[];
}

/** Refresh tokens: rotating, hashed at rest, with reuse detection (§3.6). */
export interface RefreshTokenStore {
  save(record: RefreshRecord): Promise<void>;
  findByHash(tokenHash: string): Promise<RefreshRecord | null>;
  /** Marks one token used and returns whether it had already been used. */
  markUsed(tokenHash: string): Promise<{ alreadyUsed: boolean }>;
  /** Reuse detection: one replayed token invalidates the whole family. */
  revokeFamily(familyId: string): Promise<void>;
  revokeAllForUser(userId: string): Promise<void>;
}

export interface RefreshRecord {
  readonly tokenHash: string;
  readonly familyId: string;
  readonly userId: string;
  readonly deviceId: string;
  readonly expiresAtMs: number;
  readonly usedAtMs: number | null;
}

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
