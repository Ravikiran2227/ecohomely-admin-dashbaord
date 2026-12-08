/**
 * Adapter selection.
 *
 * One rule, enforced here: **fakes are only ever used locally, and only when
 * the real thing is genuinely absent.** Everywhere else a missing dependency
 * is a startup failure, never a silent substitution.
 *
 * A fake OTP store in production means every login succeeds against an empty
 * map. That must be impossible by construction, not by remembering.
 */

import { Redis } from 'ioredis';
import type { Config } from '@eco/config';
import { AppError } from '@eco/core';
import type { IdentityDeps } from '../service.js';
import type { OtpStore, RefreshTokenStore, SmsPort, TokenMinter, UserDirectory } from '../ports.js';
import { TokenService } from '../tokens.js';
import { systemClock } from '../ports.js';
import {
  FakeOtpStore,
  FakeRefreshStore,
  FakeSms,
  FakeTokenMinter,
  FakeUserDirectory,
} from '../fakes.js';
import { Msg91SmsAdapter } from './msg91.js';
import { LoggingSmsAdapter } from './logging-sms.js';
import { RedisOtpStore, RedisRefreshTokenStore } from './redis.js';
import { FirebaseTokenMinter, FirestoreUserDirectory, initFirebase } from './firebase.js';

export interface BuiltIdentity {
  readonly deps: IdentityDeps;
  readonly tokens: TokenService;
  /** Non-null only when the SMS adapter is a fake, i.e. local development. */
  readonly fakeSms: FakeSms | null;
  readonly usingFakes: readonly string[];
  /** Call on shutdown so Redis connections close cleanly. */
  readonly dispose: () => Promise<void>;
}

/**
 * Can identity run here at all?
 *
 * Three outcomes, and the distinction matters:
 *   - local                    → fakes are fine, development needs no credentials
 *   - configured               → real adapters
 *   - not configured, not local → DO NOT MOUNT
 *
 * The third case is the subtle one. Refusing to serve auth is safe: no route
 * exists, so nothing can accept a login. Serving auth backed by fakes is not:
 * every login would succeed against an empty map. Earlier this threw at
 * startup, which conflated "cannot be real" with "must crash" and made the API
 * undeployable before Redis and MSG91 exist.
 */
export function identityAvailability(config: Config): {
  canRun: boolean;
  missing: readonly string[];
} {
  if (config.isLocal) return { canRun: true, missing: [] };

  const missing: string[] = [];
  if (!config.JWT_SECRET) missing.push('JWT_SECRET');
  if (!config.FIREBASE_PROJECT_ID && !config.GCP_PROJECT_ID) missing.push('FIREBASE_PROJECT_ID');

  // In ephemeral mode an in-process store stands in for Redis and the OTP is
  // written to the log instead of sent. Config rejects this flag in staging
  // and prod, so it can only ever apply to dev.
  if (!config.ALLOW_EPHEMERAL_STORES) {
    if (!config.MSG91_AUTH_KEY || !config.MSG91_TEMPLATE_ID) missing.push('MSG91');
    if (!config.REDIS_URL) missing.push('REDIS_URL');
  }

  return { canRun: missing.length === 0, missing };
}

export function buildIdentityDeps(
  config: Config,
  logger: { warn: (obj: unknown, msg: string) => void } = { warn: () => undefined },
): BuiltIdentity {
  const usingFakes: string[] = [];
  const teardown: Array<() => Promise<void>> = [];

  const secret =
    config.JWT_SECRET ??
    (config.isLocal ? 'local-development-secret-not-for-real-use-0123456789' : undefined);
  if (!secret) throw new AppError('INTERNAL', 500, 'JWT_SECRET is required outside local development');
  const tokens = new TokenService(secret);

  function requireReal(what: string): never {
    throw new AppError(
      'INTERNAL',
      500,
      `${what} is not configured. Refusing to start ${config.APP_ENV} on an in-memory fake.`,
    );
  }

  // --- SMS -------------------------------------------------------------------
  let sms: SmsPort;
  let fakeSms: FakeSms | null = null;
  if (config.MSG91_AUTH_KEY && config.MSG91_TEMPLATE_ID) {
    sms = new Msg91SmsAdapter({
      authKey: config.MSG91_AUTH_KEY,
      templateId: config.MSG91_TEMPLATE_ID,
      ...(config.MSG91_SENDER_ID ? { senderId: config.MSG91_SENDER_ID } : {}),
    });
  } else if (config.isLocal) {
    fakeSms = new FakeSms();
    sms = fakeSms;
    usingFakes.push('sms');
  } else if (config.ALLOW_EPHEMERAL_STORES) {
    // Code goes to the log, never to an HTTP endpoint - see logging-sms.ts.
    sms = new LoggingSmsAdapter({ logger });
    usingFakes.push('sms(log-only)');
  } else {
    requireReal('MSG91');
  }

  // --- Redis -----------------------------------------------------------------
  let otpStore: OtpStore;
  let refreshTokens: RefreshTokenStore;
  if (config.REDIS_URL) {
    const redis = new Redis(config.REDIS_URL, {
      maxRetriesPerRequest: 3,
      // Fail fast rather than queueing requests against a dead Redis; a hung
      // login is worse than a clear error.
      enableOfflineQueue: false,
      lazyConnect: false,
    });
    teardown.push(async () => {
      await redis.quit();
    });
    otpStore = new RedisOtpStore(redis);
    refreshTokens = new RedisRefreshTokenStore(redis);
  } else if (config.isLocal || config.ALLOW_EPHEMERAL_STORES) {
    otpStore = new FakeOtpStore();
    refreshTokens = new FakeRefreshStore();
    usingFakes.push('otpStore', 'refreshTokens');
  } else {
    requireReal('REDIS_URL');
  }

  // --- Firebase --------------------------------------------------------------
  let minter: TokenMinter;
  let users: UserDirectory;
  const projectId = config.FIREBASE_PROJECT_ID ?? config.GCP_PROJECT_ID;
  if (projectId) {
    const app = initFirebase({
      projectId,
      ...(config.FIREBASE_SERVICE_ACCOUNT_JSON
        ? { serviceAccountJson: config.FIREBASE_SERVICE_ACCOUNT_JSON }
        : {}),
    });
    minter = new FirebaseTokenMinter(app);
    users = new FirestoreUserDirectory(app, { allowCreate: config.AUTH_ALLOW_SIGNUP });
  } else if (config.isLocal) {
    minter = new FakeTokenMinter();
    users = new FakeUserDirectory();
    usingFakes.push('tokenMinter', 'userDirectory');
  } else {
    requireReal('FIREBASE_PROJECT_ID');
  }

  return {
    deps: { sms, otpStore, users, refreshTokens, tokens, minter, clock: systemClock },
    tokens,
    fakeSms,
    usingFakes,
    dispose: async () => {
      await Promise.all(teardown.map((fn) => fn()));
    },
  };
}

export * from './msg91.js';
export * from './redis.js';
export * from './firebase.js';
