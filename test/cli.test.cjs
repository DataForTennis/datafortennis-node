"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { resolve } = require("node:path");
const { run } = require("../dist/cjs/cli-main.js");
const { version } = require("../package.json");

const cli = (...args) =>
  spawnSync(process.execPath, [resolve(__dirname, "../dist/cjs/cli.js"), ...args], {
    env: {},
    input: "",
    timeout: 5000,
    encoding: "utf8",
  });
const offline = async () => {
  throw Error("offline");
};
const execute = (args, fetch = offline, headers = "") => run(args, fetch, async () => headers);
const site = "https://datafortennis.com";
const endpoint = "https://mcp.datafortennis.com/mcp";
const catalog = {
  schemaVersion: 1,
  revision: "v1-test",
  links: { productMcp: endpoint },
  products: {
    api: {
      plans: [{ name: "Starter", priceUSD: 39, currency: "USD", requestsPerMonth: 100000 }],
      free: { name: "Free", priceUSD: 0, scope: "limited" },
    },
    trial: { offered: false },
    files: { prices: { withTimestamps: 50, withoutTimestamps: 30 }, period: "one_time" },
  },
};
function rpc(data) {
  return Response.json({ jsonrpc: "2.0", id: 1, result: data });
}

test("offline entry point, JSON diagnostics and exit codes", () => {
  assert.equal(cli("--version").stdout.trim(), version);
  assert.match(cli("--help").stdout, /coverage --year/);
  assert.equal(JSON.parse(cli("--version", "--json").stdout).version, version);
  const bad = cli("usage", "--api-key", "redacted-value", "--json");
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, "");
  assert.equal(JSON.parse(bad.stderr).code, 2);
  assert.doesNotMatch(bad.stderr, /redacted-value/);
  assert.match(cli("usage").stdout, /console.datafortennis.com\/\?view=usage/);
});

test("rejects ambiguous inputs before I/O", async () => {
  let calls = 0;
  for (const argv of [
    ["coverage"],
    ["coverage", "--year", "2025", "--year", "2024"],
    ["coverage", "--year", "20XX"],
    ["coverage", "--year", "2024", "--circuit", "wta"],
    ["coverage", "--year", "2025", "--field", "url"],
    ["coverage", "--year", "2025", "--name", "x.example"],
    ["sample", "--cursor", "../../"],
    ["pricing", "--json", "--json"],
    ["sample", "--url", "https://invalid.invalid"],
    ["doctor", "--verbose"],
  ]) {
    await assert.rejects(
      execute(argv, async () => {
        calls++;
      }),
      { code: 2 },
    );
  }
  assert.equal(calls, 0);
});

test("coverage requests only a filtered public MCP tool, never a private endpoint", async () => {
  const mock = async (url, opts) => {
    assert.equal(url, endpoint);
    assert.equal(opts.redirect, "error");
    assert.equal(opts.credentials, "omit");
    assert.equal(new Headers(opts.headers).has("authorization"), false);
    const msg = JSON.parse(opts.body);
    assert.equal(msg.method, "tools/call");
    assert.equal(msg.params.name, "check_coverage");
    const filters = msg.params.arguments;
    assert.deepEqual(filters, { circuit: "atp", field: "pbp", year: 2025, name: "Wimbledon" });
    return rpc({
      structuredContent: {
        ...filters,
        asOf: "2026-12-29",
        unit: "matches",
        definition: "Observed",
        editions: [
          { name: "Wimbledon", numerator: 165, denominator: 239, status: "partial", unit: "matches" },
        ],
        nextCursor: "2." + "a".repeat(32),
      },
    });
  };
  const args = ["coverage", "--year", "2025", "--name", "Wimbledon"];
  const output = await execute(args, mock);
  assert.match(output.text, /165\/239/);
  assert.equal(output.data.filters.circuit, "atp");
  assert.equal(output.data.nextCursor, "2." + "a".repeat(32));
  await assert.rejects(
    execute(args, async () => rpc({ isError: true })),
    { code: 2 },
  );
  await assert.rejects(
    execute(args, async () => Response.json({ jsonrpc: "2.0", id: 2, result: {} })),
    { code: 5 },
  );
});

test("sample follows only explicit cursors and fails closed on wrong environment", async () => {
  const cursor = "points.v1-b014d82faee3.3";
  const page = {
    environment: "sandbox",
    billable: false,
    version: "v1-b014d82faee3",
    source: site + "/samples/points-with-timestamps.parquet",
    data: [{ sequence: 236 }],
    nextCursor: null,
  };
  const out = await execute(["sample", "--cursor", cursor], async (url, opts) => {
    assert.equal(url, site + "/api/sandbox/v1/points?cursor=" + cursor);
    assert.equal(opts.credentials, "omit");
    return Response.json(page);
  });
  assert.equal(out.data.data[0].sequence, 236);
  assert.match(out.text, /sandbox/i);
  for (const obj of [
    { ...page, environment: "production" },
    { ...page, billable: true },
  ]) {
    await assert.rejects(
      execute(["sample"], async () => Response.json(obj)),
      { code: 5 },
    );
  }
});

