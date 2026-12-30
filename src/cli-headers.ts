import { CliError } from "./cli-public.js";

interface Policy {
  name: string;
  q?: number;
  a?: number;
  w?: number;
}

const invalid = () =>
  new CliError(
    2,
    "Supply one bounded HTTP response header block with numeric Data for Tennis quota values.",
  );
const MAX_BYTES = 16_384;
const usageUrl = "https://console.datafortennis.com/?view=usage";

export async function stdinHeaders(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const parts: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw invalid();
      parts.push(chunk);
    }
    return Buffer.concat(parts).toString("utf8");
  } catch {
    throw invalid();
  }
}

function numeric(raw: string): number {
  if (!/^\d{1,15}$/.test(raw)) throw invalid();
  return Number(raw);
}

// Never reflect unrecognized header names, policy identifiers, or values.
export function usage(input: string) {
  if (Buffer.byteLength(input) > MAX_BYTES) throw invalid();
  const policies = new Map<string, Policy>();
  let retryAfterSeconds: number | undefined;
  let endOfHeaders = false;
  let firstLine = true;
  for (const line of input.split(/\r?\n/)) {
    if (!line.trim()) {
      endOfHeaders = true;
      continue;
    }
    if (endOfHeaders || (!firstLine && /^HTTP\//i.test(line))) throw invalid();
    firstLine = false;
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const field = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === "retry-after") {
      if (retryAfterSeconds !== undefined) throw invalid();
      retryAfterSeconds = numeric(value);
      continue;
    }
    if (field !== "ratelimit" && field !== "ratelimit-policy") continue;
    for (const item of value.split(",")) {
      const [name, ...pairs] = item.trim().split(";");
      if (!name || !/^(burst|period|tournament|minute|sample)$/.test(name)) throw invalid();
      const p: Policy = policies.get(name) ?? { name };
      const required = field === "ratelimit" ? "a" : "q";
      if (p[required] !== undefined) throw invalid();
      for (const pair of pairs) {
        const match = /^([qaw])=(\d+)$/.exec(pair.trim());
        if (!match) throw invalid();
        const key = match[1] as "q" | "a" | "w";
        if (key !== required && key !== "w") throw invalid();
        const n = numeric(match[2]!);
        if ((key !== "a" && n === 0) || (p[key] !== undefined && (key !== "w" || p[key] !== n)))
          throw invalid();
        p[key] = n;
      }
      if (p[required] === undefined) throw invalid();
      policies.set(name, p);
    }
  }
  if (!policies.size && retryAfterSeconds === undefined) {
    if (input.trim()) throw invalid();
    return {
      data: { url: usageUrl, policies: [] },
      text:
        "For current account usage, sign in at " +
        usageUrl +
        "\nOr pipe response headers to datafortennis usage. This command makes no API request.",
    };
  }
  const entries = Array.from(policies.values());
  if (entries.some((p) => p.a !== undefined && p.q !== undefined && p.a > p.q)) throw invalid();
  const lines = entries.map(
    (p) =>
      p.name +
      "  remaining " +
      (p.a ?? "unknown") +
      "  limit " +
      (p.q ?? "unknown") +
      (p.w === undefined ? "" : "  window " + p.w + "s"),
  );
  if (retryAfterSeconds !== undefined) lines.push("Retry after " + retryAfterSeconds + "s");
  return { data: { policies: entries, retryAfterSeconds }, text: lines.join("\n") };
}
