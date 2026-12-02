"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const contract = require("../contracts/openapi.json");
const { DataForTennis, Page } = require("../dist/cjs/index.js");

// These public names follow the documented resource API, independently of the generated catalogue.
const namedMethods = {
  free: {
    sampleMatch: "getOnboardingMatch",
    tournament: "getFreeTournament",
    matches: "listFreeTournamentMatches",
    match: "getFreeTournamentMatch",
    points: "listFreeTournamentPoints",
    stats: "listFreeTournamentStats",
  },
  releases: { list: "listReleases", get: "getRelease" },
  datasets: { list: "listDatasets" },
  players: { list: "listPlayers", get: "getPlayer", matches: "listPlayerMatches" },
  tournaments: { list: "listTournaments", get: "getTournament" },
  editions: { list: "listEditions", get: "getEdition" },
  draws: { list: "listDraws", get: "getDraw" },
  matches: {
    list: "listMatches",
    get: "getMatch",
    points: "listPoints",
    stats: "listStats",
    coverage: "getMatchCoverage",
    rally: "listRally",
    strokes: "listStrokes",
    timeEvidence: "listTimeEvidence",
  },
  coverage: { get: "getCoverage", summary: "getCoverageSummary" },
  research: {
    h2h: "getH2h",
    metrics: "listMetrics",
    playerSeason: "getPlayerSeason",
    changes: "listChanges",
    resolve: "resolveIdentity",
    batchPoints: "batchPoints",
  },
  exports: {
    preview: "previewExport",
    create: "createExport",
    get: "getExport",
    cancel: "cancelExport",
    download: "downloadExport",
  },
  predictions: {
    matches: "listPredictionMatches",
    current: "getPrediction",
    history: "listPredictionHistory",
    get: "getPredictionRecord",
  },
  live: {
    matches: "listLiveMatches",
    match: "getLiveMatch",
    points: "listLivePoints",
    statusHistory: "listLiveStatusHistory",
    streamTicket: "createStreamTicket",
    prediction: "getLivePrediction",
    predictions: "listLivePredictionHistory",
    predictionRecord: "getLivePredictionRecord",
  },
};

const apiKey = "fixture.contract-test";
const baseUrl = "https://sdk-fixture.example.test";
const uuid = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const match = `mat_${uuid(1)}`;
const secondMatch = `mat_${uuid(2)}`;
const player = `ply_${uuid(3)}`;
const otherPlayer = `ply_${uuid(4)}`;
const tournament = `trn_${uuid(5)}`;
const edition = `edt_${uuid(6)}`;
const draw = `drw_${uuid(7)}`;
const exportId = `exp_${uuid(8)}`;
const release = "sdk-contract-fixture";
const epoch = "9007199254740994";
// No signed cursor or real credentials are needed to verify serialization.
const cursor = "fixture+cursor/==";
const range = "bytes=4-6";
const ifMatch = `"${"d".repeat(64)}"`;
const parameters = {
  matchId: match,
  playerId: player,
  tournamentId: tournament,
  editionId: edition,
  drawId: draw,
  releaseId: release,
  predictionId: `prd_${uuid(9)}`,
  exportId,
  fileId: `fil_${uuid(10)}`,
  id: player,
  player,
  tournament,
  draw,
  edition,
  release,
  cursor,
  limit: 3,
  season: 2025,
  date_from: "2025-01-01",
  date_to: "2025-01-20",
  side1: player,
  side2: otherPlayer,
  q: "Player + Club",
  country: "USA",
  category: "Challenger",
  circuit: "ATP",
  status: "finished",
  metric: "aces",
  set: 1,
  side: 2,
  scope: "set",
  point_id: `pnt_${uuid(11)}`,
  score_revision: "9007199254740993",
  since_epoch: "9007199254740993",
};

const requestHeaders = {
  "Idempotency-Key": ["idempotencyKey", "fixture-logical-request"],
  Range: ["range", range],
  "If-Match": ["ifMatch", ifMatch],
};

