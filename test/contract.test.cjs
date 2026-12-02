"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");

function generate(cwd, ...args) {
  const result = spawnSync(process.execPath, ["scripts/generate-contract.mjs", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function copyGenerationInputs(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "datafortennis-contract-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  for (const directory of ["scripts", "contracts", "src/generated"]) {
    fs.cpSync(path.join(root, directory), path.join(cwd, directory), { recursive: true });
  }
  fs.symlinkSync(path.join(root, "node_modules"), path.join(cwd, "node_modules"), "junction");
  return cwd;
}

test("the checked-in types and catalogue match the pinned contract", () => {
  const result = generate(root, "--check");
  assert.equal(result.status, 0, result.stderr);
});

test("contract check rejects a changed snapshot", (t) => {
  const cwd = copyGenerationInputs(t);
  fs.appendFileSync(path.join(cwd, "contracts/openapi.json"), "\n");
  const result = generate(cwd, "--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHA-256 mismatch/);
});

test("contract check reports generated drift without writing files", (t) => {
  const cwd = copyGenerationInputs(t);
  const catalogue = path.join(cwd, "src/generated/catalogue.ts");
  const original = fs.readFileSync(catalogue, "utf8");
  const stale = original + "\n// stale catalogue\n";
  fs.writeFileSync(catalogue, stale);
  const result = generate(cwd, "--check");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /src\/generated\/catalogue\.ts/);
  assert.equal(fs.readFileSync(catalogue, "utf8"), stale);
  const regenerated = generate(cwd);
  assert.equal(regenerated.status, 0, regenerated.stderr);
  assert.equal(fs.readFileSync(catalogue, "utf8"), original);
});

test("all 51 customer operations are exposed exactly once with canonical parameters", () => {
  const { operations, resources } = require("../dist/cjs/generated/catalogue.js");
  const spec = require("../contracts/openapi.json");
  const exposed = Object.values(resources).flatMap(Object.values);
  const canonical = Object.entries(spec.paths)
    .filter(([route]) => route !== "/health/live" && route !== "/health/ready")
    .flatMap(([route, item]) =>
      Object.entries(item).map(([method, operation]) => ({ route, method, operation })),
    );
  assert.equal(exposed.length, 51);
  assert.deepEqual(exposed.sort(), canonical.map(({ operation }) => operation.operationId).sort());
  for (const { route, method, operation } of canonical) {
    const descriptor = operations[operation.operationId];
    assert.equal(descriptor.method, method.toUpperCase());
    assert.equal(descriptor.path, route);
    for (const [location, key] of [
      ["path", "pathParameters"],
      ["query", "queryParameters"],
      ["header", "headerParameters"],
    ]) {
      const expected = (operation.parameters ?? [])
        .filter((parameter) => parameter.in === location)
        .map(({ name, required, schema }) => [name, Boolean(required), schema.type]);
      assert.deepEqual(
        descriptor[key].map(({ name, required, type }) => [name, required, type]),
        expected,
        operation.operationId,
      );
    }
  }
});

test("the operation catalogue protects routing and classifies exceptional requests", () => {
  const { operations, resources } = require("../dist/cjs/generated/catalogue.js");
  assert.deepEqual(
    Object.keys(operations).filter((id) => operations[id].auth === "none"),
    ["getCoverageSummary"],
  );
  assert.equal(operations.createExport.idempotency, "required");
  assert.equal(operations.createExport.effect, "write");
  assert.equal(operations.cancelExport.effect, "write");
  assert.equal(operations.createStreamTicket.effect, "write");
  assert.equal(operations.previewExport.effect, "read");
  assert.equal(operations.batchPoints.cursor, "body");
  assert.equal(operations.listReleases.pagination, "plain");
  assert.equal(operations.downloadExport.effect, "stream");
  assert.deepEqual(operations.downloadExport.acceptedStatuses, [200, 206]);
  assert.throws(() => { operations.createExport.auth = "none"; }, TypeError);
  assert.throws(() => { operations.getH2h.queryParameters[1].enum.push("fixture"); }, TypeError);
  assert.throws(() => { resources.exports.create = "getCoverageSummary"; }, TypeError);
});
