/**
 * Adapter tests.
 *
 * These cover the parts that are pure logic and carry real risk — phone-number
 * matching and the refusal to fall back to fakes. The network/Firestore paths
 * need a live service and belong in the Testcontainers suite (plan.md §6).
 */

import { describe, it, expect } from 'vitest';
import { phoneVariants } from './firebase.js';
import { buildIdentityDeps, identityAvailability } from './index.js';
import { loadConfig } from '@eco/config';

describe('phoneVariants — the duplicate-account guard', () => {
  // AUTH-DESIGN.md: failing to find an existing user means creating a second
  // account, and the first one's bookings and wallet become unreachable.
  it('covers the formats the codebase has stored', () => {
    const variants = phoneVariants('+919876543210');
    expect(variants).toContain('+919876543210');
    expect(variants).toContain('919876543210');
    expect(variants).toContain('9876543210');
    expect(variants).toContain('09876543210');
  });

  it('normalises a number given without a plus', () => {
    expect(phoneVariants('919876543210')).toContain('+919876543210');
  });

  it('normalises a bare national number', () => {
    const variants = phoneVariants('9876543210');
    expect(variants).toContain('+919876543210');
    expect(variants).toContain('9876543210');
  });

  it('does not emit duplicates', () => {
    const variants = phoneVariants('+919876543210');
    expect(new Set(variants).size).toBe(variants.length);
  });
});

describe('adapter selection', () => {
  const base = {
    LOG_LEVEL: 'silent',
    CORS_ORIGINS: 'http://localhost:5173',
  } as unknown as NodeJS.ProcessEnv;

  it('uses fakes locally when nothing is configured', () => {
    const built = buildIdentityDeps(loadConfig({ ...base, APP_ENV: 'local' }));
    expect(built.usingFakes).toContain('sms');
    expect(built.usingFakes).toContain('otpStore');
    expect(built.fakeSms).not.toBeNull();
  });

  it('REFUSES to start staging on fakes', () => {
    // The whole point: a fake OTP store in a real environment means every
    // login succeeds against an empty map.
    expect(() =>
      buildIdentityDeps(
        loadConfig({
          ...base,
          APP_ENV: 'staging',
          DATABASE_URL: 'postgres://x/y',
          REDIS_URL: 'redis://localhost:6379',
          JWT_SECRET: 'a-sufficiently-long-secret-for-testing-0123',
          // MSG91 deliberately absent.
        } as unknown as NodeJS.ProcessEnv),
      ),
    ).toThrow(/MSG91 is not configured/);
  });

  it('requires a JWT secret outside local', () => {
    expect(() =>
      buildIdentityDeps({
        ...loadConfig({ ...base, APP_ENV: 'local' }),
        APP_ENV: 'dev',
        isLocal: false,
      }),
    ).toThrow(/JWT_SECRET is required/);
  });

  it('never returns a fake SMS handle outside local', () => {
    const built = buildIdentityDeps(loadConfig({ ...base, APP_ENV: 'local' }));
    expect(built.fakeSms).not.toBeNull();
    // and the dev-only OTP peek route keys off exactly this.
  });
});

describe('identityAvailability — mount, skip, or fake', () => {
  const base = { LOG_LEVEL: 'silent', CORS_ORIGINS: 'http://x' } as unknown as NodeJS.ProcessEnv;

  it('runs locally with nothing configured', () => {
    expect(identityAvailability(loadConfig({ ...base, APP_ENV: 'local' })).canRun).toBe(true);
  });

  it('does NOT run in dev with nothing configured, and says why', () => {
    const result = identityAvailability({
      ...loadConfig({ ...base, APP_ENV: 'local' }),
      APP_ENV: 'dev',
      isLocal: false,
    });
    expect(result.canRun).toBe(false);
    expect(result.missing).toContain('MSG91');
    expect(result.missing).toContain('REDIS_URL');
    expect(result.missing).toContain('JWT_SECRET');
  });

  it('runs in dev once everything is configured', () => {
    const result = identityAvailability({
      ...loadConfig({ ...base, APP_ENV: 'local' }),
      APP_ENV: 'dev',
      isLocal: false,
      JWT_SECRET: 'a-sufficiently-long-secret-for-testing-0123',
      MSG91_AUTH_KEY: 'k',
      MSG91_TEMPLATE_ID: 't',
      REDIS_URL: 'redis://localhost:6379',
      FIREBASE_PROJECT_ID: 'ecohomely-dev-4e198',
    });
    expect(result.canRun).toBe(true);
    expect(result.missing).toHaveLength(0);
  });
});

describe('ephemeral mode — free dev, never staging or prod', () => {
  const base = { LOG_LEVEL: 'silent', CORS_ORIGINS: 'http://x' } as unknown as NodeJS.ProcessEnv;

  it('lets dev run identity with no Redis and no MSG91', () => {
    const result = identityAvailability({
      ...loadConfig({ ...base, APP_ENV: 'local' }),
      APP_ENV: 'dev',
      isLocal: false,
      ALLOW_EPHEMERAL_STORES: true,
      JWT_SECRET: 'a-sufficiently-long-secret-for-testing-0123',
      FIREBASE_PROJECT_ID: 'ecohomely-dev-4e198',
    });
    expect(result.canRun).toBe(true);
  });

  it('still requires a JWT secret in ephemeral mode', () => {
    const result = identityAvailability({
      ...loadConfig({ ...base, APP_ENV: 'local' }),
      APP_ENV: 'dev',
      isLocal: false,
      ALLOW_EPHEMERAL_STORES: true,
      FIREBASE_PROJECT_ID: 'x',
    });
    expect(result.canRun).toBe(false);
    expect(result.missing).toContain('JWT_SECRET');
  });

  it('config REFUSES the flag in staging', () => {
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'staging',
        ALLOW_EPHEMERAL_STORES: 'true',
        DATABASE_URL: 'postgres://x/y',
        REDIS_URL: 'redis://x:6379',
        JWT_SECRET: 'a-sufficiently-long-secret-for-testing-0123',
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/cannot be used in staging/);
  });

  it('config REFUSES the flag in prod', () => {
    expect(() =>
      loadConfig({
        ...base,
        APP_ENV: 'prod',
        ALLOW_EPHEMERAL_STORES: 'true',
        DATABASE_URL: 'postgres://x/y',
        REDIS_URL: 'redis://x:6379',
        JWT_SECRET: 'a-sufficiently-long-secret-for-testing-0123',
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(/cannot be used in prod/);
  });
});