const exportInput = {
  release,
  family: "points",
  format: "ndjson",
  filters: { season: 2025, discipline: "singles", match_ids: [match] },
  max_rows: 25,
  max_bytes: 4096,
};
const requestBodies = {
  previewExport: exportInput,
  createExport: { ...exportInput, family: "stats", format: "parquet" },
  resolveIdentity: {
    release,
    items: [
      { namespace: "atp", entity: "player", external_id: "A123", scope: { discipline: "singles" } },
      {
        namespace: "archive-match",
        entity: "match",
        external_id: "fixture:1",
        scope: { discipline: "singles", season: 2025, event: "fixture" },
      },
    ],
  },
  batchPoints: { release, cursor, limit: 3, match_ids: [match, secondMatch] },
  createStreamTicket: {
    match_ids: [match, secondMatch],
    include_predictions: false,
    origin: "https://fixture-client.example.test",
    tours: ["atp"],
    genders: ["men"],
    categories: ["Challenger"],
  },
};

function localSchema(schema) {
  return schema.$ref
    ? schema.$ref.slice(2).split("/").reduce((object, key) => object[key], contract)
    : schema;
}

function requestFixture(operation, template, fullDownload) {
  const options = {};
  const query = {};
  const headers = {};
  const body = requestBodies[operation.operationId];
  let pathname = template;
  for (const { in: location, name, schema } of operation.parameters ?? []) {
    if (location === "header") {
      assert.ok(Object.hasOwn(requestHeaders, name), `Missing ${name} header fixture`);
      // Exercise 200 and 206 separately through the same download method.
      if (fullDownload) continue;
      const [optionName, value] = requestHeaders[name];
      options[optionName] = value;
      headers[name] = value;
      continue;
    }
    const value = parameters[name] ?? schema.enum?.[0];
    assert.notEqual(value, undefined, `Missing ${name} parameter fixture`);
    if (schema.pattern) assert.match(String(value), new RegExp(schema.pattern));
    if (schema.enum) assert.ok(schema.enum.includes(value), `Invalid fixture value for ${name}`);
    options[name] = value;
    if (location === "path") {
      pathname = pathname.replace(`{${name}}`, value);
    } else {
      assert.equal(location, "query");
      query[name] = String(value);
    }
  }
  assert.equal(Boolean(body), Boolean(operation.requestBody));
  if (body) options.body = structuredClone(body);
  assert.doesNotMatch(pathname, /[{}]/);
  return { options, pathname, query, headers, body };
}

const responseHeaders = { "X-Request-Id": "fixture-request", "X-Operation-Id": uuid(12) };
const releaseMeta = { release_id: release, epoch, schema_version: "7", quality_version: "7" };
const dataExamples = {
  getOnboardingMatch: { id: match },
  getFreeTournament: { edition_id: edition, name: "Fixture tournament", season: 2025, census_matches: "2" },
  getFreeTournamentMatch: { id: match },
  getMatch: { id: match },
  getRelease: { id: release, epoch },
  createExport: { id: exportId, accepted: true, release_id: release, epoch, created_at: "2025-01-01T00:00:00Z" },
  createStreamTicket: {
    endpoint: "wss://fixture-stream.example.test",
    version: "2.0",
    ticket: "fixture-ticket",
    expires_at: "2025-01-01T00:01:00Z",
    renew_after_seconds: 30,
  },
};

function jsonResponse(operation, response, query, paginated) {
  const envelope = localSchema(response.content["application/json"].schema);
  const dataSchema = localSchema(envelope.properties.data);
  const data = dataSchema.type === "array" ? [] : dataExamples[operation.operationId] ?? {};
  const id = operation.operationId;
  let meta = { ...releaseMeta, availability: null };
  if (id.includes("FreeTournament")) {
    meta = { ...releaseMeta, onboarding: { edition_id: edition, quota_units_milli: "0" } };
  } else if (id === "getOnboardingMatch") {
    meta = releaseMeta;
  } else if (id === "getCoverageSummary") {
    meta = {
      ...releaseMeta,
      cutoff: "2025-01-21",
      definition: "category-coverage/1",
      census_scope: "named_release",
      season: Number(query.season),
      discipline: query.discipline,
      category: query.category,
    };
  } else if (id === "listChanges") {
    meta.change_feed = {
      definition: "canonical-changes/1", high_water: epoch, retention_floor: "1",
      scanned: 0, last_scanned: null, resync: "Fetch a named release",
    };
  } else if (id.includes("PredictionHistory")) {
    meta = { scope: "prediction_history", pagination: "dynamic", retention_days: 180 };
  } else if (["listLiveMatches", "listLivePoints", "listLiveStatusHistory"].includes(id)) {
    meta = { scope: "observed_live", pagination: "dynamic" };
  } else if (!localSchema(envelope.properties.meta).properties || id === "listReleases") {
    meta = null;
  }
  if (query.date_from) {
    meta.calendar = { precision: "day", unknown_dates_excluded: true, complete_calendar: false };
  }
  // The backend returns a null page for datasets despite accepting query pagination fields.
  const page = paginated && id !== "listDatasets" ? { limit: 3, next_cursor: null } : null;
  return { data, meta, page, error: null };
}

