import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APIError, AmbiguousIdentityError, AuthenticationError, AuthorizationError, ConflictError,
  NotFoundError, ProtocolError, QuotaExceededError, RateLimitError, RequestAbortedError,
  ServerError, TimeoutError, TransportError,
} from './errors.js';
import type { IdentityCandidate } from './errors.js';
import { SDK_VERSION } from './version.js';

const DEFAULT_ORIGIN = 'https://api.datafortennis.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_RETRY_WAIT_MS = 5_000;
const MAX_REQUEST_BYTES = 8_192;
const DEFAULT_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_RATE_CODES = new Set(['RATE_LIMIT', 'CONCURRENCY_LIMIT', 'QUEUE_FULL', 'QUEUE_WAIT_TIMEOUT']);
const QUOTA_CODES = new Set(['PERIOD_QUOTA_EXCEEDED', 'QUOTA_LIMIT']);
const STATUS_ERRORS: Partial<Record<number, typeof APIError>> = {
  401: AuthenticationError, 403: AuthorizationError, 404: NotFoundError,
  409: ConflictError, 429: RateLimitError,
};
const UNSAFE_PATH = /[\\?#\x00-\x20\x7f]|%(?:2f|5c|2e|25)|(?:^|\/)\.{1,2}(?:\/|$)/i;
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/;
const ENTITY_TAG = /^"[\x21\x23-\x7e]{0,510}"$/;
const REQUEST_RANGE = /^bytes=([0-9]{0,30})-([0-9]{0,30})$/;
const RESPONSE_RANGE = /^bytes ([0-9]{1,30})-([0-9]{1,30})\/([0-9]{1,30})$/;
const EXPORT_TYPES = ['application/x-ndjson', 'application/vnd.apache.parquet'] as const;
type ExportContentType = typeof EXPORT_TYPES[number];

export interface ClientOptions {
  /** Omit to use the environment key on the canonical API origin. Pass null for anonymous use. */
  apiKey?: string | null;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  maxRetries?: number;
  maxResponseBytes?: number;
}

export interface RequestPlan {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  query?: URLSearchParams;
  body?: unknown;
  auth: 'required' | 'none';
  idempotency?: 'none' | 'optional' | 'required';
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  range?: string;
  ifMatch?: string;
}

export interface ResponseInfo {
  readonly status: number;
  readonly requestId?: string;
  readonly operationId?: string;
}

export interface Download extends ResponseInfo {
  readonly status: 200 | 206;
  readonly body: ReadableStream<Uint8Array>;
  readonly contentType: ExportContentType;
  readonly contentLength?: number;
  readonly contentRange?: string;
  readonly etag?: string;
  readonly acceptRanges?: 'bytes';
  close(): Promise<void>;
}

function originFrom(value: string): string {
  const invalid = 'baseUrl must be an origin without credentials, path, query or fragment';
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]+\/?$/i.test(value) || /[\\\s\x00-\x20\x7f%@]/.test(value)) {
    throw new TypeError(invalid);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(invalid);
  }
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '[::1]' || /^127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}$/.test(host);
  if (url.protocol !== 'https:' && !loopback) {
    throw new TypeError('baseUrl requires HTTPS outside loopback');
  }
  return url.origin;
}

function timeoutValue(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_MS) {
    throw new TypeError('timeoutMs must be an integer from 1 to 2147483647');
  }
  return value;
}

class RequestDeadline {
  readonly signal: AbortSignal;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #expiresAt: number;
  readonly #controller = new AbortController();

  constructor(timeoutMs: number, caller?: AbortSignal) {
    this.signal = caller === undefined ? this.#controller.signal : AbortSignal.any([caller, this.#controller.signal]);
    this.#expiresAt = performance.now() + timeoutMs;
    this.#timer = setTimeout(() => this.#controller.abort(new TimeoutError()), timeoutMs);
  }

  get remainingMs(): number {
    return this.#expiresAt - performance.now();
  }

