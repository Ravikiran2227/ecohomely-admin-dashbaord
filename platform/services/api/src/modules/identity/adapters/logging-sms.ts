/**
 * SMS adapter that logs the code instead of sending it.
 *
 * For a dev environment with no MSG91 credentials. It writes the OTP to the
 * service log, where a developer with log access can read it.
 *
 * ⚠️ WHY THIS DOES NOT EXPOSE AN HTTP ENDPOINT
 *
 * The local build has `GET /v1/auth/dev/last-otp`, which is fine on a laptop.
 * A deployed dev service is reachable from the internet (`allow-unauthenticated`
 * is correct for a public API — authentication is the API's own job). Serving
 * the current OTP over HTTP there would let anyone sign in as any number
 * present in the dev Firestore. That is finding F6 rebuilt deliberately.
 *
 * So the code goes to the log only. Reading it requires Cloud Logging access,
 * which is an IAM decision rather than a public URL.
 */

import type { SmsPort } from '../ports.js';

export interface LoggingSmsOptions {
  /** Anything with a `warn(obj, msg)` method — the Fastify/pino logger. */
  readonly logger: { warn: (obj: unknown, msg: string) => void };
}

export class LoggingSmsAdapter implements SmsPort {
  constructor(private readonly options: LoggingSmsOptions) {}

  async sendOtp(input: { phone: string; code: string; purpose: string }): Promise<void> {
    // warn, not info: this must stand out in a log, and it must be obvious in
    // review that a deployment using it is not sending real messages.
    this.options.logger.warn(
      {
        phone: input.phone,
        otp: input.code,
        purpose: input.purpose,
        adapter: 'LoggingSmsAdapter',
      },
      'DEV ONLY — no SMS sent. The OTP is in this log line.',
    );
  }
}
