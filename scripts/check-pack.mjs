import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, "Run this check via npm run check:pack");
const compiler = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("node_modules/typescript/bin/tsc", root));

const consumer = await mkdtemp(join(tmpdir(), "datafortennis-pack-"));
try {
  const [pack] = JSON.parse(execFileSync(process.execPath, [
    npmCli, "pack", "--json", "--foreground-scripts=false", "--pack-destination", consumer,
  ], { cwd: root, encoding: "utf8" }));
  const files = pack.files.map(({ path }) => path);
  for (const required of [
    "LICENSE",
    "README.md",
    "skills/datafortennis/SKILL.md",
    "package.json",
    "dist/cjs/index.js",
    "dist/cjs/cli.js",
    "dist/cjs/index.d.ts",
    "dist/cjs/package.json",
    "dist/index.mjs",
    "dist/index.d.mts",
    "dist/openapi.json",
  ]) {
    assert.ok(files.includes(required), `Missing from tarball: ${required}`);
  }
  for (const path of files) {
    assert.match(path, /^(?:LICENSE|README\.md|skills\/datafortennis\/SKILL\.md|package\.json|dist\/openapi\.json|dist\/index\.(?:mjs|d\.mts)|dist\/cjs\/(?:package\.json|.+\.(?:js|d\.ts)))$/);
  }

  await writeFile(join(consumer, "package.json"), '{"private":true,"type":"module"}\n');
  execFileSync(process.execPath, [
    npmCli, "install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-package-lock", "--omit=dev", join(consumer, pack.filename),
  ], { cwd: consumer, stdio: "inherit" });
  const installed = await readdir(join(consumer, "node_modules"));
  assert.deepEqual(installed.filter((path) => path !== ".package-lock.json" && path !== ".bin"), ["datafortennis"]);
  const command = join(consumer, "node_modules", ".bin", "datafortennis");
  assert.equal(execFileSync(command, ["--version"], {encoding:"utf8"}).trim(), pack.version);
  assert.match(execFileSync(command, ["--help"], {encoding:"utf8"}), /coverage --year/);

  const packageRoot = join(consumer, "node_modules", "datafortennis");
  const installedManifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  assert.equal(installedManifest.license, "MIT");
  assert.deepEqual(await readFile(join(packageRoot, "LICENSE")), await readFile(new URL("LICENSE", root)));

  const readme = await readFile(join(packageRoot, "README.md"), "utf8");
  const examples = Object.fromEntries(
    [...readme.matchAll(/^```ts\r?\n([\s\S]*?)^```\r?$/gm)]
      .map(([, code], index) => [`readme-example-${index + 1}.mts`, code]),
  );
  assert.ok(Object.keys(examples).length > 0, "Expected TypeScript examples in the installed README");

  const contract = JSON.parse(await readFile(new URL("contracts/source.json", root), "utf8"));
  const contents = {
    "consumer.cjs": `
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { DataForTennis } = require("datafortennis");
assert.equal(typeof DataForTennis, "function");

const contractPath = require.resolve("datafortennis/openapi.json");
assert.equal(require.cache[contractPath], undefined);
const digest = createHash("sha256").update(readFileSync(contractPath)).digest("hex");
assert.equal(digest, ${JSON.stringify(contract.sha256)});
`,
    "consumer.mjs": `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { DataForTennis } from "datafortennis";
import * as sdk from "datafortennis";
import contract from "datafortennis/openapi.json" with { type: "json" };

const commonjs = createRequire(import.meta.url)("datafortennis");
assert.equal(DataForTennis, commonjs.DataForTennis);
assert.deepEqual(Object.keys(sdk).sort(), Object.keys(commonjs).sort());
for (const name of Object.keys(sdk)) assert.equal(sdk[name], commonjs[name]);
assert.equal(sdk.SDK_VERSION, ${JSON.stringify(pack.version)});
assert.equal(contract.info.version, ${JSON.stringify(contract.version)});
`,
    "consumer.cts": `
import sdk = require("datafortennis");
const options: sdk.ClientOptions = { apiKey: "pack-check" };
const client: sdk.DataForTennis = new sdk.DataForTennis(options);
void client;
`,
    "consumer.mts": `
import { DataForTennis, type ClientOptions, type OperationInput, type OperationResult, type OpenAPIComponents } from "datafortennis";
type BusyHeaders = OpenAPIComponents["responses"]["FreeRateLimited"]["headers"];
const busy: BusyHeaders = { "Retry-After": 1 };
const exhausted: BusyHeaders = { "Retry-After": 3, RateLimit: "period;a=0" };
// @ts-expect-error All 429 responses in this contract require a retry delay.
const noRetry: BusyHeaders = { RateLimit: "period;a=0" };
// @ts-expect-error An available quota is serialized as a field value, not a number.
const invalidUsage: BusyHeaders = { "Retry-After": 2, RateLimit: 12 };
import contract from "datafortennis/openapi.json" with { type: "json" };
import sdk = require("datafortennis");
const Client: typeof sdk.DataForTennis = DataForTennis;
const options: ClientOptions = { apiKey: "pack-check" };
const client: DataForTennis = new Client(options);
const contractVersion: string = contract.info.version;

const matchId = "mat_12345678-9abc-4def-8123-456789abcdef";
const matches = await client.free.matches({ limit: 2 });
const discipline: "singles" | "doubles" | undefined = matches.data[0]?.discipline;
const pointsInput = { matchId, limit: 2 } satisfies OperationInput<"listFreeTournamentPoints">;
const points: OperationResult<"listFreeTournamentPoints"> =
  await client.request("listFreeTournamentPoints", pointsInput);
const quota: "0" = points.meta.onboarding.quota_units_milli;
const sequence: number | undefined = points.data[0]?.sequence;

const batch = await client.research.batchPoints({ body: { match_ids: [matchId] } });
const batchMatchId: string | undefined = batch.data[0]?.match_id;
const file = await client.exports.download({
  exportId: "exp_fixture", fileId: "fil_fixture", range: "bytes=0-9", ifMatch: '"fixture"',
});
const status: 200 | 206 = file.status;
const stream: ReadableStream<Uint8Array> = file.body;
const body = { family: "points", format: "ndjson", filters: {} } as const;
const created = await client.exports.create({ body, idempotencyKey: "pack-check-key" });
const accepted: true = created.data.accepted;

// @ts-expect-error Free points require a canonical match ID.
await client.free.points({ limit: 2 });
// @ts-expect-error The Free match list does not accept a release filter.
await client.free.matches({ release: "release-id" });
// @ts-expect-error Batch input requires string match IDs.
await client.research.batchPoints({ body: { match_ids: [1] } });
// @ts-expect-error Range is a string request header.
await client.exports.download({ exportId: "exp_fixture", fileId: "fil_fixture", range: 0 });
// @ts-expect-error Export creation requires an explicit idempotency key.
await client.exports.create({ body });

void [contractVersion, discipline, quota, sequence, batchMatchId, status, stream, accepted];
`,
  };
  await Promise.all(
    Object.entries({ ...contents, ...examples }).map(([name, text]) => writeFile(join(consumer, name), text)),
  );
  for (const entry of ["consumer.cjs", "consumer.mjs"]) {
    execFileSync(process.execPath, [entry], { cwd: consumer, stdio: "inherit" });
  }

  const compilerOptions = {
    target: "ES2022",
    module: "NodeNext",
    noEmit: true,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    resolveJsonModule: true,
    verbatimModuleSyntax: true,
  };
  const sdkConsumers = ["consumer.cts", "consumer.mts"];
  const configs = {
    "tsconfig.dom.json": {
      compilerOptions: { ...compilerOptions, lib: ["ES2022", "DOM", "DOM.Iterable"], types: [] },
      files: sdkConsumers,
    },
    "tsconfig.node.json": {
      compilerOptions: {
        ...compilerOptions,
        lib: ["ES2022"],
        typeRoots: [fileURLToPath(new URL("node_modules/@types/", root))],
        types: ["node"],
      },
      files: [...sdkConsumers, ...Object.keys(examples)],
    },
  };
  for (const [name, config] of Object.entries(configs)) {
    await writeFile(join(consumer, name), JSON.stringify(config));
    execFileSync(process.execPath, [compiler, "--project", name], { cwd: consumer, stdio: "inherit" });
  }

  console.log(`Verified ${pack.filename} in isolated CommonJS and ESM consumers, including ${Object.keys(examples).length} README examples.`);
} finally {
  await rm(consumer, { recursive: true, force: true });
}
