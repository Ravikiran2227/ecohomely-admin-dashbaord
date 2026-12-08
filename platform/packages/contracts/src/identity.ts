/**
 * Identity contracts. plan.md §3.4 module 1, §3.6.
 *
 * These are the schemas for the work security/AUTH-DESIGN.md describes: moving
 * OTP verification server-side and issuing a Firebase custom token, which is
 * the prerequisite for every security rule in security/firestore.rules.target.
 *
 * Two findings from the audit are closed by this contract shape:
 *   F6 — the server never returns an OTP, and OTPs are stored hashed in Redis
 *        rather than as plaintext Firestore documents keyed by phone number.
 *   F4 — the MPIN never crosses the wire in plaintext; the client sends an
 *        HMAC and the server stores Argon2id (§3.6).
 */

import { z } from 'zod';
import { strict, PhoneSchema, IsoDateTimeSchema } from './common.js';

export const RoleSchema = z.enum(['guest', 'customer', 'partner', 'admin', 'super_admin']);
export type Role = z.infer<typeof RoleSchema>;

// --- OTP ---------------------------------------------------------------------

export const OtpSendRequestSchema = strict({
  phone: PhoneSchema,
  purpose: z.enum(['login', 'register', 'change_phone', 'verify_email']).default('login'),
});

/**
 * Deliberately returns no OTP and no indication of whether the number is
 * registered. Both would be account-enumeration oracles.
 */
export const OtpSendResponseSchema = strict({
  requestId: z.string().min(8).max(128),
  expiresAt: IsoDateTimeSchema,
  resendAfterSeconds: z.number().int().positive(),
  /** How many digits to render. The app must not hardcode this. */
  digits: z.number().int().min(4).max(8),
});

export const OtpVerifyRequestSchema = strict({
  requestId: z.string().min(8).max(128),
  code: z.string().regex(/^\d{4,8}$/),
  deviceId: z.string().min(8).max(128),
});

export const SessionSchema = strict({
  accessToken: z.string(),
  /** 15 minutes (§3.6). */
  accessExpiresAt: IsoDateTimeSchema,
  refreshToken: z.string(),
  refreshExpiresAt: IsoDateTimeSchema,
  /**
   * Minted with narrow claims so the app may subscribe to its own realtime
   * documents only (§3.6 step 2, §3.10).
   */
  firebaseCustomToken: z.string(),
  role: RoleSchema,
  userId: z.string(),
  /** True when the account has no MPIN yet, so the app routes to set-up. */
  requiresMpinSetup: z.boolean(),
});

// --- MPIN --------------------------------------------------------------------

/**
 * §3.6 step 3: "never leaves the device as plaintext: client sends
 * HMAC(mpin, deviceSalt); server stores Argon2id".
 *
 * Today both apps write the MPIN to Firestore in clear and compare it on the
 * handset (F4). This replaces that entirely.
 */
export const MpinProofSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, 'must be a hex HMAC-SHA256 digest');

export const MpinSetRequestSchema = strict({
  proof: MpinProofSchema,
  deviceId: z.string().min(8).max(128),
});

export const MpinLoginRequestSchema = strict({
  userId: z.string(),
  proof: MpinProofSchema,
  deviceId: z.string().min(8).max(128),
});

/** 5 attempts then a 15-minute lockout, then forced OTP re-verification (§3.6). */
export const MpinLockoutSchema = strict({
  attemptsRemaining: z.number().int().min(0),
  lockedUntil: IsoDateTimeSchema.nullable(),
});

// --- session lifecycle -------------------------------------------------------

export const RefreshRequestSchema = strict({
  refreshToken: z.string(),
  deviceId: z.string().min(8).max(128),
});

export const LogoutRequestSchema = strict({
  refreshToken: z.string().optional(),
  allDevices: z.boolean().default(false),
});

export type OtpSendRequest = z.infer<typeof OtpSendRequestSchema>;
export type OtpVerifyRequest = z.infer<typeof OtpVerifyRequestSchema>;
export type Session = z.infer<typeof SessionSchema>;