  #error(): TransportError {
    const reason: unknown = this.#controller.signal.reason;
    return reason instanceof TimeoutError ? reason : new RequestAbortedError();
  }

  check(): void {
    if (!this.signal.aborted && this.remainingMs <= 0) this.#controller.abort(new TimeoutError());
    if (this.signal.aborted) throw this.#error();
  }

  wait<T>(pending: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(this.#error());
      const detach = () => this.signal.removeEventListener('abort', onAbort);
      pending.then(
        value => { detach(); resolve(value); },
        error => { detach(); reject(error); },
      );
      if (this.signal.aborted) onAbort();
      else this.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  stopTimer(): void {
    clearTimeout(this.#timer);
  }

  abort(): void {
    this.#controller.abort();
  }
}

function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.length > 128) return undefined;
  if (/^[0-9]+$/.test(value)) return Math.min(Number(value) * 1000, Number.MAX_SAFE_INTEGER);
  if (!/^[A-Za-z]{3,9},? /.test(value) || !value.includes(':')) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(0, time - Date.now()) : undefined;
}

function transient(error: unknown): boolean {
  return error instanceof TransportError || (error instanceof APIError && (
    TRANSIENT_STATUSES.has(error.status) || (error.status === 429 && TRANSIENT_RATE_CODES.has(error.code))
  ));
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function discard(stream: { cancel(): Promise<void> } | null): void {
  void stream?.cancel().catch(() => undefined);
}

function serialize(body: unknown): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(body);
  } catch {
    throw new TypeError('The request body must be JSON serializable');
  }
  if (text === undefined) throw new TypeError('The request body must be JSON serializable');
  if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new TypeError('The request body exceeds 8192 UTF-8 bytes');
  return text;
}

async function readJson(response: Response, limit: number, deadline: RequestDeadline): Promise<unknown> {
  const body = response.body;
  if (!body) throw new ProtocolError('Missing JSON response body');
  const declared = response.headers.get('Content-Length');
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > limit) {
    discard(body);
    throw new ProtocolError('The JSON response exceeds the configured byte limit');
  }

  const reader = body.getReader();
  let complete = false;
  const read = async () => {
    let bytes = new Uint8Array(0);
    let length = 0;
    while (true) {
      deadline.check();
      const chunk = await reader.read().catch(() => { throw new TransportError('The HTTP response could not be read'); });
      if (chunk.done) {
        complete = true;
        return bytes.subarray(0, length);
      }
      const nextLength = length + chunk.value.byteLength;
      if (nextLength > limit) throw new ProtocolError('The JSON response exceeds the configured byte limit');
      if (nextLength > bytes.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(nextLength, bytes.length * 2, 4096)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(chunk.value, length);
      length = nextLength;
    }
  };

  try {
    const bytes = await deadline.wait(read());
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new ProtocolError('Invalid JSON response');
    }
    deadline.check();
    return value;
  } finally {
    if (!complete) discard(reader);
    reader.releaseLock();
  }
}

type RequestedRange = { start: bigint | undefined; end: bigint | undefined };

function parseRequestedRange(value: string): RequestedRange {
  const match = typeof value === 'string' ? REQUEST_RANGE.exec(value) : null;
  if (!match || (!match[1] && !match[2])) throw new TypeError('Range must specify a single bytes range');
  return { start: match[1] ? BigInt(match[1]) : undefined, end: match[2] ? BigInt(match[2]) : undefined };
}

function exportLength(response: Response, requested: RequestedRange | undefined): bigint | undefined {
  const lengthHeader = response.headers.get('Content-Length');
  if (lengthHeader !== null && !/^[0-9]{1,30}$/.test(lengthHeader)) {
    throw new ProtocolError('Invalid export content length');
  }
  const length = lengthHeader === null ? undefined : BigInt(lengthHeader);
  const range = response.headers.get('Content-Range');
  if (requested === undefined) {
    if (response.status !== 200 || range !== null) throw new ProtocolError('Unexpected partial export');
    return length;
  }
  if (response.status !== 206) throw new ProtocolError('The server did not honor the requested export range');

  const served = range === null ? null : RESPONSE_RANGE.exec(range);
  if (!served) throw new ProtocolError('Invalid export range');
  const first = BigInt(served[1]!);
  const last = BigInt(served[2]!);
  const size = BigInt(served[3]!);
  const { start, end } = requested;
  const suffix = end ?? 0n;
  const expectedFirst = start ?? (suffix < size ? size - suffix : 0n);
  const expectedLast = start !== undefined && end !== undefined && end < size ? end : size - 1n;
  if (first > last || last >= size || first !== expectedFirst || last !== expectedLast) {
    throw new ProtocolError('Returned export range differs from the requested range');
  }
  const rangeLength = last - first + 1n;
  if (length !== undefined && length !== rangeLength) throw new ProtocolError('Export content length differs from its range');
  return rangeLength;
}

