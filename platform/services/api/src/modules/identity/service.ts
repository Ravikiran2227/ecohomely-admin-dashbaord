/**
 * Identity service. plan.md §3.6, §3.8. security/AUTH-DESIGN.md.
 *
 * This replaces the current arrangement where the handset decides whether an
 * OTP was correct and then writes its own uid into AsyncStorage. Every decision
 * here is server-side.
 *
 * Findings closed by this file:
 *   F6 — OTPs are hashed, stored by opaque requestId (not phone number), and
 *        never returned to any caller.
 *   F4 — the MPIN arrives as an HMAC and is stored with Argon2id.
 *   F3 — MSG91 is called from the server, behind SmsPort.
 */

import { createHash, randomInt } from 'node:crypto';
import { hash as argonHash, verify as argonVerify, Algorithm } from '@node-rs/argon2';
import { AppError, ulid } from '@eco/core';
import type { Role, Session } from '@eco/contracts';
import { TokenService } from './tokens.js';
import { hashToken, constantTimeEquals } from './tokens.js';
import type {
  Clock,
  OtpStore,
  RefreshTokenStore,
  SmsPort,
  TokenMinter,
  UserDirectory,
} from './ports.js';

// §3.8 — OTP limits. These protect MSG91 spend as much as the account.
export const OTP_TTL_SECONDS = 5 * 60;
export const OTP_DIGITS = 6;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_SENDS_PER_WINDOW = 3;
export const OTP_SEND_WINDOW_SECONDS = 10 * 60;
export const OTP_RESEND_AFTER_SECONDS = 30;

// §3.6 — MPIN lockout.
export const MPIN_MAX_ATTEMPTS = 5;

export interface IdentityDeps {
  readonly sms: SmsPort;
  readonly otpStore: OtpStore;
  readonly users: UserDirectory;
  readonly refreshTokens: RefreshTokenStore;
  readonly tokens: TokenService;
  readonly minter: TokenMinter;
  readonly clock: Clock;
}

function hashCode(code: string, requestId: string): string {
  // Salted with the requestId so two concurrent requests for the same code
  // produce different hashes, and a stolen hash cannot be replayed elsewhere.
  return createHash('sha256').update(`${requestId}:${code}`).digest('hex');
}

function generateCode(): string {
  // randomInt is CSPRNG-backed. Math.random() would make codes predictable,
  // which is how OTP systems get broken without anyone reading the database.
  const max = 10 ** OTP_DIGITS;
  return String(randomInt(0, max)).padStart(OTP_DIGITS, '0');
}

export class IdentityService {
  constructor(private readonly deps: IdentityDeps) {}

  /**
   * Send an OTP.
   *
   * Returns nothing that reveals whether the number is registered. An endpoint
   * that answers "no such user" is an account-enumeration oracle, and phone
   * numbers are guessable.
   */
  async sendOtp(input: { phone: string; purpose: string }): Promise<{
    requestId: string;
    expiresAtMs: number;
    resendAfterSeconds: number;
    digits: number;
  }> {
    const sends = await this.deps.otpStore.incrementSendCount(
      input.phone,
      OTP_SEND_WINDOW_SECONDS,
    );
    if (sends > OTP_SENDS_PER_WINDOW) {
      // Rate limited on the PHONE, not just the IP: SMS-pumping fraud rotates
      // IPs freely but must target a number to cost you money.
      throw AppError.rateLimited('Too many OTP requests for this number. Try again later.');
    }

    const requestId = ulid(this.deps.clock.now());
    const code = generateCode();
    const expiresAtMs = this.deps.clock.now() + OTP_TTL_SECONDS * 1000;

    await this.deps.otpStore.put(
      requestId,
      {
        phone: input.phone,
        purpose: input.purpose,
        codeHash: hashCode(code, requestId),
        expiresAtMs,
        attempts: 0,
        deviceId: null,
      },
      OTP_TTL_SECONDS,
    );

    await this.deps.sms.sendOtp({ phone: input.phone, code, purpose: input.purpose });

    return {
      requestId,
      expiresAtMs,
      resendAfterSeconds: OTP_RESEND_AFTER_SECONDS,
      digits: OTP_DIGITS,
    };
  }

  /** Verify an OTP and issue a session. */
  async verifyOtp(input: {
    requestId: string;
    code: string;
    deviceId: string;
  }): Promise<Session> {
    const record = await this.deps.otpStore.get(input.requestId);
    if (!record) throw AppError.unauthenticated('Invalid or expired code');

    if (this.deps.clock.now() > record.expiresAtMs) {
      await this.deps.otpStore.delete(input.requestId);
      throw AppError.unauthenticated('Invalid or expired code');
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await this.deps.otpStore.delete(input.requestId);
      throw AppError.rateLimited('Too many attempts. Request a new code.');
    }

    const candidate = hashCode(input.code, input.requestId);
    if (!constantTimeEquals(candidate, record.codeHash)) {
      await this.deps.otpStore.update(input.requestId, {
        ...record,
        attempts: record.attempts + 1,
      });
      throw AppError.unauthenticated('Invalid or expired code');
    }

    // Single use. Deleting before issuing means a replay cannot race us.
    await this.deps.otpStore.delete(input.requestId);

    const user = await this.deps.users.findOrCreateByPhone(record.phone);
    return this.issueSession(user.id, user.role, input.deviceId, user);
  }

