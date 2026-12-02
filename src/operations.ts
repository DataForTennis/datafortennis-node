import { ProtocolError } from "./errors.js";
import { operations, resources, type OperationId, type ResourceName } from "./generated/catalogue.js";
import type { operations as CanonicalOperations } from "./generated/openapi.js";
import { Page, type ApiResponse, type Envelope } from "./page.js";
import type { Download, RequestPlan, ResponseInfo, Transport } from "./transport.js";

type ValueAt<Value, Key> = Key extends keyof Value ? Value[Key] : never;
type ParametersAt<Id extends OperationId, In> =
  NonNullable<ValueAt<CanonicalOperations[Id]["parameters"], In>>;
type PlainParams<Params> = [Params] extends [never] ? {} : Params;

type NumericQuery = "limit" | "season" | "set" | "side";
type QueryInput<Params> = {
  [Key in keyof Params]: Key extends NumericQuery ? Params[Key] | number : Params[Key];
};
type JsonContent<Spec> = ValueAt<ValueAt<Spec, "content">, "application/json">;
type BodyFor<Id extends OperationId> = JsonContent<NonNullable<CanonicalOperations[Id]["requestBody"]>>;
type Header<Id extends OperationId, Key> = ValueAt<ParametersAt<Id, "header">, Key>;
type OptionalHeader<Id extends OperationId, Wire, Client extends string> =
  [NonNullable<Header<Id, Wire>>] extends [never]
    ? {}
    : { [Key in Client]?: NonNullable<Header<Id, Wire>> };
type Table = typeof operations;
type IdempotencyInput<Id extends OperationId> =
  Table[Id]["idempotency"] extends "required" ? { idempotencyKey: string }
    : Table[Id]["idempotency"] extends "optional" ? { idempotencyKey?: string }
      : {};

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Exact path and query keys from OpenAPI, with typed bodies and client request options. */
type InputFor<Id extends OperationId> =
  PlainParams<ParametersAt<Id, "path">>
  & QueryInput<PlainParams<ParametersAt<Id, "query">>>
  & ([BodyFor<Id>] extends [never] ? {} : { body: BodyFor<Id> })
  & IdempotencyInput<Id>
  & OptionalHeader<Id, "Range", "range">
  & OptionalHeader<Id, "If-Match", "ifMatch">
  & RequestOptions;

export type OperationInput<Id extends OperationId> = Id extends OperationId ? InputFor<Id> : never;

type SuccessEnvelope<Id extends OperationId> = Extract<
  JsonContent<ValueAt<CanonicalOperations[Id]["responses"], 200 | 201 | 202>>,
  Envelope
>;
type ResultFor<Id extends OperationId> =
  Table[Id]["result"] extends "download" ? Download
    : Table[Id]["pagination"] extends "none" ? ApiResponse<SuccessEnvelope<Id>>
      : Page<SuccessEnvelope<Id>>;
export type OperationResult<Id extends OperationId> = Id extends OperationId ? ResultFor<Id> : never;

export type OperationArguments<Id extends OperationId> =
  Id extends OperationId
    ? {} extends InputFor<Id> ? [options?: InputFor<Id>] : [options: InputFor<Id>]
    : never;
type OperationMethod<Id extends OperationId> =
  (...args: OperationArguments<Id>) => Promise<OperationResult<Id>>;
type ResourceTable = typeof resources;
export type Resources = {
  readonly [Group in ResourceName]: {
    readonly [Name in keyof ResourceTable[Group]]: OperationMethod<
      Extract<ResourceTable[Group][Name], OperationId>
    >;
  };
};
export type OperationDescription<Id extends OperationId = OperationId> = Table[Id];

type Operation = OperationDescription;
type Dictionary = Record<string, unknown>;
type JsonEnvelope = { data: Dictionary | Dictionary[]; meta: Dictionary | null; page: WirePage | null };
type WirePage = { limit: number; next_cursor: string | null };
type WireParameter = {
  name: string;
  required: boolean;
  type: "string" | "integer" | "number" | "boolean" | "array";
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  nullable?: boolean;
  enum?: readonly (string | number | boolean)[];
};
type BodyField = Omit<WireParameter, "type"> & {
  type: WireParameter["type"] | "object";
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
};