test("pricing distinguishes the periods and surfaces failures without echoing a body", async () => {
  const output = await execute(["pricing", "--json"], async (url) => {
    assert.equal(url, site + "/api/agent-catalog");
    return Response.json(catalog);
  });
  assert.equal(output.data.revision, catalog.revision);
  assert.match(output.text, /39 USD.*month/i);
  assert.match(output.text, /one.time/i);
  for (const [status, code] of [
    [400, 2],
    [401, 3],
    [403, 3],
    [429, 4],
    [502, 5],
  ]) {
    await assert.rejects(
      execute(["pricing"], async () => new Response("untrusted", { status })),
      (e) => e.code === code && !e.message.includes("untrusted"),
    );
  }
  await assert.rejects(execute(["pricing"]), { code: 5 });
  await assert.rejects(
    execute(["pricing"], async () => Response.json({})),
    { code: 5 },
  );
  await assert.rejects(
    execute(["pricing"], async () => Response.json({ ...catalog, extra: "x".repeat(600000) })),
    { code: 5 },
  );
});

test("doctor checks the catalog, ARD, matching server, public tools and sandbox", async () => {
  const mock = async (url, options) => {
    if (url.endsWith("/api/agent-catalog")) return Response.json(catalog);
    if (url.endsWith("/.well-known/ard.json"))
      return Response.json({
        entries: [
          {
            identifier: "urn:air:datafortennis.com:server:product",
            url: site + "/agents/product-mcp.json",
          },
        ],
      });
    if (url.endsWith("/agents/product-mcp.json"))
      return Response.json({
        name: "com.datafortennis/product",
        remotes: [{ type: "streamable-http", url: endpoint }],
      });
    if (url === endpoint) {
      assert.equal(JSON.parse(options.body).method, "tools/list");
      return rpc({ tools: [{ name: "check_coverage" }, { name: "get_pricing" }] });
    }
    if (url.endsWith("/api/sandbox/v1/manifest"))
      return Response.json({ environment: "sandbox", billable: false, version: "v1-test" });
    throw Error("unknown host");
  };
  assert.match((await execute(["doctor"], mock)).text, /sandbox/i);
  await assert.rejects(
    execute(["doctor"], async (url, opts) =>
      url.endsWith("/manifest") ? new Response(null, { status: 404 }) : mock(url, opts),
    ),
    { code: 5 },
  );
});

test("usage accepts only numeric quota fields, drops unrelated and malformed headers", async () => {
  const raw =
    "Authorization: Bearer never-output\r\nSet-Cookie: session=redacted\r\nRateLimit-Policy: burst;q=10;w=1, period;q=200\r\nRateLimit: burst;a=9, period;a=0\r\nRetry-After: 3\r\n";
  const { data, text } = await execute(["usage"], offline, raw);
  assert.deepEqual(data.policies, [
    { name: "burst", q: 10, w: 1, a: 9 },
    { name: "period", q: 200, a: 0 },
  ]);
  assert.equal(data.retryAfterSeconds, 3);
  assert.doesNotMatch(JSON.stringify({ data, text }), /never-output|redacted|Cookie/i);
  assert.deepEqual((await execute(["usage"], offline, "RateLimit: period;a=0")).data.policies, [
    { name: "period", a: 0 },
  ]);
  for (const s of [
    "RateLimit: period;a=secret",
    "RateLimit: burst;a=-7",
    "RateLimit-Policy: burst;q=3\nRateLimit: burst;a=4",
    "Retry-After: bad",
    "x".repeat(65537),
  ]) {
    await assert.rejects(execute(["usage"], offline, s), { code: 2 });
  }
});

test("usage rejects header-like body content and multiple responses", async () => {
  const first = "HTTP/1.1 200 OK\r\nRateLimit-Policy: burst;q=10;w=1\r\n\r\n";
  assert.deepEqual((await execute(["usage"], offline, first)).data.policies, [{ name: "burst", q: 10, w: 1 }]);
  for (const tail of ["RateLimit: burst;a=9\r\n", "HTTP/1.1 429 Rate Limited\nRetry-After: 3\n", "body"]) {
    await assert.rejects(execute(["usage"], offline, first + tail), { code: 2 });
  }
});

test("usage rejects oversized stdin and never echoes private fields", () => {
  for (const [input, code] of [
    ["Authorization: Bearer never-output\r\nRetry-After: 6\r\n", 0],
    ["never-output".repeat(4000), 2],
  ]) {
    const r = spawnSync(process.execPath, [resolve(__dirname, "../dist/cjs/cli.js"), "usage", "--json"], {
      input,
      encoding: "utf8",
      timeout: 5000,
      env: {},
    });
    assert.equal(r.status, code);
    assert.doesNotMatch(r.stdout + r.stderr, /never-output/);
    if (!code) assert.equal(JSON.parse(r.stdout).retryAfterSeconds, 6);
  }
});

test("doctor identifies the failing step without reflecting arbitrary discovery URLs", async () => {
  const calls = [];
  await assert.rejects(
    execute(["doctor"], async (url) => {
      calls.push(url);
      if (url.endsWith("/api/agent-catalog")) return Response.json(catalog);
      return Response.json({
        entries: [
          { identifier: "urn:air:datafortennis.com:server:product", url: "https://other.invalid/private" },
        ],
      });
    }),
    (e) => e.code === 5 && /discovery/i.test(e.message) && !/other.invalid/.test(e.message),
  );
  assert.equal(calls.length, 2);
});