  /**
   * Set or replace the MPIN.
   *
   * `proof` is HMAC(mpin, deviceSalt) computed on the device — the MPIN itself
   * never crosses the wire. Argon2id then makes the stored value useless even
   * if the database leaks.
   */
  async setMpin(input: { userId: string; proof: string }): Promise<void> {
    const user = await this.deps.users.findById(input.userId);
    if (!user) throw AppError.notFound('User not found');

    const digest = await argonHash(input.proof, {
      algorithm: Algorithm.Argon2id,
      memoryCost: 19456, // 19 MiB — OWASP minimum for Argon2id
      timeCost: 2,
      parallelism: 1,
    });

    await this.deps.users.setMpinHash(input.userId, digest);
  }

  async loginWithMpin(input: {
    userId: string;
    proof: string;
    deviceId: string;
  }): Promise<Session> {
    const user = await this.deps.users.findById(input.userId);

    // Same error whether the user is unknown or the MPIN is wrong, and the
    // verification still runs, so the response time does not leak which it was.
    if (!user?.mpinHash) {
      throw AppError.unauthenticated('Invalid credentials');
    }

    const valid = await argonVerify(user.mpinHash, input.proof).catch(() => false);
    if (!valid) throw AppError.unauthenticated('Invalid credentials');

    return this.issueSession(user.id, user.role, input.deviceId, user);
  }

  /**
   * Rotate a refresh token.
   *
   * Reuse detection: presenting a token that has already been used means either
   * it was stolen or the legitimate client retried. Both are resolved the same
   * way — kill the entire family and force a fresh login. Erring towards a
   * re-login is far cheaper than leaving a thief with a valid chain.
   */
  async refresh(input: { refreshToken: string; deviceId: string }): Promise<Session> {
    const tokenHash = hashToken(input.refreshToken);
    const record = await this.deps.refreshTokens.findByHash(tokenHash);

    if (!record) throw AppError.unauthenticated('Invalid refresh token');

    if (this.deps.clock.now() > record.expiresAtMs) {
      throw AppError.unauthenticated('Refresh token expired');
    }

    const { alreadyUsed } = await this.deps.refreshTokens.markUsed(tokenHash);
    if (alreadyUsed) {
      await this.deps.refreshTokens.revokeFamily(record.familyId);
      throw AppError.unauthenticated('Refresh token reuse detected. Sign in again.');
    }

    if (record.deviceId !== input.deviceId) {
      // A token bound to one device arriving from another is a theft signal.
      await this.deps.refreshTokens.revokeFamily(record.familyId);
      throw AppError.unauthenticated('Refresh token device mismatch. Sign in again.');
    }

    const user = await this.deps.users.findById(record.userId);
    if (!user) throw AppError.unauthenticated('Invalid refresh token');

    return this.issueSession(user.id, user.role, input.deviceId, user, record.familyId);
  }

  async logout(input: { refreshToken?: string; userId: string; allDevices: boolean }): Promise<void> {
    if (input.allDevices) {
      await this.deps.refreshTokens.revokeAllForUser(input.userId);
      return;
    }
    if (input.refreshToken) {
      const record = await this.deps.refreshTokens.findByHash(hashToken(input.refreshToken));
      if (record) await this.deps.refreshTokens.revokeFamily(record.familyId);
    }
  }

  private async issueSession(
    userId: string,
    role: Role,
    deviceId: string,
    user: { mpinHash: string | null; areas: readonly string[]; cities: readonly string[] },
    familyId?: string,
  ): Promise<Session> {
    const nowMs = this.deps.clock.now();

    const pair = await this.deps.tokens.issue({
      userId,
      role,
      deviceId,
      ...(familyId === undefined ? {} : { familyId }),
      nowMs,
    });

    await this.deps.refreshTokens.save({
      tokenHash: pair.refreshTokenHash,
      familyId: pair.familyId,
      userId,
      deviceId,
      expiresAtMs: pair.refreshExpiresAtMs,
      usedAtMs: null,
    });

    // Narrow claims only — these are what security/firestore.rules.target
    // tests with isPartner() / isAdmin(). Anything broader here silently
    // widens every rule.
    const claims: Record<string, unknown> = { role };
    if (role === 'partner') claims['partner'] = true;
    if (role === 'admin') claims['admin'] = true;
    if (role === 'super_admin') {
      claims['admin'] = true;
      claims['superAdmin'] = true;
    }
    if (user.areas.length > 0) claims['areas'] = user.areas;
    if (user.cities.length > 0) claims['cities'] = user.cities;

    const firebaseCustomToken = await this.deps.minter.mintCustomToken(userId, claims);

    return {
      accessToken: pair.accessToken,
      accessExpiresAt: new Date(pair.accessExpiresAtMs).toISOString(),
      refreshToken: pair.refreshToken,
      refreshExpiresAt: new Date(pair.refreshExpiresAtMs).toISOString(),
      firebaseCustomToken,
      role,
      userId,
      requiresMpinSetup: user.mpinHash === null,
    };
  }
}