function streamExport(
  source: ReadableStream<Uint8Array> | null,
  bytesExpected: bigint | undefined,
  signal: AbortSignal,
  abortFetch: () => void,
): Pick<Download, 'body' | 'close'> {
  const reader = source?.getReader();
  let bytesRead = 0n;
  let closed = false;
  let downstream: ReadableStreamDefaultController<Uint8Array>;
  const finish = (cancel: boolean) => {
    closed = true;
    signal.removeEventListener('abort', onAbort);
    if (cancel) {
      // Early Node 22 may leave the socket open after cancelling only the body reader.
      abortFetch();
      if (reader) discard(reader);
    }
    reader?.releaseLock();
  };
  const fail = (error: ProtocolError | TransportError) => {
    if (closed) return;
    downstream.error(error);
    finish(true);
  };
  const onAbort = () => fail(new RequestAbortedError());
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      downstream = controller;
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    },
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array> | undefined;
      try {
        chunk = await reader?.read();
      } catch {
        fail(new TransportError('The export stream could not be read'));
        return;
      }
      if (closed) return;
      if (bytesExpected !== undefined) {
        if (chunk && !chunk.done) bytesRead += BigInt(chunk.value.byteLength);
        if (bytesRead > bytesExpected || ((!chunk || chunk.done) && bytesRead !== bytesExpected)) {
          fail(new ProtocolError('Export bytes differ from the declared content length'));
          return;
        }
      }
      if (!chunk || chunk.done) {
        controller.close();
        finish(false);
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel() {
      finish(true);
    },
  }, { highWaterMark: 0 });
  return {
    body,
    async close() {
      if (closed) return;
      downstream.close();
      finish(true);
    },
  };
}

interface PreparedRequest {
  url: URL;
  init: RequestInit & { headers: Headers };
  retryable: boolean;
}

/** One-origin HTTP transport for Node's built-in Fetch. */
export class Transport {
  readonly #origin: string;
  readonly #apiKey: string | undefined;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #maxResponseBytes: number;

