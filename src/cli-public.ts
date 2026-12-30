import { SDK_VERSION } from "./version.js";

export class CliError extends Error {
  constructor(
    readonly code: 2 | 3 | 4 | 5,
    message: string,
  ) {
    super(message);
  }
}

export const invalid = () => new CliError(2, "Invalid arguments. See datafortennis --help.");
export const unavailable = () =>
  new CliError(5, "The public service is unavailable or returned an unexpected response.");
export const site = "https://datafortennis.com";
export const mcp = "https://mcp.datafortennis.com/mcp";
const protocol = "2026-07-28";
const MAX_PUBLIC_BYTES = 512 * 1024;
type RecordValue = Record<string, unknown>;

export function object(x: unknown): RecordValue {
  if (!x || Array.isArray(x) || typeof x !== "object") throw unavailable();
  return x as RecordValue;
}
export function list(x: unknown): RecordValue[] {
  if (!Array.isArray(x)) throw unavailable();
  return x.map(object);
}
export function text(x: unknown): string {
  if (typeof x !== "string" || !x || /[\u0000-\u001f\u007f-\u009f]/.test(x)) throw unavailable();
  return x;
}
export function count(x: unknown): number {
  if (typeof x !== "number" || !Number.isSafeInteger(x) || x < 0) throw unavailable();
  return x;
}

async function body(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PUBLIC_BYTES) throw unavailable();
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Endpoints are fixed. Catalog URLs never become request destinations.
export function publicClient(send: typeof fetch) {
  const signal = AbortSignal.timeout(15_000);
  async function request(url: string, init: RequestInit = {}) {
    try {
      const r = await send(url, {
        ...init,
        signal,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      });
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        if (r.status === 401 || r.status === 403) throw new CliError(3, "Access denied.");
        if (r.status === 429) throw new CliError(4, "Public request limit reached. Retry later.");
        if (r.status === 400 || r.status === 410 || r.status === 422) throw invalid();
        throw unavailable();
      }
      const mime = r.headers.get("content-type")?.split(";")[0]?.trim();
      const raw = await body(r);
      if (mime === "text/event-stream" && url === mcp) {
        const lines = raw.split(/\r?\n/).filter((line) => line.startsWith("data:"));
        if (lines.length !== 1) throw unavailable();
        return object(JSON.parse(lines[0]!.slice(5)));
      }
      if (mime !== "application/json") throw unavailable();
      return object(JSON.parse(raw));
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw unavailable();
    }
  }
  const get = (path: string) => request(site + path, { headers: { accept: "application/json" } });
  async function catalog() {
    const v = await get("/api/agent-catalog");
    if (v.schemaVersion !== 1 || object(v.links).productMcp !== mcp) throw unavailable();
    text(v.revision);
    object(v.products);
    return v;
  }
  async function sandbox(resource: "manifest" | "points", cursor?: string) {
    const suffix = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
    const data = await get("/api/sandbox/v1/" + resource + suffix);
    if (data.billable !== false || data.environment !== "sandbox") throw unavailable();
    text(data.version);
    return data;
  }
  // The public product endpoint supports stateless requests for this protocol version.
  async function rpc(filters?: RecordValue) {
    const method = filters ? "tools/call" : "tools/list";
    const name = "check_coverage";
    const params = {
      ...(filters ? { name, arguments: filters } : {}),
      _meta: {
        "io.modelcontextprotocol/protocolVersion": protocol,
        "io.modelcontextprotocol/clientInfo": { name: "datafortennis", version: SDK_VERSION },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
    const envelope = await request(mcp, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-method": method,
        "mcp-protocol-version": protocol,
        ...(filters ? { "mcp-name": name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (envelope.jsonrpc !== "2.0" || envelope.id !== 1) throw unavailable();
    if (envelope.error && object(envelope.error).code === -32602) throw invalid();
    if (envelope.error) throw unavailable();
    const result = object(envelope.result);
    if (result.isError === true) {
      const error = list(result.content ?? [])[0];
      if (error && typeof error.text === "string" && error.text.includes("catalog_unavailable"))
        throw unavailable();
      throw invalid();
    }
    return filters ? object(result.structuredContent) : result;
  }

  async function doctor() {
    let stage = "product catalog";
    try {
      const c = await catalog();
      stage = "ARD discovery";
      const ard = await get("/.well-known/ard.json");
      const path = "/agents/product-mcp.json";
      if (
        !list(ard.entries).some(
          (v) => v.identifier === "urn:air:datafortennis.com:server:product" && v.url === site + path,
        )
      )
        throw unavailable();
      stage = "MCP descriptor";
      const descriptor = await get(path);
      if (
        descriptor.name !== "com.datafortennis/product" ||
        !list(descriptor.remotes).some((r) => r.type === "streamable-http" && r.url === mcp)
      )
        throw unavailable();
      stage = "product MCP tools";
      const tools = list((await rpc()).tools);
      if (!["check_coverage", "get_pricing"].every((name) => tools.some((t) => t.name === name)))
        throw unavailable();
      stage = "public sandbox";
      const manifest = await sandbox("manifest");
      return {
        data: {
          catalog: c.revision,
          discovery: descriptor.name,
          mcp,
          tools: tools.length,
          sandbox: manifest.version,
        },
        text:
          "Catalog and discovery OK\nProduct MCP OK (" +
          tools.length +
          " tools)\nSandbox OK (" +
          text(manifest.version) +
          ")",
      };
    } catch (e) {
      const error = e instanceof CliError ? e : unavailable();
      throw new CliError(error.code, "Check failed for " + stage + ". " + error.message);
    }
  }
  return { catalog, sandbox, doctor, rpc };
}
