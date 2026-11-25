/**
 * In-memory fakes. plan.md §3.11 ("a fake implementation in @eco/testing"), §6.
 *
 * These let the identity service be tested end-to-end with no Redis, no
 * Firebase and no SMS spend — which is the point of the ports. They will move
 * to @eco/testing once that package exists.
 */

import type {
  Clock,
  DirectoryUser,
  OtpRecord,
  OtpStore,
  RefreshRecord,
  RefreshTokenStore,
  SmsPort,
  TokenMinter,
  UserDirectory,
} from './ports.js';
import type { Role } from '@eco/contracts';

export class FakeClock implements Clock {
  // Defaults to REAL now, not a fixed date. JWTs are issued against this clock
  // but verified by `jose` against the real one, so a hardcoded start makes
  // every freshly issued token look expired once that date passes — which is
  // exactly what happened on 2026-11-18. Tests that need to move time still
  // call advance(); they just start from now.
  constructor(private current = Date.now()) {}
  now(): number {
    return this.current;
  }
  advance(ms: number): void {
    this.current += ms;
  }
}

export class FakeSms implements SmsPort {
  readonly sent: Array<{ phone: string; code: string; purpose: string }> = [];
  async sendOtp(input: { phone: string; code: string; purpose: string }): Promise<void> {
    this.sent.push(input);
  }
  lastCode(): string | undefined {
    return this.sent.at(-1)?.code;
  }
}

export class FakeOtpStore implements OtpStore {
  private records = new Map<string, OtpRecord>();
  private counters = new Map<string, number>();

  async put(requestId: string, record: OtpRecord): Promise<void> {
    this.records.set(requestId, record);
  }
  async get(requestId: string): Promise<OtpRecord | null> {
    return this.records.get(requestId) ?? null;
  }
  async update(requestId: string, record: OtpRecord): Promise<void> {
    this.records.set(requestId, record);
  }
  async delete(requestId: string): Promise<void> {
    this.records.delete(requestId);
  }
  async incrementSendCount(phone: string): Promise<number> {
    const next = (this.counters.get(phone) ?? 0) + 1;
    this.counters.set(phone, next);
    return next;
  }
  resetCounters(): void {
    this.counters.clear();
  }
}

export class FakeTokenMinter implements TokenMinter {
  readonly minted: Array<{ uid: string; claims: Record<string, unknown> }> = [];
  async mintCustomToken(uid: string, claims: Readonly<Record<string, unknown>>): Promise<string> {
    this.minted.push({ uid, claims: { ...claims } });
    return `fake-custom-token:${uid}`;
  }
}

export class FakeUserDirectory implements UserDirectory {
  private byId = new Map<string, DirectoryUser>();
  private byPhone = new Map<string, string>();

  /** Seed an existing user, as production already has ~1,900 of. */
  seed(user: DirectoryUser): void {
    this.byId.set(user.id, user);
    this.byPhone.set(user.phone, user.id);
  }

  async findOrCreateByPhone(phone: string): Promise<DirectoryUser> {
    const existingId = this.byPhone.get(phone);
    if (existingId) return this.byId.get(existingId) as DirectoryUser;

    const user: DirectoryUser = {
      id: `usr_${this.byId.size + 1}`,
      phone,
      role: 'customer' as Role,
      mpinHash: null,
      areas: [],
      cities: [],
    };
    this.seed(user);
    return user;
  }

  async findById(userId: string): Promise<DirectoryUser | null> {
    return this.byId.get(userId) ?? null;
  }

  async setMpinHash(userId: string, hash: string): Promise<void> {
    const user = this.byId.get(userId);
    if (!user) throw new Error(`no such user ${userId}`);
    this.byId.set(userId, { ...user, mpinHash: hash });
  }
}

export class FakeRefreshStore implements RefreshTokenStore {
  private byHash = new Map<string, RefreshRecord>();

  async save(record: RefreshRecord): Promise<void> {
    this.byHash.set(record.tokenHash, record);
  }
  async findByHash(tokenHash: string): Promise<RefreshRecord | null> {
    return this.byHash.get(tokenHash) ?? null;
  }
  async markUsed(tokenHash: string): Promise<{ alreadyUsed: boolean }> {
    const record = this.byHash.get(tokenHash);
    if (!record) return { alreadyUsed: false };
    const alreadyUsed = record.usedAtMs !== null;
    this.byHash.set(tokenHash, { ...record, usedAtMs: record.usedAtMs ?? Date.now() });
    return { alreadyUsed };
  }
  async revokeFamily(familyId: string): Promise<void> {
    for (const [hash, record] of this.byHash) {
      if (record.familyId === familyId) this.byHash.delete(hash);
    }
  }
  async revokeAllForUser(userId: string): Promise<void> {
    for (const [hash, record] of this.byHash) {
      if (record.userId === userId) this.byHash.delete(hash);
    }
  }
  size(): number {
    return this.byHash.size;
  }
}
