/**
 * MSG91 SMS adapter. plan.md §3.11 (anti-corruption layer).
 *
 * This is the server-side replacement for the client widget. Today both apps
 * call MSG91 directly with `INLINE_MSG91_AUTH_TOKEN` compiled into the bundle
 * (F3) — extractable from any APK, and impossible to rotate meaningfully.
 * Here the credential lives in Secret Manager and never leaves the server.
 *
 * Every adapter gets timeouts, retries with jitter and a circuit breaker
 * (§3.11). An OTP provider outage must degrade login, not hang every request
 * until Cloud Run runs out of instances.
 */

import { AppError } from '@eco/core';
import type { SmsPort } from '../ports.js';

export interface Msg91Config {
  readonly authKey: string;
  readonly templateId: string;
  readonly senderId?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://control.msg91.com/api/v5';
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_ATTEMPTS = 3;

/** Circuit breaker: stop hammering a provider that is clearly down. */
class CircuitBreaker {
  private failures = 0;
  private openedAtMs: number | null = null;

  constructor(
    private readonly threshold = 5,
    private readonly cooldownMs = 30_000,
  ) {}

  canAttempt(nowMs: number): boolean {
    if (this.openedAtMs === null) return true;
    if (nowMs - this.openedAtMs >= this.cooldownMs) {
      // Half-open: let one request through to test the water.
      this.openedAtMs = null;
      this.failures = 0;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAtMs = null;
  }

  recordFailure(nowMs: number): void {
    this.failures += 1;
    if (this.failures >= this.threshold) this.openedAtMs = nowMs;
  }
}

function jitteredDelay(attempt: number): number {
  const base = 200 * 2 ** (attempt - 1);
  // Full jitter. Without it, every instance retries in lockstep and the
  // recovering provider is hit by a synchronised wave.
  return Math.floor(Math.random() * base);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class Msg91SmsAdapter implements SmsPort {
  private readonly breaker = new CircuitBreaker();

  constructor(private readonly config: Msg91Config) {
    if (!config.authKey) throw new AppError('INTERNAL', 500, 'MSG91 auth key is required');
    if (!config.templateId) throw new AppError('INTERNAL', 500, 'MSG91 template id is required');
  }

  async sendOtp(input: { phone: string; code: string; purpose: string }): Promise<void> {
    if (!this.breaker.canAttempt(Date.now())) {
      throw AppError.upstream('SMS provider unavailable');
    }

    const url = `${this.config.baseUrl ?? DEFAULT_BASE_URL}/otp`;
    // MSG91 wants the number without a leading '+'.
    const mobile = input.phone.replace(/^\+/, '');

    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authkey: this.config.authKey,
          },
          body: JSON.stringify({
            template_id: this.config.templateId,
            mobile,
            otp: input.code,
            ...(this.config.senderId ? { sender: this.config.senderId } : {}),
          }),
          signal: controller.signal,
        });

        if (response.ok) {
          this.breaker.recordSuccess();
          return;
        }

        // 4xx is our fault — a bad template or a malformed number. Retrying
        // cannot fix it and only burns the provider's rate limit.
        if (response.status >= 400 && response.status < 500) {
          this.breaker.recordSuccess();
          throw AppError.upstream(`SMS provider rejected the request (${response.status})`);
        }

        lastError = new Error(`SMS provider returned ${response.status}`);
      } catch (error) {
        if (error instanceof AppError) throw error;
        lastError = error;
      } finally {
        clearTimeout(timeout);
      }

      if (attempt < MAX_ATTEMPTS) await sleep(jitteredDelay(attempt));
    }

    this.breaker.recordFailure(Date.now());
    // The code never appears in the error. An OTP in a log is the same leak
    // as an OTP in a database.
    throw AppError.upstream('Could not send the verification code', lastError);
  }
}