  constructor(options: ClientOptions = {}) {
    this.#origin = originFrom(options.baseUrl ?? DEFAULT_ORIGIN);
    const key = options.apiKey;
    this.#apiKey = key === undefined && this.#origin === DEFAULT_ORIGIN
      ? process.env.DATAFORTENNIS_API_KEY : key ?? undefined;
    if (this.#apiKey !== undefined && (typeof this.#apiKey !== 'string' || !/^[!-~]{1,2048}$/.test(this.#apiKey))) {
      throw new TypeError('API key must contain only printable non-space ASCII characters');
    }
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== 'function') throw new TypeError('fetch must be a function');
    this.#timeoutMs = timeoutValue(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.#maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(this.#maxRetries) || this.#maxRetries < 0 || this.#maxRetries > 5) {
      throw new TypeError('maxRetries must be an integer from 0 to 5');
    }
    this.#maxResponseBytes = options.maxResponseBytes ?? DEFAULT_RESPONSE_BYTES;
    if (!Number.isSafeInteger(this.#maxResponseBytes) || this.#maxResponseBytes < 1) {
      throw new TypeError('maxResponseBytes must be a positive safe integer');
    }
  }

  #prepare(plan: RequestPlan, binary = false): PreparedRequest {
    if (typeof plan.path !== 'string' || !plan.path.startsWith('/') || plan.path.includes('//') || UNSAFE_PATH.test(plan.path)) {
      throw new TypeError('Expected an API path on the configured origin');
    }
    const url = new URL(plan.path, this.#origin);
    if (url.origin !== this.#origin) throw new TypeError('Expected an API path on the configured origin');
    if (plan.query) url.search = plan.query.toString();
    const headers = new Headers({
      Accept: binary ? EXPORT_TYPES.join(', ') : 'application/json',
      'User-Agent': `datafortennis-node/${SDK_VERSION}`,
    });
    const idempotency = plan.idempotency ?? 'none';
    if (plan.idempotencyKey !== undefined && (idempotency === 'none'
      || typeof plan.idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(plan.idempotencyKey))) {
      throw new TypeError('Invalid or unsupported idempotency key');
    }
    if (idempotency === 'required' && plan.idempotencyKey === undefined) {
      throw new TypeError('An explicit idempotency key is required');
    }
    if (idempotency !== 'none') headers.set('Idempotency-Key', plan.idempotencyKey ?? randomUUID());

    if (plan.auth === 'required') {
      if (this.#apiKey === undefined) throw new AuthenticationError(401, 'MISSING_API_KEY');
      headers.set('Authorization', `Bearer ${this.#apiKey}`);
    }
    const init: PreparedRequest['init'] = { method: plan.method, headers, redirect: 'manual', credentials: 'omit' };
    if (plan.body !== undefined) {
      if (plan.method === 'GET') throw new TypeError('GET does not accept a request body');
      init.body = serialize(plan.body);
      headers.set('Content-Type', 'application/json');
    }
    return { url, init, retryable: !binary && plan.method === 'GET' && (plan.auth === 'none' || idempotency !== 'none') };
  }

  async #send(request: PreparedRequest, deadline: RequestDeadline): Promise<Response> {
    deadline.check();
    let response: Response;
    try {
      const pending = this.#fetch(request.url, { ...request.init, signal: deadline.signal }).then(value => {
        if (deadline.signal.aborted) discard(value.body);
        return value;
      });
      response = await deadline.wait(pending);
    } catch {
      deadline.check();
      throw new TransportError('HTTP request failed');
    }
    try {
      deadline.check();
      if (response.status === 0 || response.redirected || (response.url !== '' && response.url !== request.url.href)) {
        throw new ProtocolError('Unexpected response URL or status');
      }
      return response;
    } catch (error) {
      discard(response.body);
      throw error;
    }
  }

  #safeField(value: unknown, pattern: RegExp): string | undefined {
    if (typeof value !== 'string' || !pattern.test(value) || (this.#apiKey !== undefined && value.includes(this.#apiKey))) {
      return undefined;
    }
    return value;
  }

  #responseInfo(response: Response): ResponseInfo {
    const requestId = this.#safeField(response.headers.get('X-Request-Id'), IDENTIFIER);
    const operationId = this.#safeField(response.headers.get('X-Operation-Id'), IDENTIFIER);
    return { status: response.status, ...(requestId && { requestId }), ...(operationId && { operationId }) };
  }

  #candidates(value: unknown): readonly IdentityCandidate[] {
    if (!Array.isArray(value) || value.length > 50) throw new ProtocolError('Invalid identity conflict response');
    const rows = value.map((entry: unknown) => {
      const row = record(entry);
      const index = row?.index;
      const status = row?.status;
      const ids = row?.own_ids;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 50
        || (status !== 'ambiguous' && status !== 'resolved' && status !== 'unresolved')
        || !Array.isArray(ids) || ids.length > 6) {
        throw new ProtocolError('Invalid identity conflict response');
      }
      const ownIds = ids.map((id: unknown) => {
        const safe = this.#safeField(id, /^(mat|ply)_[a-f0-9-]{36}$/);
        if (safe === undefined) throw new ProtocolError('Invalid identity conflict response');
        return safe;
      });
      if (new Set(ownIds).size !== ownIds.length) throw new ProtocolError('Invalid identity conflict response');
      return Object.freeze({ index, status, ownIds: Object.freeze(ownIds) });
    });
    return Object.freeze(rows);
  }

  async #apiError(response: Response, deadline: RequestDeadline): Promise<APIError> {
    let payload: Record<string, unknown> | undefined;
    if (response.status < 400) {
      discard(response.body);
    } else {
      try {
        payload = record(await readJson(response, Math.min(this.#maxResponseBytes, MAX_ERROR_BYTES), deadline));
      } catch {
        deadline.check();
      }
    }
    const detail = payload && Object.hasOwn(payload, 'error') ? record(payload.error) : payload;
    const code = this.#safeField(detail?.code, /^[A-Z][A-Z0-9_]{0,80}$/) ?? 'HTTP_ERROR';
    const requestId = this.#safeField(detail?.request_id, IDENTIFIER) ?? this.#responseInfo(response).requestId;
    const status = response.status;
    const details = {
      requestId,
      retryAfterMs: retryAfterMs(response.headers.get('Retry-After')),
      contentRange: status === 416 ? this.#safeField(response.headers.get('Content-Range'), /^bytes \*\/[0-9]{1,30}$/) : undefined,
    };
    if (status === 409 && code === 'AMBIGUOUS_IDENTITY') {
      return new AmbiguousIdentityError(this.#candidates(payload?.data), details);
    }
    if (status === 429 && QUOTA_CODES.has(code)) return new QuotaExceededError(status, code, details);
    const ErrorType = status >= 500 && status < 600 ? ServerError : STATUS_ERRORS[status] ?? APIError;
    return new ErrorType(status, code, details);
  }

  async json(plan: RequestPlan): Promise<{ body: unknown; response: ResponseInfo }> {
    const request = this.#prepare(plan);
    const deadline = new RequestDeadline(timeoutValue(plan.timeoutMs ?? this.#timeoutMs), plan.signal);
    const retries = request.retryable ? this.#maxRetries : 0;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await this.#send(request, deadline);
          if (!response.ok) throw await this.#apiError(response, deadline);
          const body = await readJson(response, this.#maxResponseBytes, deadline);
          return { body, response: this.#responseInfo(response) };
        } catch (error) {
          deadline.check();
          if (attempt === retries || !transient(error)) throw error;
          const waitMs = (error instanceof APIError ? error.retryAfterMs : undefined) ?? 250 * 2 ** attempt;
          if (waitMs > MAX_RETRY_WAIT_MS || waitMs >= deadline.remainingMs) throw error;
          await sleep(waitMs, undefined, { signal: deadline.signal }).catch(() => deadline.check());
        }
      }
    } finally {
      deadline.stopTimer();
    }
  }

  async download(plan: RequestPlan): Promise<Download> {
    if (plan.method !== 'GET' || plan.auth !== 'required' || (plan.idempotency ?? 'none') !== 'none') {
      throw new TypeError('Export downloads require a private GET without idempotency');
    }
    const range = plan.range === undefined ? undefined : parseRequestedRange(plan.range);
    const ifMatch = plan.ifMatch;
    if (ifMatch !== undefined && (typeof ifMatch !== 'string' || !/^[ -~]{1,512}$/.test(ifMatch) || ifMatch.trim() === '')) {
      throw new TypeError('Invalid If-Match header');
    }
    const request = this.#prepare(plan, true);
    const { headers } = request.init;
    // Fetch sends identity encoding automatically whenever Range is present.
    if (plan.range === undefined) headers.set('Accept-Encoding', 'identity');
    else headers.set('Range', plan.range);
    if (ifMatch !== undefined) headers.set('If-Match', ifMatch);
    const deadline = new RequestDeadline(timeoutValue(plan.timeoutMs ?? this.#timeoutMs), plan.signal);
    let response: Response | undefined;
    let transferred = false;
    try {
      response = await this.#send(request, deadline);
      if (!response.ok) throw await this.#apiError(response, deadline);
      const status = response.status;
      if (status !== 200 && status !== 206) throw new ProtocolError('Unexpected export status');
      const mediaType = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (mediaType !== EXPORT_TYPES[0] && mediaType !== EXPORT_TYPES[1]) {
        throw new ProtocolError('Unexpected export content type');
      }
      const encoding = response.headers.get('Content-Encoding')?.toLowerCase() ?? 'identity';
      if (encoding !== 'identity') throw new ProtocolError('Unexpected export content encoding');
      const expectedBytes = exportLength(response, range);
      const contentLength = expectedBytes !== undefined && expectedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(expectedBytes) : undefined;
      const contentRange = this.#safeField(response.headers.get('Content-Range'), RESPONSE_RANGE);
      const etag = this.#safeField(response.headers.get('ETag'), ENTITY_TAG);
      if (etag !== undefined && ifMatch !== undefined && ENTITY_TAG.test(ifMatch) && etag !== ifMatch) {
        throw new ProtocolError('Returned export ETag differs from If-Match');
      }
      const acceptsBytes = response.headers.get('Accept-Ranges')?.toLowerCase() === 'bytes';
      deadline.check();
      const stream = streamExport(response.body, expectedBytes, deadline.signal, () => deadline.abort());
      transferred = true;
      return {
        ...this.#responseInfo(response), ...stream, status, contentType: mediaType,
        ...(contentLength !== undefined && { contentLength }), ...(contentRange && { contentRange }),
        ...(etag && { etag }), ...(acceptsBytes && { acceptRanges: 'bytes' as const }),
      };
    } finally {
      deadline.stopTimer();
      if (!transferred && response) discard(response.body);
    }
  }
}
