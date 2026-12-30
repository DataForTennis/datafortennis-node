import { SDK_VERSION } from "./version.js";
import { usage, stdinHeaders } from "./cli-headers.js";
import { count, invalid, list, object, publicClient, text, unavailable } from "./cli-public.js";

const help = [
  "datafortennis <command> [--json]",
  "  pricing                         Compare API plans and one-time archive prices",
  "  coverage --year 2025            Check ATP point coverage for a tournament year",
  "    [--circuit atp|challenger] [--field pbp|matchStats|rally|serveSpeed]",
  "    [--name Wimbledon | --edition-id ID] [--cursor NEXT]",
  "  sample [--cursor NEXT]          Inspect public sandbox points, one page at a time",
  "  doctor                          Check catalog, discovery, product MCP and sandbox",
  "  usage                           Read quota headers from stdin or open the usage link",
  "  --version, --help               Show installed version or help offline",
  "No API key or payment is required. Values reflect the published coverage snapshot.",
].join("\n");

function options(args: string[], allowed: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!,
      value = args[i + 1];
    if (!allowed.includes(key) || !value || value.startsWith("--") || values.has(key) || value.length > 128)
      throw invalid();
    values.set(key, value);
  }
  return values;
}

function coverageFilters(args: string[]) {
  const opts = options(args, ["--year", "--circuit", "--field", "--name", "--edition-id", "--cursor"]);
  const circuit = opts.get("--circuit") ?? "atp",
    field = opts.get("--field") ?? "pbp";
  const year = opts.get("--year") ?? "",
    name = opts.get("--name");
  const editionId = opts.get("--edition-id"),
    cursor = opts.get("--cursor");
  if (
    !/^(19|20|21)\d{2}$/.test(year) ||
    !["atp", "challenger"].includes(circuit) ||
    !["pbp", "matchStats", "rally", "serveSpeed"].includes(field) ||
    (editionId && (name || !/^edt_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(editionId))) ||
    (name &&
      (!/^[A-Za-zÀ-ž0-9'’ .,+°^#&|()-]{1,96}$/.test(name) ||
        !/[a-zÀ-ž]/i.test(name) ||
        /\S{30}|\.\.|\.[a-z]{3,}\b/i.test(name))) ||
    (cursor && !/^[1-9]\d{0,5}\.[a-f0-9]{32}$/.test(cursor))
  )
    throw invalid();
  return {
    year: Number(year),
    circuit,
    field,
    ...(name && { name }),
    ...(editionId && { editionId }),
    ...(cursor && { cursor }),
  };
}

function nextPage(value: unknown): string {
  return value === null ? "" : "\nNext page with the same filters and --cursor " + text(value);
}
function formatPricing(v: Record<string, unknown>) {
  const products = object(v.products),
    api = object(products.api),
    files = object(products.files);
  const free = object(api.free),
    costs = object(files.prices);
  const lines = ["Free  " + count(free.priceUSD) + " USD  " + text(free.scope)];
  for (const plan of list(api.plans)) {
    if (plan.currency !== "USD") throw unavailable();
    lines.push(
      text(plan.name) +
        "  " +
        count(plan.priceUSD) +
        " USD per month  " +
        count(plan.requestsPerMonth) +
        " requests",
    );
  }
  if (files.period !== "one_time") throw unavailable();
  lines.push(
    "Parquet, one-time price per calendar month of data: " +
      count(costs.withoutTimestamps) +
      " USD without timestamps, " +
      count(costs.withTimestamps) +
      " USD with timestamps.",
  );
  lines.push("Prices do not guarantee availability. See https://datafortennis.com/pricing");
  return { data: { revision: v.revision, products }, text: lines.join("\n") };
}

export async function run(
  args: string[],
  send: typeof fetch = fetch,
  read: () => Promise<string> = stdinHeaders,
): Promise<{ data: Record<string, unknown>; text: string }> {
  if (args.filter((v) => v === "--json").length > 1) throw invalid();
  const [command, ...rest] = args.filter((v) => v !== "--json");
  if (command !== "coverage" && command !== "sample" && rest.length) throw invalid();
  if (command === "--help" || command === undefined) return { data: { help }, text: help };
  if (command === "--version") return { data: { version: SDK_VERSION }, text: SDK_VERSION };
  if (command === "usage") return usage(await read());

  const api = publicClient(send);
  switch (command) {
    case "pricing":
      return formatPricing(await api.catalog());
    case "doctor":
      return api.doctor();
    case "coverage": {
      const filters = coverageFilters(rest);
      const page = await api.rpc(filters);
      if (page.year !== filters.year || page.circuit !== filters.circuit || page.field !== filters.field)
        throw unavailable();
      const lines = [
        filters.circuit.toUpperCase() +
          " " +
          filters.year +
          " " +
          filters.field +
          " as of " +
          text(page.asOf),
        text(page.definition),
      ];
      const entries = list(page.editions);
      if (!entries.length) lines.push("No matching edition in the published snapshot.");
      for (const row of entries) {
        const ratio =
          row.numerator === null || row.denominator === null
            ? "unknown"
            : count(row.numerator) + "/" + count(row.denominator);
        lines.push(text(row.name) + "  " + ratio + " " + text(row.unit) + "  " + text(row.status));
      }
      return { data: { ...page, filters }, text: lines.join("\n") + nextPage(page.nextCursor) };
    }
    case "sample": {
      const cursor = options(rest, ["--cursor"]).get("--cursor");
      if (cursor && !/^points\.v1-[a-f0-9]{12}\.[1-9]\d{0,3}$/.test(cursor)) throw invalid();
      const page = await api.sandbox("points", cursor);
      const lines = ["Sandbox  " + text(page.version) + "  " + text(page.source)];
      for (const row of list(page.data)) lines.push(JSON.stringify(row));
      return { data: page, text: lines.join("\n") + nextPage(page.nextCursor) };
    }
    default:
      throw invalid();
  }
}