const numericQueries: ReadonlySet<string> = new Set<NumericQuery>(["limit", "season", "set", "side"]);
const patterns = new Map<string, RegExp>();
const pathSegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const decimalInteger = /^(0|[1-9][0-9]*)$/;

function isObject(value: unknown): value is Dictionary {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInputObject(value: unknown): value is Dictionary {
  if (!isObject(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** Narrow an operation name received from JSON or another external input. */
export function isOperationId(id: unknown): id is OperationId {
  return typeof id === "string" && Object.hasOwn(operations, id);
}

export function describeOperation<Id extends OperationId>(id: Id): OperationDescription<Id> {
  if (!isOperationId(id)) throw new TypeError("Unknown Data for Tennis operation");
  return operations[id];
}

function parameterText(parameter: WireParameter, value: unknown, fromQuery: boolean): string {
  const invalid = () => new TypeError(`Invalid parameter: ${parameter.name}`);
  if (parameter.type === "string") {
    if (fromQuery && numericQueries.has(parameter.name) && typeof value === "number") {
      if (!Number.isSafeInteger(value)) throw invalid();
      value = String(value);
    }
    if (typeof value !== "string") throw invalid();
    if (parameter.minLength !== undefined || parameter.maxLength !== undefined) {
      const length = [...value].length;
      if ((parameter.minLength !== undefined && length < parameter.minLength)
        || (parameter.maxLength !== undefined && length > parameter.maxLength)) throw invalid();
    }
    if (parameter.pattern) {
      let pattern = patterns.get(parameter.pattern);
      if (!pattern) {
        pattern = new RegExp(parameter.pattern);
        patterns.set(parameter.pattern, pattern);
      }
      if (!pattern.test(value)) throw invalid();
    }
  } else if (parameter.type === "integer" || parameter.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)
      || (parameter.type === "integer" && !Number.isSafeInteger(value))
      || (parameter.minimum !== undefined && value < parameter.minimum)
      || (parameter.maximum !== undefined && value > parameter.maximum)) throw invalid();
  } else if (parameter.type !== "boolean" || typeof value !== "boolean") {
    throw invalid();
  }
  if (parameter.enum && !parameter.enum.includes(value as string | number | boolean)) throw invalid();
  return String(value);
}

function requestBody(operation: Operation, input: unknown): Dictionary {
  if (!isInputObject(input)) throw new TypeError("Expected a JSON body object");
  const allowed = new Set<string>();
  for (const field of operation.bodyProperties as readonly BodyField[]) {
    allowed.add(field.name);
    const value = input[field.name];
    if (value === undefined) {
      if (field.required) throw new TypeError(`Missing body field: ${field.name}`);
      continue;
    }
    if (value === null && field.nullable) continue;
    if (field.type === "object") {
      if (!isInputObject(value)) throw new TypeError(`Invalid body field: ${field.name}`);
    } else if (field.type === "array") {
      if (!Array.isArray(value) || (field.minItems !== undefined && value.length < field.minItems)
        || (field.maxItems !== undefined && value.length > field.maxItems)
        || (field.uniqueItems && new Set(value).size !== value.length)) {
        throw new TypeError(`Invalid body field: ${field.name}`);
      }
    } else {
      parameterText({ ...field, type: field.type }, value, false);
    }
  }
  if (Object.keys(input).some(key => !allowed.has(key))) {
    throw new TypeError("Body includes an unsupported field for this operation");
  }
  return input;
}

function requestPlan(operation: Operation, input: unknown): RequestPlan {
  const options = input === undefined ? {} : input;
  if (!isInputObject(options)) throw new TypeError("Expected an options object");
  const keys = new Set(["signal", "timeoutMs"]);
  const query = new URLSearchParams();
  let path: string = operation.path;
  for (const parameter of operation.pathParameters) {
    keys.add(parameter.name);
    const value = parameterText(parameter, options[parameter.name], false);
    if (!pathSegment.test(value)) throw new TypeError("Expected one canonical path identifier");
    path = path.replace(`{${parameter.name}}`, encodeURIComponent(value));
  }
  for (const parameter of operation.queryParameters) {
    keys.add(parameter.name);
    const value = options[parameter.name];
    if (value === null && !parameter.required && (parameter as WireParameter).nullable) continue;
    if (value !== undefined) {
      query.set(parameter.name, parameterText(parameter, value, true));
    } else if (parameter.required) {
      throw new TypeError(`Missing parameter: ${parameter.name}`);
    }
  }
  const plan: RequestPlan = {
    path, query, method: operation.method, auth: operation.auth, idempotency: operation.idempotency,
  };
  if (operation.hasBody) {
    keys.add("body");
    plan.body = requestBody(operation, options.body);
  }
  if (operation.idempotency !== "none") {
    keys.add("idempotencyKey");
    if (options.idempotencyKey !== undefined) {
      if (typeof options.idempotencyKey !== "string") throw new TypeError("Invalid idempotency key");
      plan.idempotencyKey = options.idempotencyKey;
    } else if (operation.idempotency === "required") {
      throw new TypeError("This operation requires an idempotency key");
    }
  }
  if (operation.result === "download") {
    for (const key of ["range", "ifMatch"] as const) {
      keys.add(key);
      if (options[key] === undefined) continue;
      if (typeof options[key] !== "string") throw new TypeError(`Invalid ${key}`);
      plan[key] = options[key];
    }
  }
  if (Object.keys(options).some(key => !keys.has(key))) {
    throw new TypeError("Options include an unsupported parameter for this operation");
  }
  if (options.signal !== undefined) {
    if (!(options.signal instanceof AbortSignal)) throw new TypeError("Expected an AbortSignal");
    plan.signal = options.signal;
  }
  if (options.timeoutMs !== undefined) {
    if (typeof options.timeoutMs !== "number") throw new TypeError("Expected a numeric timeoutMs");
    plan.timeoutMs = options.timeoutMs;
  }
  return plan;
}

function envelope(value: unknown, result: "object" | "array"): JsonEnvelope {
  if (!isObject(value) || value.error !== null ||
    (result === "array" ? !Array.isArray(value.data) || !value.data.every(isObject) : !isObject(value.data))
    || (value.meta !== null && !isObject(value.meta))) {
    throw new ProtocolError("Unexpected JSON response envelope");
  }
  const page = value.page;
  if (page !== null && (
    !isObject(page) || typeof page.limit !== "number" || !Number.isSafeInteger(page.limit) || page.limit < 1
    || (page.next_cursor !== null && (
      typeof page.next_cursor !== "string" || page.next_cursor.length === 0
    ))
  )) {
    throw new ProtocolError("Invalid pagination metadata");
  }
  return value as JsonEnvelope;
}

interface Snapshot {
  release: string;
  epoch: string;
  edition: string | null;
}

function snapshot(meta: Dictionary | null, kind: Operation["pagination"]): Snapshot | null {
  if (kind !== "archive" && kind !== "free" && kind !== "changes") return null;
  if (!meta || typeof meta.release_id !== "string" || !meta.release_id
    || typeof meta.epoch !== "string" || !decimalInteger.test(meta.epoch)) {
    throw new ProtocolError("Missing or invalid release snapshot metadata");
  }
  let edition = null;
  if (kind === "free") {
    const onboarding = meta.onboarding;
    if (!isObject(onboarding) || typeof onboarding.edition_id !== "string" || !onboarding.edition_id
      || onboarding.quota_units_milli !== "0") {
      throw new ProtocolError("Missing or invalid Free edition metadata");
    }
    edition = onboarding.edition_id;
  }
  if (kind === "changes" && (!isObject(meta.change_feed) || meta.change_feed.high_water !== meta.epoch)) {
    throw new ProtocolError("Change feed high water does not match the release epoch");
  }
  return { release: meta.release_id, epoch: meta.epoch, edition };
}

function response(
  operation: Operation, body: unknown, info: ResponseInfo,
): ApiResponse<JsonEnvelope> {
  if (!(operation.acceptedStatuses as readonly number[]).includes(info.status) || operation.result === "download") {
    throw new ProtocolError("Unexpected success status for this operation");
  }
  const value = envelope(body, operation.result);
  if (operation.pagination === "none" && operation.path.startsWith("/onboarding/v1/tournament")) {
    const pinned = snapshot(value.meta, "free");
    if (operation.path === "/onboarding/v1/tournament"
      && (!isObject(value.data) || value.data.edition_id !== pinned?.edition)) {
      throw new ProtocolError("Free edition does not match response metadata");
    }
  }
  if (operation.path === "/onboarding/v1/match") {
    snapshot(value.meta, "archive");
    const onboarding = value.meta?.onboarding;
    if (onboarding !== undefined && (!isObject(onboarding) || onboarding.quota_units_milli !== "0")) {
      throw new ProtocolError("Invalid fixed sample usage metadata");
    }
  }
  return { data: value.data, meta: value.meta, page: value.page, error: null, ...info };
}

function sameSnapshot(current: Snapshot | null, previous: Snapshot): boolean {
  return current?.release === previous.release && current.epoch === previous.epoch
    && current.edition === previous.edition;
}

async function loadPage(
  transport: Transport, operation: Operation, plan: RequestPlan, expected: Snapshot | null = null,
): Promise<Page<JsonEnvelope>> {
  const request = await transport.json(plan);
  const value = response(operation, request.body, request.response);
  const pin = snapshot(value.meta, operation.pagination);
  if (expected !== null && !sameSnapshot(pin, expected)) {
    throw new ProtocolError("Page does not belong to the same snapshot");
  }
  const content = isObject(plan.body) ? plan.body : undefined;
  const release = content?.release ?? plan.query?.get("release");
  if (release !== null && release !== undefined && pin?.release !== release) {
    throw new ProtocolError("Page does not belong to the requested release");
  }
  const pageLimit = value.page?.limit;
  const nextCursor = value.page?.next_cursor ?? null;
  const cursorParameter = operation.cursor === "body"
    ? (operation.bodyProperties as readonly BodyField[]).find(parameter => parameter.name === "cursor")
    : (operation.queryParameters as readonly WireParameter[]).find(parameter => parameter.name === "cursor");
  if (nextCursor !== null && cursorParameter?.maxLength !== undefined
    && nextCursor.length > cursorParameter.maxLength) {
    throw new ProtocolError("Continuation cursor exceeds the operation limit");
  }
  const currentCursor = content?.cursor ?? plan.query?.get("cursor");
  const follow = (cursor: string, signal?: AbortSignal) => {
    const { idempotencyKey: _key, ...next } = plan;
    const signals = [plan.signal, signal].filter((value): value is AbortSignal => value !== undefined);
    if (signals.length > 1) next.signal = AbortSignal.any(signals);
    else if (signal) next.signal = signal;
    const archive = operation.pagination === "archive" || operation.pagination === "changes";
    if (operation.cursor === "body") {
      next.body = { ...content, cursor, ...(pageLimit !== undefined ? { limit: pageLimit } : {}),
        ...(archive && pin ? { release: pin.release } : {}) };
    } else {
      const query = new URLSearchParams(plan.query);
      query.set("cursor", cursor);
      if (pageLimit !== undefined) query.set("limit", String(pageLimit));
      if (archive && pin) query.set("release", pin.release);
      next.query = query;
    }
    return loadPage(transport, operation, next, pin);
  };
  return new Page(value, typeof currentCursor === "string" ? currentCursor : null, nextCursor, follow);
}

export async function execute<Id extends OperationId>(
  transport: Transport, id: Id, input: unknown,
): Promise<OperationResult<Id>> {
  const operation = describeOperation(id);
  const plan = requestPlan(operation, input);
  if (operation.result === "download") {
    return await transport.download(plan) as OperationResult<Id>;
  }
  if (operation.pagination !== "none") {
    if (operation.cursor === "body") {
      try {
        plan.body = structuredClone(plan.body);
      } catch {
        throw new TypeError("Expected a serializable JSON body");
      }
    }
    return await loadPage(transport, operation, plan) as OperationResult<Id>;
  }
  const received = await transport.json(plan);
  return response(operation, received.body, received.response) as OperationResult<Id>;
}

export function bindResources(transport: Transport): Resources {
  const groups = Object.entries(resources).map(([group, methods]) => [
    group,
    Object.freeze(Object.fromEntries(Object.entries(methods).map(([name, id]) => [
      name, (options?: unknown) => execute(transport, id, options),
    ]))),
  ]);
  return Object.freeze(Object.fromEntries(groups)) as Resources;
}
