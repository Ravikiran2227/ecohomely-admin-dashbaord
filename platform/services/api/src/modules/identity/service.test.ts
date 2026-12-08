/**
 * Identity service tests.
 *
 * These assert the SECURITY properties, not just the happy path — each one maps
 * to a finding from the audit or a rule in plan.md §3.6 / §3.8.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { IdentityService, OTP_MAX_ATTEMPTS, OTP_SENDS_PER_WINDOW, OTP_TTL_SECONDS } from './service.js';
import { TokenService } from './tokens.js';
import {
  FakeClock,
  FakeOtpStore,
  FakeRefreshStore,
  FakeSms,
  FakeTokenMinter,
  FakeUserDirectory,
} from './fakes.js';

const SECRET = 'test-secret-that-is-definitely-long-enough';
const PHONE = '+919876543210';
const DEVICE = 'device-abc-123';

let sms: FakeSms;
let otpStore: FakeOtpStore;
let users: FakeUserDirectory;
let refreshTokens: FakeRefreshStore;
let minter: FakeTokenMinter;
let clock: FakeClock;
let service: IdentityService;
let tokens: TokenService;

beforeEach(() => {
  sms = new FakeSms();
  otpStore = new FakeOtpStore();
  users = new FakeUserDirectory();
  refreshTokens = new FakeRefreshStore();
  minter = new FakeTokenMinter();
  clock = new FakeClock();
  tokens = new TokenService(SECRET);
  service = new IdentityService({ sms, otpStore, users, refreshTokens, tokens, minter, clock });
});

async function login(phone = PHONE) {
  const sent = await service.sendOtp({ phone, purpose: 'login' });
  const code = sms.lastCode() as string;
  return service.verifyOtp({ requestId: sent.requestId, code, deviceId: DEVICE });
}

describe('OTP send', () => {
  it('never returns the code to the caller (F6)', async () => {
    const result = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    expect(JSON.stringify(result)).not.toContain(sms.lastCode() as string);
    expect(result).not.toHaveProperty('code');
    expect(result).not.toHaveProperty('otp');
  });

  it('stores the code hashed, never in plaintext (F6)', async () => {
    const result = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    const record = await otpStore.get(result.requestId);
    expect(record).not.toBeNull();
    expect(record?.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(record)).not.toContain(sms.lastCode() as string);
  });

  it('keys the record by an opaque requestId, not the phone number (F6)', async () => {
    const result = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    // The old design used the phone number as the document id, which made
    // every live OTP directly enumerable.
    expect(result.requestId).not.toContain(PHONE);
    expect(await otpStore.get(PHONE)).toBeNull();
  });

  it('generates a different code each time', async () => {
    await service.sendOtp({ phone: PHONE, purpose: 'login' });
    otpStore.resetCounters();
    await service.sendOtp({ phone: PHONE, purpose: 'login' });
    expect(sms.sent[0]?.code).not.toBe(sms.sent[1]?.code);
  });

  it('rate limits per phone number (§3.8)', async () => {
    for (let i = 0; i < OTP_SENDS_PER_WINDOW; i += 1) {
      await service.sendOtp({ phone: PHONE, purpose: 'login' });
    }
    await expect(service.sendOtp({ phone: PHONE, purpose: 'login' })).rejects.toMatchObject({
      status: 429,
    });
    // One SMS per allowed send, none for the rejected one.
    expect(sms.sent).toHaveLength(OTP_SENDS_PER_WINDOW);
  });
});

describe('OTP verify', () => {
  it('issues a session with a Firebase custom token', async () => {
    const session = await login();
    expect(session.accessToken).toBeTruthy();
    expect(session.refreshToken).toBeTruthy();
    expect(session.firebaseCustomToken).toContain('fake-custom-token:');
    expect(session.requiresMpinSetup).toBe(true);
  });

  it('rejects a wrong code and counts the attempt', async () => {
    const sent = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    await expect(
      service.verifyOtp({ requestId: sent.requestId, code: '000000', deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });
    expect((await otpStore.get(sent.requestId))?.attempts).toBe(1);
  });

  it('locks out after the attempt limit', async () => {
    const sent = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
      await service
        .verifyOtp({ requestId: sent.requestId, code: '000000', deviceId: DEVICE })
        .catch(() => undefined);
    }
    await expect(
      service.verifyOtp({ requestId: sent.requestId, code: '000000', deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it('cannot be used twice', async () => {
    const sent = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    const code = sms.lastCode() as string;
    await service.verifyOtp({ requestId: sent.requestId, code, deviceId: DEVICE });
    await expect(
      service.verifyOtp({ requestId: sent.requestId, code, deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('expires', async () => {
    const sent = await service.sendOtp({ phone: PHONE, purpose: 'login' });
    const code = sms.lastCode() as string;
    clock.advance((OTP_TTL_SECONDS + 1) * 1000);
    await expect(
      service.verifyOtp({ requestId: sent.requestId, code, deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('reuses the existing user id for a known phone (AUTH-DESIGN)', async () => {
    // The critical migration property: minting a NEW uid for an existing user
    // orphans every booking, invoice and wallet balance they own.
    users.seed({
      id: 'existing-user-doc-id',
      phone: PHONE,
      role: 'customer',
      mpinHash: null,
      areas: [],
      cities: [],
    });
    const session = await login();
    expect(session.userId).toBe('existing-user-doc-id');
    expect(minter.minted.at(-1)?.uid).toBe('existing-user-doc-id');
  });
});

describe('custom token claims', () => {
  it('gives a customer no elevated claims', async () => {
    await login();
    expect(minter.minted.at(-1)?.claims).toEqual({ role: 'customer' });
  });

  it('marks a partner', async () => {
    users.seed({ id: 'p1', phone: PHONE, role: 'partner', mpinHash: null, areas: [], cities: [] });
    await login();
    expect(minter.minted.at(-1)?.claims).toMatchObject({ partner: true });
  });

  it('gives a super admin both admin and superAdmin', async () => {
    users.seed({
      id: 'sa1', phone: PHONE, role: 'super_admin', mpinHash: null, areas: [], cities: [],
    });
    await login();
    expect(minter.minted.at(-1)?.claims).toMatchObject({ admin: true, superAdmin: true });
  });
});

describe('MPIN', () => {
  const PROOF = 'a'.repeat(64);

  it('stores an Argon2id hash, never the proof (F4)', async () => {
    const session = await login();
    await service.setMpin({ userId: session.userId, proof: PROOF });
    const user = await users.findById(session.userId);
    expect(user?.mpinHash).toMatch(/^\$argon2id\$/);
    expect(user?.mpinHash).not.toContain(PROOF);
  });

  it('signs in with the right proof', async () => {
    const session = await login();
    await service.setMpin({ userId: session.userId, proof: PROOF });
    const next = await service.loginWithMpin({
      userId: session.userId, proof: PROOF, deviceId: DEVICE,
    });
    expect(next.accessToken).toBeTruthy();
    expect(next.requiresMpinSetup).toBe(false);
  });

  it('rejects the wrong proof', async () => {
    const session = await login();
    await service.setMpin({ userId: session.userId, proof: PROOF });
    await expect(
      service.loginWithMpin({ userId: session.userId, proof: 'b'.repeat(64), deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('gives the same error for an unknown user as for a wrong proof', async () => {
    const unknown = await service
      .loginWithMpin({ userId: 'nobody', proof: PROOF, deviceId: DEVICE })
      .catch((e: { message: string }) => e.message);
    const session = await login();
    await service.setMpin({ userId: session.userId, proof: PROOF });
    const wrong = await service
      .loginWithMpin({ userId: session.userId, proof: 'b'.repeat(64), deviceId: DEVICE })
      .catch((e: { message: string }) => e.message);
    expect(unknown).toBe(wrong);
  });
});

describe('refresh rotation', () => {
  it('returns a new refresh token each time', async () => {
    const session = await login();
    const next = await service.refresh({ refreshToken: session.refreshToken, deviceId: DEVICE });
    expect(next.refreshToken).not.toBe(session.refreshToken);
  });

  it('detects reuse and kills the whole family (§3.6)', async () => {
    const session = await login();
    await service.refresh({ refreshToken: session.refreshToken, deviceId: DEVICE });

    // Replaying the first token is the theft signal.
    await expect(
      service.refresh({ refreshToken: session.refreshToken, deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });

    // And the rotated token is dead too — the thief gains nothing.
    expect(refreshTokens.size()).toBe(0);
  });

  it('rejects a token presented from a different device', async () => {
    const session = await login();
    await expect(
      service.refresh({ refreshToken: session.refreshToken, deviceId: 'other-device' }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('rejects an unknown token', async () => {
    await expect(
      service.refresh({ refreshToken: 'made-up', deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });
  });
});

describe('logout', () => {
  it('revokes every device when asked', async () => {
    const session = await login();
    await service.logout({ userId: session.userId, allDevices: true });
    expect(refreshTokens.size()).toBe(0);
    await expect(
      service.refresh({ refreshToken: session.refreshToken, deviceId: DEVICE }),
    ).rejects.toMatchObject({ status: 401 });
  });
});

describe('access tokens', () => {
  it('verifies a freshly issued token', async () => {
    const session = await login();
    const claims = await tokens.verifyAccess(session.accessToken);
    expect(claims.sub).toBe(session.userId);
    expect(claims.deviceId).toBe(DEVICE);
  });

  it('rejects a token signed with another secret', async () => {
    const session = await login();
    const other = new TokenService('a-completely-different-secret-value-here');
    await expect(other.verifyAccess(session.accessToken)).rejects.toMatchObject({ status: 401 });
  });

  it('refuses a short signing secret at construction', () => {
    expect(() => new TokenService('too-short')).toThrow(/at least 32/);
  });
});
