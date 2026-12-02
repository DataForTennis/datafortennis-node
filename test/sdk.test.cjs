const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const {
  DataForTennis, Page, ProtocolError, RequestAbortedError,
  describeOperation, isOperationId, operations, resources,
} = require("../dist/cjs/index.js");

const release = "research-20260927-v1";
const edition = "edt_f431d1e9-bd98-4d7c-ace9-d34a795f7175";
const match = "mat_cfaabd98-37a1-4652-b1a3-8b26b5840b7e";
const otherMatch = "mat_000332ba-c92c-4d9c-8302-a49b3b203fa3";
const archiveMeta = { release_id: release, epoch: "36250", schema_version: "7", quality_version: "7" };
const freeMeta = { ...archiveMeta, onboarding: { edition_id: edition, quota_units_milli: "0" } };
const page = (cursor, limit = 20) => ({ limit, next_cursor: cursor });

function reply(data, { meta = archiveMeta, pagination = null, status = 200 } = {}) {
  return Response.json({ data, meta, page: pagination, error: null }, {
    status, headers: { "x-request-id": "dft-test-1", "x-operation-id": "dft-op-1" },
  });
}

function client(response) {
  const calls = [];
  const sdk = new DataForTennis({ apiKey: "sdk-test-key", maxRetries: 0, fetch: async (target, options) => {
    const request = new Request(target, options);
    calls.push(request);
    return response(request, calls.length);
  } });
  return { sdk, calls };
}

const query = request => new URL(request.url).searchParams;

test("the public resource map covers every canonical customer operation once", () => {
  const contract = JSON.parse(readFileSync(join(__dirname, "../contracts/openapi.json"), "utf8"));
  const expected = new Map(Object.entries(contract.paths)
    .filter(([path]) => !path.startsWith("/health/"))
    .flatMap(([path, item]) => Object.entries(item)
      .filter(([method]) => ["get", "post", "delete"].includes(method))
      .map(([method, op]) => [op.operationId, `${method.toUpperCase()} ${path}`])
    ));
  assert.equal(expected.size, 51);
  const named = Object.values(resources).flatMap(Object.values);
  assert.equal(named.length, 51);
  assert.equal(new Set(named).size, 51);
  assert.deepEqual(new Set(Object.keys(operations)), new Set(expected.keys()));
  const { sdk } = client(() => reply({}));
  for (const [group, methods] of Object.entries(resources)) {
    for (const [name, id] of Object.entries(methods)) {
      assert.equal(typeof sdk[group][name], "function");
      const description = describeOperation(id);
      assert.equal(`${description.method} ${description.path}`, expected.get(id));
      assert.equal(Object.isFrozen(description), true);
      assert.equal(Object.isFrozen(description.queryParameters), true);
    }
  }
});

test("agent operation IDs are recognized without accepting object or prototype keys", () => {
  assert.equal(isOperationId("listFreeTournamentMatches"), true);
  for (const id of ["doesNotExist", "constructor", "__proto__", null, ["listFreeTournamentMatches"]]) {
    assert.equal(isOperationId(id), false);
    assert.throws(() => describeOperation(id), /Unknown Data for Tennis operation/);
  }
});

test("Free metadata, named methods and generic dispatch preserve the same envelope", async () => {
  const { sdk, calls } = client(() => reply({
    edition_id: edition, name: "Wimbledon", season: 2025, census_matches: "302",
  }, { meta: freeMeta }));
  const named = await sdk.free.tournament();
  const generic = await sdk.request("getFreeTournament");
  assert.deepEqual(named, generic);
  assert.equal(named.data.census_matches, "302");
  assert.equal(named.meta.onboarding.quota_units_milli, "0");
  assert.equal(named.requestId, "dft-test-1");
  assert.equal(named.operationId, "dft-op-1");
  assert.deepEqual(calls.map(x => new URL(x.url).pathname), Array(2).fill("/onboarding/v1/tournament"));
  assert.equal(calls[0].headers.get("authorization"), "Bearer sdk-test-key");
  assert.equal(calls[0].headers.has("idempotency-key"), false);
});

test("a frozen Free sample accepts historical metadata without onboarding", async () => {
  const { sdk } = client(() => reply({ id: match }, { meta: archiveMeta }));
  assert.equal((await sdk.free.sampleMatch()).data.id, match);
});

test("a new Free response requires matching tournament metadata and zero quota", async () => {
  for (const [data, meta] of [
    [{ edition_id: edition }, archiveMeta],
    [{ edition_id: otherMatch }, freeMeta],
    [{ edition_id: edition }, { ...freeMeta, onboarding: { ...freeMeta.onboarding, quota_units_milli: "1" } }],
  ]) {
    const { sdk } = client(() => reply(data, { meta }));
    await assert.rejects(sdk.free.tournament(), ProtocolError);
  }
});