async function exercise(group, name, route, fullDownload = false) {
  const { operation, method, template } = route;
  const expected = requestFixture(operation, template, fullDownload);
  const pageRequested = Object.hasOwn(expected.query, "cursor")
    || Object.hasOwn(expected.body ?? {}, "cursor");
  const successStatuses = Object.keys(operation.responses).filter((code) => /^2\d\d$/.test(code));
  const status = Number(expected.headers.Range ? "206" : successStatuses[0]);
  const response = localSchema(operation.responses[status]);
  const binary = !Object.hasOwn(response.content, "application/json");
  const received = [];
  const json = binary ? undefined : jsonResponse(operation, response, expected.query, pageRequested);
  const headers = new Headers(responseHeaders);
  const bytes = binary ? (fullDownload ? "abcdefg" : "efg") : undefined;
  if (binary) {
    headers.set("Content-Type", "application/x-ndjson");
    headers.set("Content-Length", String(bytes.length));
    headers.set("ETag", ifMatch);
    if (!fullDownload) headers.set("Content-Range", "bytes 4-6/7");
  }
  const sdk = new DataForTennis({
    apiKey,
    baseUrl,
    maxRetries: 0,
    fetch: async (target, init) => {
      received.push(new Request(target, init));
      return binary ? new Response(bytes, { status, headers }) : Response.json(json, { status, headers });
    },
  });
  const result = await sdk[group][name](expected.options);
  assert.equal(received.length, 1);
  const [request] = received;
  const url = new URL(request.url);
  assert.equal(request.method, method);
  assert.equal(url.origin, baseUrl);
  assert.equal(url.pathname, expected.pathname);
  assert.deepEqual(Object.fromEntries(url.searchParams), expected.query);
  assert.equal(url.searchParams.size, Object.keys(expected.query).length);
  const protectedRoute = (operation.security ?? contract.security ?? []).length > 0;
  assert.equal(request.headers.get("Authorization"), protectedRoute ? `Bearer ${apiKey}` : null);
  for (const key of Object.keys(requestHeaders)) {
    assert.equal(request.headers.get(key), expected.headers[key] ?? null, key);
  }
  if (expected.body) {
    assert.equal(request.headers.get("Content-Type"), "application/json");
    assert.deepEqual(await request.json(), expected.body);
  } else {
    assert.equal(request.body, null);
  }
  assert.equal(result.status, status);
  assert.equal(result.requestId, responseHeaders["X-Request-Id"]);
  assert.equal(result.operationId, responseHeaders["X-Operation-Id"]);
  if (binary) {
    try {
      assert.equal(result.etag, ifMatch);
      assert.equal(result.contentRange, fullDownload ? undefined : "bytes 4-6/7");
      assert.equal(await new Response(result.body).text(), bytes);
    } finally {
      await result.close();
    }
  } else {
    assert.equal(result instanceof Page, pageRequested);
    assert.deepEqual(result.data, json.data);
    assert.deepEqual(result.meta, json.meta);
    assert.deepEqual(result.page, json.page);
    assert.equal(result.error, null);
  }
}

test("the named SDK methods send the requests documented in the pinned OpenAPI contract", async (t) => {
  const routes = new Map(
    Object.entries(contract.paths)
      .filter(([path]) => path !== "/health/live" && path !== "/health/ready")
      .flatMap(([template, path]) => Object.entries(path)
        .filter(([method]) => ["get", "post", "delete"].includes(method))
        .map(([method, operation]) => [operation.operationId, {
          method: method.toUpperCase(), template, operation,
        }])),
  );
  const ids = Object.values(namedMethods).flatMap(Object.values);
  assert.equal(ids.length, 51);
  assert.deepEqual(ids.sort(), [...routes.keys()].sort());
  for (const [group, methods] of Object.entries(namedMethods)) {
    for (const [name, id] of Object.entries(methods)) {
      await t.test(`${group}.${name}`, () => exercise(group, name, routes.get(id)));
    }
  }
  await t.test("exports.download without a range", () =>
    exercise("exports", "download", routes.get("downloadExport"), true),
  );
});
