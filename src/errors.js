/**
 * Named custom errors for the public API surface.
 *
 * Downstream consumers import these instead of plumbing around plain
 * `Error` instances, so they can branch on the *kind* of failure instead of
 * comparing strings. The `code` is a stable wire secret for the entry shape
 * (`verify`/`settle`), while `message` is the human-readable detail.
 */

export class FacilitatorError extends Error {
  /** @type {string} stable reason code, e.g. `invalid_request` */
  code;
  /** @type {Record<string, unknown> | null} optional structured context */
  context = null;

  constructor(message, { code = 'facilitator_error', context = null, cause } = {}) {
    if (cause !== undefined) {
      super(message, { cause });
    } else {
      super(message);
    }
    this.name = this.constructor.name;
    this.code = code;
    this.context = context;
  }
}

export class InvalidRequestError extends FacilitatorError {
  constructor(message, context = null, cause) {
    super(message, { code: 'invalid_request', context, cause });
  }
}

export class NotFoundError extends FacilitatorError {
  constructor(message, context = null, cause) {
    super(message, { code: 'not_found', context, cause });
  }
}

export class UnauthorizedError extends FacilitatorError {
  /**
   * @param {string} message
   * @param {Record<string, unknown> | string | null} [context=null] - call
   *   context; a string is accepted as the failure code, and an options object
   *   `{ code, context, cause }` is also accepted
   * @param {unknown} [cause]
   * @param {string} [code='invalid_api_key'] - authentication failure reason,
   *   e.g. `missing_auth_header` or `malformed_auth_header`
   */
  constructor(message, context = null, cause, code) {
    if (
      context &&
      typeof context === 'object' &&
      Object.keys(context).length > 0 &&
      Object.keys(context).every(key => ['code', 'context', 'cause'].includes(key)) &&
      ('code' in context || 'context' in context || 'cause' in context)
    ) {
      code = context.code;
      cause = context.cause ?? cause;
      context = context.context ?? null;
    } else if (typeof context === 'string') {
      code = context;
      context = null;
    } else if (typeof cause === 'string' && code === undefined) {
      code = cause;
      cause = undefined;
    }
    super(message, { code: code ?? 'invalid_api_key', context, cause });
  }
}

export class RateLimitError extends FacilitatorError {
  constructor(message, context = null, cause) {
    super(message, { code: 'rate_limited', context, cause });
  }
}

export class ServiceUnavailableError extends FacilitatorError {
  constructor(message, context = null, cause) {
    super(message, { code: 'settlement_store_unavailable', context, cause });
  }
}

/** The default every internal failure maps to, so the caller always gets a reason. */
export function internalError(message, context = null) {
  return new FacilitatorError(message, { code: 'internal_error', context });
}

export const errors = {
  facilitatorError,
  internalError,
  invalidRequestError,
  notFoundError,
  rateLimitError,
  unauthorizedError,
  serviceUnavailableError,
};

export function facilitatorError(message, context = null) {
  return new FacilitatorError(message, { code: 'facilitator_error', context });
}

export function invalidRequestError(message, context = null) {
  return new InvalidRequestError(message, context);
}

export function notFoundError(message, context = null) {
  return new NotFoundError(message, context);
}

export function rateLimitError(message, context = null) {
  return new RateLimitError(message, context);
}

export function unauthorizedError(message, context = null, cause, code) {
  return new UnauthorizedError(message, context, cause, code);
}

export function serviceUnavailableError(message, context = null) {
  return new ServiceUnavailableError(message, context);
}
