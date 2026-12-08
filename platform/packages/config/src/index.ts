/**
 * Environment schema and per-env resolution. plan.md §3.2 (@eco/config), §13.
 *
 * Generalises the pattern both apps already use (`config/env.js` +
 * `config/environments.js`), which plan.md §1.5 identifies as worth keeping.
 *
 * The important property: the process REFUSES TO START if config is wrong,
 * rather than failing later on a request. A missing Redis URL should be a
 * startup crash in CI, not a 500 at 2am.
 */

import { z } from 'zod';

export const EnvNameSchema = z.enum(['local', 'dev', 'staging', 'prod']);
export type EnvName = z.infer<typeof EnvNameSchema>;

const BaseConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: EnvNameSchema.default('local'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  // 'silent' is a real pino level and is what tests use.
  LOG_LEVEL: z.enum(['silent', 'fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  SERVICE_VERSION: z.string().default('0.0.0-dev'),

  // --- GCP ---
  GCP_PROJECT_ID: z.string().min(1).optional(),
  FIREBASE_PROJECT_ID: z.string().min(1).optional(),

  // --- datastores ---
  // Optional during Phase 1: the API skeleton must boot before Postgres and
  // Redis exist (§12 Phase 1 exit criterion is /v1/health green, nothing more).
  DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),

  // --- auth (§3.6) ---
  // No default. A defaulted signing secret is a silent downgrade of every
  // token in the system, and the kind of thing that ships to prod unnoticed.
  JWT_SECRET: z.string().min(32).optional(),

  // --- MSG91 (§3.11) ---
  // Server-side only. These replace the token compiled into the app bundles.
  MSG91_AUTH_KEY: z.string().min(1).optional(),
  MSG91_TEMPLATE_ID: z.string().min(1).optional(),
  MSG91_SENDER_ID: z.string().min(1).optional(),

  // --- Firebase admin ---
  // Omit the JSON to use Workload Identity / ADC, which is what prod must do.
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().min(2).optional(),
  // Creating a user as a side effect of login is off by default.
  AUTH_ALLOW_SIGNUP: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

  // --- cost-free development mode ---
  // Runs identity on in-process stores instead of Memorystore, so a dev
  // environment costs nothing. Hard-blocked in staging and prod below: OTP
  // state would be lost on every instance recycle and would not be shared
  // between instances, so a verify could land on an instance that never saw
  // the send.
  ALLOW_EPHEMERAL_STORES: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),

  // --- limits (§3.8) ---
  RATE_LIMIT_GLOBAL_PER_MIN: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_OTP_PER_10MIN: z.coerce.number().int().positive().default(3),

  // --- CORS (§3.7) ---
  // Never a wildcard. The legacy admin API used cors({origin:true}), which
  // reflects any origin and lets any website call it from a visitor's browser.
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((s) => s.trim()).filter(Boolean)),
});

export type Config = z.infer<typeof BaseConfigSchema> & { isProd: boolean; isLocal: boolean };

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/**
 * Parse and validate. Call ONCE at startup.
 *
 * Secrets are never defaulted: a missing secret must fail, never fall back to
 * an empty string that silently disables a signature check. plan.md §3.7
 * requires Secret Manager, so in prod these arrive already injected.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = BaseConfigSchema.safeParse(source);

  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new ConfigError(`Invalid environment configuration:\n${detail}`);
  }

  const config = parsed.data;

  // Checks that only apply to real environments. Keeping them here rather than
  // in the schema means local development stays frictionless while production
  // misconfiguration is impossible.
  if (config.APP_ENV === 'prod' || config.APP_ENV === 'staging') {
    const missing: string[] = [];
    if (!config.DATABASE_URL) missing.push('DATABASE_URL');
    if (!config.REDIS_URL) missing.push('REDIS_URL');
    if (!config.JWT_SECRET) missing.push('JWT_SECRET');
    if (config.CORS_ORIGINS.length === 0) missing.push('CORS_ORIGINS');
    if (missing.length > 0) {
      throw new ConfigError(
        `${config.APP_ENV} requires: ${missing.join(', ')}. Refusing to start.`,
      );
    }
  }

  // Ephemeral stores are a development convenience and nothing more. Allowing
  // them in staging or prod would mean losing every pending OTP on an instance
  // recycle, so this is refused outright rather than warned about.
  if (config.ALLOW_EPHEMERAL_STORES && (config.APP_ENV === 'prod' || config.APP_ENV === 'staging')) {
    throw new ConfigError(
      `ALLOW_EPHEMERAL_STORES cannot be used in ${config.APP_ENV}. Refusing to start.`,
    );
  }

  return {
    ...config,
    isProd: config.APP_ENV === 'prod',
    isLocal: config.APP_ENV === 'local',
  };
}
