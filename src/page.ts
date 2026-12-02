import { ProtocolError, RequestAbortedError } from "./errors.js";
import type { ResponseInfo } from "./transport.js";

/** Successful REST envelope before it is decorated with HTTP metadata. */
export interface Envelope {
  data: unknown;
  meta: unknown;
  page: unknown;
}

export interface ApiResponse<Wire extends Envelope = Envelope> extends ResponseInfo {
  readonly data: Wire["data"];
  readonly meta: Wire["meta"];
  readonly page: Wire["page"];
  readonly error: null;
}

export interface ContinuationOptions {
  signal?: AbortSignal;
}

export interface PageOptions extends ContinuationOptions {
  /** Includes the already-fetched page. */
  maxPages?: number;
}

export interface RowOptions extends PageOptions {
  maxRows?: number;
}

export type Row<Wire extends Envelope> =
  Wire["data"] extends readonly (infer Item)[] ? Item : never;

function bound(value: number | undefined, name: string): number {
  if (value === undefined) return Infinity;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function ensureActive(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new RequestAbortedError();
}

/** A fetched page with lazy continuations bound to its original query. */
export class Page<Wire extends Envelope> implements ApiResponse<Wire>, AsyncIterable<Row<Wire>> {
  readonly data: Wire["data"];
  readonly meta: Wire["meta"];
  readonly page: Wire["page"];
  readonly error = null;
  readonly status: number;
  readonly requestId?: string;
  readonly operationId?: string;
  readonly #rows: readonly Row<Wire>[];
  readonly #currentCursor: string | null;
  readonly #nextCursor: string | null;
  readonly #follow: (
    cursor: string,
    signal?: AbortSignal,
  ) => Promise<Page<Wire>>;

  /** @internal Pages are created by the SDK. */
  constructor(
    result: ApiResponse<Wire>,
    currentCursor: string | null,
    nextCursor: string | null,
    follow: (cursor: string, signal?: AbortSignal) => Promise<Page<Wire>>,
  ) {
    this.data = result.data;
    this.meta = result.meta;
    this.page = result.page;
    this.status = result.status;
    if (result.requestId !== undefined) this.requestId = result.requestId;
    if (result.operationId !== undefined) this.operationId = result.operationId;
    this.#rows = result.data as readonly Row<Wire>[];
    this.#currentCursor = currentCursor;
    this.#nextCursor = nextCursor;
    this.#follow = follow;
  }

  /** Fetch one continuation. Returns null without a request at the end. */
  async nextPage(options: ContinuationOptions = {}): Promise<Page<Wire> | null> {
    ensureActive(options.signal);
    if (this.#nextCursor === null) return null;
    if (this.#nextCursor === this.#currentCursor) {
      throw new ProtocolError("Server returned a repeated continuation cursor");
    }
    return this.#follow(this.#nextCursor, options.signal);
  }

  /** Yield the current page first. A short or empty page may still have a continuation. */
  async *iterPages(options: PageOptions = {}): AsyncGenerator<Page<Wire>> {
    const remaining = bound(options.maxPages, "maxPages");
    const seen = new Set([this.#currentCursor]);
    let current: Page<Wire> = this;
    for (let index = 0; index < remaining; index++) {
      ensureActive(options.signal);
      yield current;
      const cursor = current.#nextCursor;
      if (cursor === null || index + 1 >= remaining) return;
      if (seen.has(cursor)) {
        throw new ProtocolError("Server returned a repeated continuation cursor");
      }
      ensureActive(options.signal);
      seen.add(cursor);
      current = await current.#follow(cursor, options.signal);
    }
  }

  /** Yield rows on demand. A limit stops iteration before requesting an extra page. */
  async *iterRows(options: RowOptions = {}): AsyncGenerator<Row<Wire>> {
    const remaining = bound(options.maxRows, "maxRows");
    if (remaining === 0) return;
    let count = 0;
    for await (const page of this.iterPages(options)) {
      for (const row of page.#rows) {
        ensureActive(options.signal);
        yield row;
        if (++count >= remaining) return;
      }
    }
  }

  [Symbol.asyncIterator](): AsyncGenerator<Row<Wire>> {
    return this.iterRows();
  }
}
