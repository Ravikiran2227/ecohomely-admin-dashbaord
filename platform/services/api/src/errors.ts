/**
 * The one place an error becomes a response. plan.md §3.3, §5.
 *
 * Extracted from app.ts so tests exercise the SAME handler production uses.
 * A test harness with its own error handling proves nothing about the thing
 * that actually runs — the first catalog tests failed with 500s for exactly
 * that reason, and the 500s were the harness, not the code under test.
 */

import type { FastifyInstance } from 'fastify';
import { AppError, toProblem } from '@eco/core';

/**
 * Recognise a Zod schema rejection and turn it into a 400 with per-field
 * detail, matching the `errors[]` array in the problem+json contract.
 *
 * Checked structurally rather than with instanceof: the shape differs by where
 * validation failed (body, query, params), and an instance from a second copy
 * of Zod would fail an instanceof test.
 */
export function toValidationError(error: unknown): AppError | null {
  if (typeof error !== 'object' || error === null) return null;

  const candidate = error as { validation?: unknown; issues?: unknown };
  const issues = Array.isArray(candidate.issues)
    ? candidate.issues
    : Array.isArray(candidate.validation)
      ? candidate.validation
      : null;

  if (!issues) return null;

  const errors = issues.map((issue) => {
    const detail = issue as { path?: unknown; message?: unknown; instancePath?: unknown };
    const path = Array.isArray(detail.path)
      ? detail.path.join('.')
      : typeof detail.instancePath === 'string'
        ? detail.instancePath.replace(/^\//, '').replace(/\//g, '.')
        : '';
    return { path, message: String(detail.message ?? 'invalid value') };
  });

  return AppError.validation('Request validation failed', errors);
}

export function installErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((rawError: unknown, req, reply) => {
    // A schema rejection is the client's fault. Left unmapped it surfaces as
    // 500 INTERNAL, which tells the caller nothing and makes a typo in a
    // request look like an outage.
    const error = toValidationError(rawError) ?? rawError;

    const status =
      error instanceof AppError
        ? error.status
        : ((error as { statusCode?: number }).statusCode ?? 500);

    if (status >= 500) {
      req.log.error({ err: error }, 'request failed');
    } else {
      req.log.warn({ err: error }, 'request rejected');
    }

    const problem = toProblem(error, String(req.id));
    void reply.status(problem.status).type('application/problem+json').send(problem);
  });

  app.setNotFoundHandler((req, reply) => {
    const problem = toProblem(
      AppError.notFound(`No route for ${req.method} ${req.url}`),
      String(req.id),
    );
    void reply.status(404).type('application/problem+json').send(problem);
  });
}
