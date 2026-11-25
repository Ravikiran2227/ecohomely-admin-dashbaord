/**
 * Identity routes. plan.md §3.3, §3.4 module 1.
 *
 * Every route's schema comes from @eco/contracts — "a route does not exist
 * until its Zod schema exists". Response serialisation is therefore an
 * allowlist, which is what stops the S5 class of bug (an endpoint returning a
 * password field because it spread a database row).
 */

import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  OtpSendRequestSchema,
  OtpSendResponseSchema,
  OtpVerifyRequestSchema,
  SessionSchema,
  MpinSetRequestSchema,
  MpinLoginRequestSchema,
  RefreshRequestSchema,
  LogoutRequestSchema,
  ProblemSchema,
  envelope,
} from '@eco/contracts';
import { AppError } from '@eco/core';
import type { IdentityService } from './service.js';
import {
  OTP_SENDS_PER_WINDOW,
  OTP_SEND_WINDOW_SECONDS,
} from './service.js';
import type { TokenService } from './tokens.js';

export interface IdentityRouteOptions {
  readonly identity: IdentityService;
  readonly tokens: TokenService;
}

const SessionEnvelope = envelope(SessionSchema);

export async function registerIdentityRoutes(
  app: FastifyInstance,
  opts: IdentityRouteOptions,
): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const { identity, tokens } = opts;

  /** Pull the caller out of the Authorization header. */
  async function requireUser(authorization: string | undefined): Promise<{ sub: string }> {
    if (!authorization?.startsWith('Bearer ')) {
      throw AppError.unauthenticated();
    }
    return tokens.verifyAccess(authorization.slice(7));
  }

  typed.route({
    method: 'POST',
    url: '/auth/otp/send',
    // §3.8: tighter than the global bucket, and keyed per phone inside the
    // service as well — the edge limit only sees IP and device.
    config: {
      rateLimit: {
        max: OTP_SENDS_PER_WINDOW * 3,
        timeWindow: OTP_SEND_WINDOW_SECONDS * 1000,
      },
    },
    schema: {
      summary: 'Send a login OTP',
      tags: ['identity'],
      body: OtpSendRequestSchema,
      response: { 200: envelope(OtpSendResponseSchema), 429: ProblemSchema },
    },
    handler: async (req) => {
      const result = await identity.sendOtp({
        phone: req.body.phone,
        purpose: req.body.purpose,
      });
      return {
        data: {
          requestId: result.requestId,
          expiresAt: new Date(result.expiresAtMs).toISOString(),
          resendAfterSeconds: result.resendAfterSeconds,
          digits: result.digits,
        },
      };
    },
  });

  typed.route({
    method: 'POST',
    url: '/auth/otp/verify',
    config: { rateLimit: { max: 20, timeWindow: 60_000 } },
    schema: {
      summary: 'Verify an OTP and start a session',
      tags: ['identity'],
      body: OtpVerifyRequestSchema,
      response: { 200: SessionEnvelope, 401: ProblemSchema, 429: ProblemSchema },
    },
    handler: async (req) => ({ data: await identity.verifyOtp(req.body) }),
  });

  typed.route({
    method: 'POST',
    url: '/auth/mpin',
    schema: {
      summary: 'Set or replace the MPIN',
      tags: ['identity'],
      body: MpinSetRequestSchema,
      response: { 204: { type: 'null' }, 401: ProblemSchema },
    },
    handler: async (req, reply) => {
      const user = await requireUser(req.headers.authorization);
      await identity.setMpin({ userId: user.sub, proof: req.body.proof });
      return reply.status(204).send();
    },
  });

  typed.route({
    method: 'POST',
    url: '/auth/mpin/login',
    config: { rateLimit: { max: 5, timeWindow: 15 * 60_000 } },
    schema: {
      summary: 'Sign in with an MPIN',
      tags: ['identity'],
      body: MpinLoginRequestSchema,
      response: { 200: SessionEnvelope, 401: ProblemSchema, 429: ProblemSchema },
    },
    handler: async (req) => ({ data: await identity.loginWithMpin(req.body) }),
  });

  typed.route({
    method: 'POST',
    url: '/auth/refresh',
    schema: {
      summary: 'Rotate a refresh token',
      tags: ['identity'],
      body: RefreshRequestSchema,
      response: { 200: SessionEnvelope, 401: ProblemSchema },
    },
    handler: async (req) => ({ data: await identity.refresh(req.body) }),
  });

  typed.route({
    method: 'POST',
    url: '/auth/logout',
    schema: {
      summary: 'Revoke the current session, or every session',
      tags: ['identity'],
      body: LogoutRequestSchema,
      response: { 204: { type: 'null' }, 401: ProblemSchema },
    },
    handler: async (req, reply) => {
      const user = await requireUser(req.headers.authorization);
      await identity.logout({
        ...(req.body.refreshToken === undefined ? {} : { refreshToken: req.body.refreshToken }),
        userId: user.sub,
        allDevices: req.body.allDevices,
      });
      return reply.status(204).send();
    },
  });
}
