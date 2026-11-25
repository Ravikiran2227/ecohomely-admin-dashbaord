/**
 * Integration tests via fastify.inject — real routing, real validation, real
 * serialisation, no network. plan.md §6.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig } from '@eco/config';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({
    config: loadConfig({
      APP_ENV: 'local',
      LOG_LEVEL: 'silent',
      SERVICE_VERSION: '0.1.0-test',
      CORS_ORIGINS: 'http://localhost:5173',
    } as NodeJS.ProcessEnv),
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('GET /v1/health', () => {
  it('returns ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.env).toBe('local');
    expect(body.version).toBe('0.1.0-test');
    expect(typeof body.uptimeSeconds).toBe('number');
  });

  it('echoes a request id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { 'x-request-id': 'req-abc-123' },
    });
    expect(res.headers['x-request-id']).toBe('req-abc-123');
  });
});

describe('GET /v1/ready', () => {
  it('reports unconfigured dependencies as skipped, not up', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/ready' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ready');
    // The point: a dependency that was never probed must not claim to be up.
    for (const check of body.checks) {
      expect(check.status).not.toBe('up');
    }
  });
});

describe('errors are problem+json', () => {
  it('returns RFC 9457 for an unknown route', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const body = res.json();
    expect(body.code).toBe('NOT_FOUND');
    expect(body.status).toBe(404);
    expect(typeof body.traceId).toBe('string');
  });
});

describe('schema rejections are 400, not 500', () => {
  // Regression: Zod failures were surfacing as 500 INTERNAL, which tells the
  // caller nothing and makes a client typo look like an outage.
  it('rejects a malformed phone with field detail', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/send',
      payload: { phone: '12345', purpose: 'login' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.errors?.[0]?.path).toBe('phone');
  });

  it('rejects unknown keys rather than stripping them (§3.7)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/send',
      payload: { phone: '+919876543210', purpose: 'login', evil: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('VALIDATION_FAILED');
  });
});

describe('identity happy path over HTTP', () => {
  it('sends an OTP and never returns the code', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/send',
      payload: { phone: '+919811111111', purpose: 'login' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.requestId).toBeTruthy();
    expect(body.data.digits).toBe(6);
    expect(JSON.stringify(body)).not.toMatch(/"code"\s*:\s*"\d{6}"/);
  });

  it('completes OTP -> session', async () => {
    const sent = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/send',
      payload: { phone: '+919822222222', purpose: 'login' },
    });
    const { requestId } = sent.json().data;

    const peek = await app.inject({ method: 'GET', url: '/v1/auth/dev/last-otp' });
    const code = peek.json().data.code as string;

    const verified = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/verify',
      payload: { requestId, code, deviceId: 'device-test-0001' },
    });
    expect(verified.statusCode).toBe(200);
    const session = verified.json().data;
    expect(session.accessToken).toBeTruthy();
    expect(session.firebaseCustomToken).toBeTruthy();
    expect(session.requiresMpinSetup).toBe(true);
  });

  it('rejects a wrong code with 401', async () => {
    const sent = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/send',
      payload: { phone: '+919833333333', purpose: 'login' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/otp/verify',
      payload: { requestId: sent.json().data.requestId, code: '000000', deviceId: 'device-test-0001' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('requires a bearer token to set an MPIN', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/mpin',
      payload: { proof: 'a'.repeat(64), deviceId: 'device-test-0001' },
    });
    expect(res.statusCode).toBe(401);
  });
});