test("the public coverage route omits bearer and converts numeric convenience arguments", async () => {
  const { sdk, calls } = client(() => reply([{ family: "pbp", available: "10177" }]));
  const out = await sdk.coverage.summary({ release, season: 2025, category: "Challenger" });
  assert.equal(out.data[0].available, "10177");
  assert.equal(query(calls[0]).get("season"), "2025");
  assert.equal(query(calls[0]).get("release"), release);
  assert.equal(calls[0].headers.has("authorization"), false);
  assert.equal(calls[0].headers.has("idempotency-key"), false);
});

test("archive continuation pins release and page size and uses a fresh logical request key", async () => {
  const { sdk, calls } = client((_request, n) =>
    reply([{ id: n === 1 ? match : otherMatch }], { pagination: page(n === 1 ? "next-opaque" : null, 2) }));
  const first = await sdk.matches.list({ season: 2025, limit: 2, idempotencyKey: "logical-first-0001" });
  assert.ok(first instanceof Page);
  assert.equal(query(calls[0]).has("release"), false);
  assert.equal(calls[0].headers.get("idempotency-key"), "logical-first-0001");
  first.page.limit = 200;
  first.page.next_cursor = "caller-mutated";
  first.meta.release_id = "caller-mutated";
  const second = await first.nextPage();
  assert.equal(second.meta.release_id, release);
  assert.equal(query(calls[1]).get("release"), release);
  assert.equal(query(calls[1]).get("season"), "2025");
  assert.equal(query(calls[1]).get("cursor"), "next-opaque");
  assert.equal(query(calls[1]).get("limit"), "2");
  assert.ok(calls[1].headers.get("idempotency-key"));
  assert.notEqual(calls[1].headers.get("idempotency-key"), "logical-first-0001");
  assert.equal(await second.nextPage(), null);
  assert.equal(calls.length, 2);
});

test("early termination and maxRows avoid another request", async () => {
  const { sdk, calls } = client(() =>
    reply([{ id: match }, { id: otherMatch }], { meta: freeMeta, pagination: page("unused") }));
  const first = await sdk.free.matches();
  for await (const row of first) {
    assert.equal(row.id, match);
    break;
  }
  const ids = [];
  for await (const row of first.iterRows({ maxRows: 2, maxPages: 12 })) ids.push(row.id);
  assert.deepEqual(ids, [match, otherMatch]);
  assert.equal(calls.length, 1);
});

test("an empty intermediate page still follows a valid cursor", async () => {
  const { sdk, calls } = client((_request, n) => reply(n === 2 ? [] : [{ sequence: n }], {
    meta: freeMeta, pagination: page(n < 3 ? `next-${n}` : null),
  }));
  const first = await sdk.free.points({ matchId: match });
  const rows = [];
  for await (const row of first) rows.push(row.sequence);
  assert.deepEqual(rows, [1, 3]);
  assert.equal(calls.length, 3);
});

test("an elected maxPages bound includes the current page", async () => {
  const { sdk, calls } = client(() => reply([], { meta: freeMeta, pagination: page("unused") }));
  const first = await sdk.free.matches();
  const fetched = [];
  for await (const current of first.iterPages({ maxPages: 1 })) fetched.push(current);
  assert.deepEqual(fetched, [first]);
  assert.equal(calls.length, 1);
});

test("cursor cycles stop on the repeated cursor before another request", async () => {
  const { sdk, calls } = client((_request, n) =>
    reply([], { meta: freeMeta, pagination: page(n === 2 ? "two" : "one") }));
  const first = await sdk.free.matches();
  await assert.rejects(async () => {
    for await (const _ of first.iterRows()) assert.fail("fixture has no rows");
  }, ProtocolError);
  assert.equal(calls.length, 3);
});

test("an oversize server cursor fails before it can enter a continuation", async () => {
  const { sdk, calls } = client(() => reply([], { meta: freeMeta, pagination: page("x".repeat(801)) }));
  await assert.rejects(sdk.free.matches(), /cursor exceeds the operation limit/);
  assert.equal(calls.length, 1);
});

test("Free continuation rejects a changed edition even if the release stays the same", async () => {
  const { sdk } = client((_request, n) => reply([{ id: match }], {
    meta: n === 1 ? freeMeta : { ...freeMeta, onboarding: { ...freeMeta.onboarding, edition_id: "different-edition" } },
    pagination: page(n === 1 ? "next" : null),
  }));
  const first = await sdk.free.matches();
  await assert.rejects(first.nextPage(), /same snapshot/);
});

test("archive and change-feed pagination reject mixed snapshots", async (t) => {
  await t.test("explicit archive release", async () => {
    const { sdk } = client(() => reply([], { pagination: page(null) }));
    await assert.rejects(sdk.matches.list({ release: "another-release" }), /requested release/);
  });
  await t.test("moved epoch", async () => {
    const { sdk } = client((_request, n) => reply([], {
      meta: { ...archiveMeta, epoch: n === 1 ? "36250" : "36251" },
      pagination: page(n === 1 ? "next" : null),
    }));
    await assert.rejects((await sdk.matches.list()).nextPage(), /same snapshot/);
  });
  await t.test("inconsistent high water", async () => {
    const { sdk } = client(() => reply([], {
      meta: { ...archiveMeta, change_feed: { high_water: "36249" } }, pagination: page(null),
    }));
    await assert.rejects(sdk.research.changes({ since_epoch: "36240" }), /high water/);
  });
});

