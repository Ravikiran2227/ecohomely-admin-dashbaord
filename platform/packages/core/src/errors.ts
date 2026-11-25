/**
 * Typed domain errors, mapped once to RFC 9457 problem+json at the edge.
 *
 * plan.md §5: "Never throw a raw string; never swallow (the legacy code logs and
 * continues in many places)." The audit found three concrete instances of that
 * pattern — unguarded onSnapshot listeners, `catch { return [] }` in the
 * dashboard, and `catch (e) {}` in the partner app. Each turned a failure into
 * a screen that looked healthy and showed nothing.
 */

/** Stable machine codes. Apps switch on these; never on the message text. */
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PRECONDITION_FAILED: 'PRECONDITION_FAILED',
  RATE_LIMITED: 'RATE_LIMITED',
  IDEMPOTENCY_REPLAY: 'IDEMPOTENCY_REPLAY',
  UPSTREAM_UNAVAILABLE: 'UPSTREAM_UNAVAILABLE',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface FieldError {
  readonly path: string;
  readonly message: string;
}

export interface AppErrorOptions {
  readonly detail?: string;
  readonly errors?: readonly FieldError[];
  readonly cause?: unknown;
  /** Safe, non-PII context for logs. Never put a phone number or token here. */
  readonly meta?: Readonly<Record<string, string | number | boolean>>;
}

export class AppError extends Error {
  override readonly name = 'AppError';
  readonly code: ErrorCodeValue;
  readonly status: number;
  readonly detail: string | undefined;
  readonly errors: readonly FieldError[] | undefined;
  readonly meta: Readonly<Record<string, string | number | boolean>> | undefined;

  constructor(code: ErrorCodeValue, status: number, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.status = status;
    this.detail = options.detail;
    this.errors = options.errors;
    this.meta = options.meta;
  }

  static validation(message: string, errors?: readonly FieldError[]): AppError {
    return new AppError(ErrorCode.VALIDATION_FAILED, 400, message, errors ? { errors } : {});
  }
  static unauthenticated(message = 'Authentication required'): AppError {
    return new AppError(ErrorCode.UNAUTHENTICATED, 401, message);
  }
  static forbidden(message = 'Not permitted'): AppError {
    return new AppError(ErrorCode.FORBIDDEN, 403, message);
  }
  static notFound(message = 'Not found'): AppError {
    return new AppError(ErrorCode.NOT_FOUND, 404, message);
  }
  static conflict(message: string): AppError {
    return new AppError(ErrorCode.CONFLICT, 409, message);
  }
  static preconditionFailed(message: string): AppError {
    return new AppError(ErrorCode.PRECONDITION_FAILED, 412, message);
  }
  static rateLimited(message = 'Too many requests'): AppError {
    return new AppError(ErrorCode.RATE_LIMITED, 429, message);
  }
  static upstream(message: string, cause?: unknown): AppError {
    return new AppError(ErrorCode.UPSTREAM_UNAVAILABLE, 502, message, { cause });
  }
  static internal(message = 'Internal error', cause?: unknown): AppError {
    return new AppError(ErrorCode.INTERNAL, 500, message, { cause });
  }
}

/** RFC 9457 problem+json body. */
export interface ProblemDocument {
  type: string;
  title: string;
  status: number;
  code: ErrorCodeValue;
  detail?: string;
  traceId?: string;
  errors?: readonly FieldError[];
}

export function toProblem(error: unknown, traceId?: string): ProblemDocument {
  const appError =
    error instanceof AppError
      ? error
      : // An unexpected error must never leak its message to a client: it can
        // carry a connection string, a SQL fragment or a file path.
        AppError.internal('Internal error', error);

  const problem: ProblemDocument = {
    type: `https://docs.ecohomely.com/errors/${appError.code.toLowerCase()}`,
    title: appError.message,
    status: appError.status,
    code: appError.code,
  };
  if (appError.detail !== undefined) problem.detail = appError.detail;
  if (traceId !== undefined) problem.traceId = traceId;
  if (appError.errors !== undefined) problem.errors = appError.errors;
  return problem;
}
