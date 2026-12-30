# Data for Tennis for Node.js

Read matches, point-by-point records and statistics through the Data for Tennis REST API. The SDK provides typed methods for all 51 customer operations in OpenAPI 1.12.2. It supports Node.js 22 and later with zero runtime dependencies. [API guide](https://docs.datafortennis.com/start-here/quickstart)

## Install

```sh
npm install datafortennis
```

Use `import { DataForTennis } from "datafortennis"` in ESM or `const { DataForTennis } = require("datafortennis")` in CommonJS.

## Check a tournament without an API key

The CLI in version 0.2.0 reads the public site, product MCP and sandbox. After installing this package in your project, run the local executable.

```sh
./node_modules/.bin/datafortennis coverage --year 2025 --name Wimbledon --json
./node_modules/.bin/datafortennis sample
./node_modules/.bin/datafortennis pricing
./node_modules/.bin/datafortennis doctor
```

`coverage` defaults to ATP singles and `pbp`. Set `--circuit challenger` or use `--field matchStats`, `--field rally` or `--field serveSpeed`. Match statistics and point-by-point coverage count matches. Rally and serve speed count point records. Check the denominator and date before comparing events. Pass `--edition-id` instead of `--name` for an exact match. For another page, repeat the same filters and add `--cursor` with the returned `nextCursor`. The sample command uses its own cursor.

`pricing` separates monthly plans from one-time archive prices. `doctor` checks public discovery, the product server and sandbox. A failed check identifies the first service to inspect. `usage` reads one response header block from stdin, up to 16 KiB, and prints recognized quota and retry fields. With an empty input or a terminal, it returns the console link. No command reads credentials, creates an order or consumes an account allowance.

```sh
printf '%s\n' 'RateLimit-Policy: burst;q=10;w=1' 'RateLimit: burst;a=9' | ./node_modules/.bin/datafortennis usage --json
```

Add `--json` to emit one JSON result on stdout. Errors go to stderr. Exit codes are 0 for success, 2 for invalid input, 3 for denied access, 4 for rate limits and 5 for service or response failures. `--help` and `--version` work offline. Read the [agent guide](https://docs.datafortennis.com/start-here/agents) for setup and the [skill](./skills/datafortennis/SKILL.md) for a repeatable workflow.

## Read public coverage

Anyone can query aggregate coverage by release, category and season.

```ts
import { DataForTennis } from "datafortennis";

const tennis = new DataForTennis();
const overview = await tennis.coverage.summary({
  release: "research-challenger-20261007-v1",
  category: "Challenger",
  season: 2025,
});
console.log(overview.data.find((row) => row.family === "pbp"));
```

Keep the release ID and epoch with your results. Values such as counts, epochs and exact metric values can be decimal strings. The SDK preserves these strings and nullable fields as returned by the API.

## Read Wimbledon 2025 with a Free key

Create a managed key in the Console and set `DATAFORTENNIS_API_KEY` in your server or terminal's secret environment. In Next.js, use the SDK from server-side code such as a route handler or Server Component. [Account Console](https://console.datafortennis.com)

```ts
import { DataForTennis } from "datafortennis";

const tennis = new DataForTennis();
const tournament = await tennis.free.tournament();
console.log(tournament.data.name, tournament.data.season, tournament.data.census_matches);

const first = await tennis.free.matches({ limit: 50 });
for await (const match of first.iterRows({ maxRows: 10, maxPages: 2 })) {
  console.log(match.id, match.score?.display);
}

const match = first.data[0];
if (match) {
  const points = await tennis.free.points({ matchId: match.id, limit: 20 });
  console.log(points.data.length, "points on the first page");
}
```

The Free edition returns 302 Wimbledon 2025 matches at the verified release epoch. A Free key returns `404 MATCH_NOT_FOUND` for details, points and statistics outside that edition. Paid archive reads require an active plan. [Access and limits](https://docs.datafortennis.com/start-here/authentication-and-limits)

## Control pagination

- Read `.data` for the fetched page. Call `await page.nextPage()` for one more request. It returns `null` at the end.
- Use `.iterPages({ maxPages, signal })` for whole pages or `.iterRows({ maxRows, maxPages, signal })` for individual rows. Both start with the fetched page. A short or empty page can still have a continuation.
- Reuse a client for connection pooling. Apply iteration bounds when running jobs and tools. Each extra page is a separate API request and can consume allowance.
- Archive continuations keep the release and epoch pinned. Free continuations also keep the edition pinned. Live collections can change while you page through them.
- Save larger counters such as `since_epoch` and `score_revision` as decimal strings. Fields such as `limit`, `season`, `set` and `side` accept safe integral numbers where the API represents the query value as a string.

| Resource | Typical methods |
|---|---|
| `free`, `coverage`, `releases` | Read a Free edition, check coverage, choose an archive release |
| `players`, `tournaments`, `editions`, `draws`, `datasets` | Find and inspect catalogue entities |
| `matches` | List matches and read points, statistics, coverage and enrichment |
| `research` | Compare players, resolve identities, batch points and page through changes |
| `exports` | Preview an export, create or cancel a job and stream a file |
| `live`, `predictions` | Read Live REST, request a stream ticket and inspect prediction records |

Use the separately maintained Live V2 client for WebSocket subscriptions and reconnection. [Live V2 client](https://github.com/DataForTennis/live-client)

## Call the SDK from an agent or tool

Use `isOperationId(value)` to recognize an operation name received from JSON and `describeOperation(id)` to inspect its HTTP method, parameters, authentication and effect. `operations` and `resources` export the full read-only catalogue. The package's `datafortennis/openapi.json` subpath contains the complete API specification for tool schema generation.

```ts
import { DataForTennis, describeOperation, type OperationInput } from "datafortennis";

const tennis = new DataForTennis({ timeoutMs: 8_000, maxRetries: 1 });
const catalogEntry = describeOperation("listFreeTournamentMatches");
if (catalogEntry.effect !== "read") throw new Error("This tool only reads data");

const args = { limit: 10 } satisfies OperationInput<"listFreeTournamentMatches">;
const page = await tennis.request("listFreeTournamentMatches", args);
const nextCursor = page.page?.next_cursor ?? null;
console.log({ matches: page.data, nextCursor, requestId: page.requestId });
```

For a tool with a narrow purpose, expose only the operations it needs. Keep the key in the server process, apply request and page bounds locally, and return a small selection of fields to the caller. The bundled JSON schema can be imported with `module: "NodeNext"` and `resolveJsonModule: true` in TypeScript.

```ts
import contract from "datafortennis/openapi.json" with { type: "json" };
```

## Handle errors and timeouts

```ts
import { APIError, DataForTennis } from "datafortennis";

const tennis = new DataForTennis();
try {
  const sample = await tennis.free.sampleMatch({ signal: AbortSignal.timeout(5_000) });
  console.log(sample.data.id);
} catch (error) {
  if (error instanceof APIError) {
    console.error(error.status, error.code, error.requestId, error.retryAfterMs);
  } else {
    throw error;
  }
}
```

Expect separate errors for authentication, authorization, quota, rate limits, protocol failures and cancellation. The error includes the API request ID when available. `410 CURSOR_EXPIRED` means the request should restart at the first page. Wait for the specified interval after a rate limit and check allowance after a quota failure.

The default request deadline is 10 seconds. The SDK retries transient failures for public GETs and GETs that accept an idempotency key. A retried request keeps the same key. Every subsequent page uses a fresh key when the operation supports one. For `exports.create`, pass a stable `idempotencyKey` and reuse it with the same body if you need to repeat the request after a lost response. The caller controls retries for writes, authenticated reads that lack idempotency support and streaming downloads.

`DATAFORTENNIS_API_KEY` is read automatically for `https://api.datafortennis.com`. A custom `baseUrl` uses a separately supplied `apiKey`. Set `apiKey: null` to explicitly create an anonymous client.

## Stream an export

Read a completed job to get its file ID and SHA-256. For Data for Tennis exports, the strong ETag is the SHA-256 enclosed in double quotes. This function streams the first kilobyte to a new file with backpressure.

```ts
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { DataForTennis } from "datafortennis";

const tennis = new DataForTennis();

export async function saveExportHead(exportId: string, outputPath: string) {
  const { data: job } = await tennis.exports.get({ exportId });
  const entry = job.manifest?.files[0];
  if (job.state !== "ready" || !entry || entry.bytes === "0") {
    throw new Error("This export has no ready bytes to download");
  }

  const file = await tennis.exports.download({
    exportId,
    fileId: entry.id,
    ifMatch: `"${entry.sha256}"`,
    range: "bytes=0-1023",
  });
  try {
    await pipeline(file.body, createWriteStream(outputPath, { flags: "wx" }));
  } finally {
    await file.close();
  }
}
```

The request deadline covers the response headers. Pass an `AbortSignal` to limit the time spent reading the body as well. When reading only part of the stream, release its reader and call `.close()`.

## Verify or regenerate

```sh
npm ci
npm run check:contract
npm test
npm run check:pack
```

The contract snapshot is byte-for-byte identical to the backend source pinned in `contracts/source.json`. To regenerate the checked-in types and operation catalogue after updating the pin, run `node scripts/generate-contract.mjs`.

## License

The SDK is released under the [MIT License](./LICENSE).
