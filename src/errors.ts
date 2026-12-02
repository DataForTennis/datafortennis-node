export class DataForTennisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class TransportError extends DataForTennisError {}

export class ProtocolError extends DataForTennisError {}

export class TimeoutError extends TransportError {
  constructor() {
    super('The request timed out');
  }
}

export class RequestAbortedError extends TransportError {
  constructor() {
    super('The request was cancelled');
  }
}

export interface APIErrorDetails {
  readonly requestId?: string | undefined;
  readonly retryAfterMs?: number | undefined;
  readonly contentRange?: string | undefined;
}

/** An HTTP failure with sanitized metadata. */
export class APIError extends DataForTennisError {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly contentRange: string | undefined;

  constructor(status: number, code: string, details: APIErrorDetails = {}) {
    const requestId = details.requestId;
    super(`HTTP ${status} (${code})${requestId === undefined ? '' : `, request ID ${requestId}`}`);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryAfterMs = details.retryAfterMs;
    this.contentRange = details.contentRange;
  }
}

export class AuthenticationError extends APIError {}
export class AuthorizationError extends APIError {}
export class NotFoundError extends APIError {}
export class ConflictError extends APIError {}
export class RateLimitError extends APIError {}
export class QuotaExceededError extends RateLimitError {}
export class ServerError extends APIError {}

export interface IdentityCandidate {
  readonly index: number;
  readonly status: 'resolved' | 'unresolved' | 'ambiguous';
  readonly ownIds: readonly string[];
}

export class AmbiguousIdentityError extends ConflictError {
  readonly results: readonly IdentityCandidate[];

  constructor(results: readonly IdentityCandidate[], details: APIErrorDetails = {}) {
    super(409, 'AMBIGUOUS_IDENTITY', details);
    this.results = results;
  }
}
