/**
 * Redis-backed OTP and refresh-token stores. plan.md §3.6, §3.8, §3.9 (L2).
 *
 * Why Redis rather than Firestore for OTPs: TTL is native, so an expired code
 * disappears rather than lingering as a readable document — which is half of
 * what made F6 exploitable. Counters are atomic, so the per-phone send limit
 * holds across Cloud Run instances. The legacy `otp_verifications` collection
 * had neither property.
 */

import type { Redis } from 'ioredis';
import type {
  OtpRecord,
  OtpStore,
  RefreshRecord,
  RefreshTokenStore,
} from '../ports.js';

const OTP_PREFIX = 'otp:req:';
const OTP_COUNT_PREFIX = 'otp:count:';
const REFRESH_PREFIX = 'rt:';
const FAMILY_PREFIX = 'rt:family:';
const USER_FAMILIES_PREFIX = 'rt:user:';

export class RedisOtpStore implements OtpStore {
  constructor(private readonly redis: Redis) {}

  async put(requestId: string, record: OtpRecord, ttlSeconds: number): Promise<void> {
    // The TTL is the backstop: even if nothing ever deletes the key, the code
    // cannot outlive its window.
    await this.redis.set(OTP_PREFIX + requestId, JSON.stringify(record), 'EX', ttlSeconds);
  }

  async get(requestId: string): Promise<OtpRecord | null> {
    const raw = await this.redis.get(OTP_PREFIX + requestId);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as OtpRecord;
    } catch {
      // Corrupt value: treat as absent rather than throwing. A bad key must
      // not make login impossible for that request.
      await this.redis.del(OTP_PREFIX + requestId);
      return null;
    }
  }

  async update(requestId: string, record: OtpRecord): Promise<void> {
    const key = OTP_PREFIX + requestId;
    // KEEPTTL matters: without it, incrementing the attempt counter would
    // reset the expiry and let an attacker extend a code's life indefinitely
    // by guessing wrong.
    await this.redis.set(key, JSON.stringify(record), 'KEEPTTL');
  }

  async delete(requestId: string): Promise<void> {
    await this.redis.del(OTP_PREFIX + requestId);
  }

  async incrementSendCount(phone: string, windowSeconds: number): Promise<number> {
    const key = OTP_COUNT_PREFIX + phone;
    // INCR then EXPIRE on first write: a fixed window, atomic per instance and
    // shared across them. A sliding window would be better but needs a Lua
    // script; this is the honest simple version and is documented as such.
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, windowSeconds);
    return count;
  }
}

export class RedisRefreshTokenStore implements RefreshTokenStore {
  constructor(private readonly redis: Redis) {}

  async save(record: RefreshRecord): Promise<void> {
    const ttl = Math.max(1, Math.ceil((record.expiresAtMs - Date.now()) / 1000));
    const pipeline = this.redis.multi();
    pipeline.set(REFRESH_PREFIX + record.tokenHash, JSON.stringify(record), 'EX', ttl);
    // Family and user indexes, so revoking does not need a key scan.
    pipeline.sadd(FAMILY_PREFIX + record.familyId, record.tokenHash);
    pipeline.expire(FAMILY_PREFIX + record.familyId, ttl);
    pipeline.sadd(USER_FAMILIES_PREFIX + record.userId, record.familyId);
    pipeline.expire(USER_FAMILIES_PREFIX + record.userId, ttl);
    await pipeline.exec();
  }

  async findByHash(tokenHash: string): Promise<RefreshRecord | null> {
    const raw = await this.redis.get(REFRESH_PREFIX + tokenHash);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RefreshRecord;
    } catch {
      await this.redis.del(REFRESH_PREFIX + tokenHash);
      return null;
    }
  }

  /**
   * Mark used, atomically.
   *
   * This is the reuse-detection primitive, so it must not be a read then a
   * write: two concurrent refreshes with the same token would both read
   * `usedAtMs: null` and both succeed, which is exactly the race a thief
   * needs. SET NX on a marker key makes the first caller the only winner.
   */
  async markUsed(tokenHash: string): Promise<{ alreadyUsed: boolean }> {
    const markerKey = `${REFRESH_PREFIX}used:${tokenHash}`;
    const won = await this.redis.set(markerKey, '1', 'EX', 60 * 60 * 24 * 60, 'NX');
    if (won === null) return { alreadyUsed: true };

    const record = await this.findByHash(tokenHash);
    if (record) {
      await this.redis.set(
        REFRESH_PREFIX + tokenHash,
        JSON.stringify({ ...record, usedAtMs: Date.now() }),
        'KEEPTTL',
      );
    }
    return { alreadyUsed: false };
  }

  async revokeFamily(familyId: string): Promise<void> {
    const key = FAMILY_PREFIX + familyId;
    const hashes = await this.redis.smembers(key);
    if (hashes.length > 0) {
      await this.redis.del(...hashes.map((hash: string) => REFRESH_PREFIX + hash));
    }
    await this.redis.del(key);
  }

  async revokeAllForUser(userId: string): Promise<void> {
    const key = USER_FAMILIES_PREFIX + userId;
    const families = await this.redis.smembers(key);
    for (const familyId of families) {
      await this.revokeFamily(familyId);
    }
    await this.redis.del(key);
  }
}