test("dynamic Live pages allow null filter and do not send an archive release", async () => {
  const { sdk, calls } = client((_request, n) => reply([], {
    meta: { scope: "observed_live", pagination: "dynamic" }, pagination: page(n === 1 ? "l2" : null),
  }));
  const first = await sdk.live.matches({ category: null, tour: "atp" });
  await first.nextPage();
  assert.equal(query(calls[0]).has("category"), false);
  assert.equal(query(calls[1]).get("tour"), "atp");
  assert.equal(query(calls[1]).has("release"), false);
});

test("batch continuations preserve original body and put the cursor only in JSON", async () => {
  const { sdk, calls } = client((_request, n) => reply([], { pagination: page(n === 1 ? "next" : null, 45) }));
  const body = { match_ids: [match] };
  const first = await sdk.research.batchPoints({ body });
  body.match_ids.push(otherMatch);
  await first.nextPage();
  assert.equal(calls[1].method, "POST");
  assert.equal(query(calls[1]).has("cursor"), false);
  assert.deepEqual(await calls[1].json(), { match_ids: [match], cursor: "next", limit: 45, release });
  assert.notEqual(calls[0].headers.get("idempotency-key"), calls[1].headers.get("idempotency-key"));
});

test("opaque decimal strings keep their precision and invalid args fail before fetch", async () => {
  const { sdk, calls } = client(() => reply([], {
    meta: { ...archiveMeta, change_feed: { high_water: "36250" } }, pagination: page(null),
  }));
  await sdk.research.changes({ since_epoch: "9007199254740993", limit: 3 });
  assert.equal(query(calls[0]).get("since_epoch"), "9007199254740993");
  assert.equal(query(calls[0]).get("limit"), "3");
  await assert.rejects(sdk.request("badOperation"), TypeError);
  await assert.rejects(sdk.matches.get({ matchId: "incorrect" }), TypeError);
  await assert.rejects(sdk.free.matches({ limit: 51 }), TypeError);
  await assert.rejects(sdk.free.matches({ release }), TypeError);
  await assert.rejects(sdk.research.changes({ since_epoch: 9007199254740993 }), TypeError);
  await assert.rejects(sdk.exports.create({ body: { family: "points", format: "ndjson", filters: {} } }), TypeError);
  await assert.rejects(sdk.research.batchPoints({ body: { match_ids: [match, match] } }), /Invalid body field/);
  await assert.rejects(sdk.live.streamTicket({ body: { origin: 1 } }), /Invalid parameter/);
  await assert.rejects(sdk.exports.preview({ body: { family: "points", format: "ndjson" } }), /Missing body field/);
  assert.equal(calls.length, 1);
});

test("a successful export create requires 202 and an explicitly supplied logical key", async () => {
  const body = { family: "points", format: "ndjson", filters: { match_ids: [match] } };
  const { sdk, calls } = client((_request, n) =>
    reply({ id: "exp_test" }, { meta: null, status: n === 1 ? 202 : 200 }));
  assert.equal((await sdk.exports.create({ body, idempotencyKey: "stable-key-123" })).status, 202);
  assert.equal(calls[0].headers.get("idempotency-key"), "stable-key-123");
  assert.deepEqual(await calls[0].json(), body);
  await assert.rejects(sdk.exports.create({ body, idempotencyKey: "stable-key-123" }), /success status/);
});

test("canceling a continuation does not send an additional request", async () => {
  const { sdk, calls } = client(() => reply([], { meta: freeMeta, pagination: page("next") }));
  const first = await sdk.free.matches();
  const controller = new AbortController();
  const pages = first.iterPages({ signal: controller.signal });
  await pages.next();
  controller.abort();
  await assert.rejects(pages.next(), RequestAbortedError);
  await assert.rejects(first.nextPage({ signal: controller.signal }), RequestAbortedError);
  assert.equal(calls.length, 1);
});

test("concurrent requests share a client and keep cancellation and request keys independent", async () => {
  const { sdk, calls } = client((request) => {
    const season = Number(query(request).get("season"));
    if (season === 2025) {
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      });
    }
    return reply([{ season }], { pagination: page(null) });
  });
  const controller = new AbortController();
  const cancelled = assert.rejects(sdk.matches.list({ season: 2025, signal: controller.signal }), RequestAbortedError);
  const seasons = Array.from({ length: 12 }, (_, index) => 2010 + index);
  const results = Promise.all(seasons.map(season => sdk.matches.list({ season })));
  controller.abort();
  await cancelled;
  assert.deepEqual((await results).map(result => result.data[0].season), seasons);
  const keys = calls.map(call => call.headers.get("idempotency-key"));
  assert.equal(keys.length, 13);
  assert.ok(keys.every(Boolean));
  assert.equal(new Set(keys).size, keys.length);
});
