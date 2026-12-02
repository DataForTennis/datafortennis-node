import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { APIError, DataForTennis, SDK_VERSION } from "datafortennis";

const free = process.argv[2] === "--free";
if (process.argv.length > 2 && !free) throw new Error("Usage: node scripts/smoke-public.mjs [--free]");
const tennis = new DataForTennis({ timeoutMs: 12_000, maxRetries: 1 });
let stage = "coverage";
const evidence = { sdk: SDK_VERSION, node: process.version };

function scope(value, expected, { legacy = false } = {}) {
  assert.equal(value.meta.release_id, expected.release);
  assert.equal(value.meta.epoch, expected.epoch);
  if (!legacy || value.meta.onboarding) {
    assert.equal(value.meta.onboarding.edition_id, expected.edition);
    assert.equal(value.meta.onboarding.quota_units_milli, "0");
  }
}

async function denied(run, status, code) {
  await assert.rejects(run, (error) =>
    error instanceof APIError && error.status === status && error.code === code);
}

try {
  const coverage = await tennis.coverage.summary({
    release: "research-challenger-20261007-v1",
    category: "Challenger",
    season: 2025,
  });
  assert.equal(coverage.status, 200);
  assert.equal(coverage.meta.release_id, "research-challenger-20261007-v1");
  const pbp = coverage.data.find(row => row.family === "pbp");
  assert.equal(pbp?.census, "10302");
  assert.equal(pbp?.available, "10177");
  evidence.coverage = { status: 200, rowCount: coverage.data.length };

  if (free) {
    const expected = {
      release: "research-20260927-v1",
      epoch: "36250",
      edition: "edt_f431d1e9-bd98-4d7c-ace9-d34a795f7175",
      outside: "mat_000332ba-c92c-4d9c-8302-a49b3b203fa3",
      digest: "b843fa6277b53b77147d51fda8fce48ca0af964a947a53576dba0265ad346dcf",
    };
    stage = "free-tournament";
    const tournament = await tennis.request("getFreeTournament");
    scope(tournament, expected);
    assert.equal(tournament.data.name, "Wimbledon");
    assert.equal(tournament.data.season, 2025);
    assert.equal(tournament.data.edition_id, expected.edition);
    assert.equal(tournament.data.census_matches, "302");

    stage = "free-pages";
    const first = await tennis.free.matches({ limit: 50 });
    const ids = [];
    let pages = 0;
    for await (const page of first.iterPages({ maxPages: 12 })) {
      scope(page, expected);
      assert.equal(page.page?.limit, 50);
      assert.ok(page.data.length <= 50);
      pages++;
      for (const match of page.data) {
        assert.match(match.id, /^mat_[0-9a-f-]{36}$/);
        assert.equal(match.edition.id, expected.edition);
        ids.push(match.id);
      }
    }
    assert.equal(ids.length, 302);
    assert.equal(pages, 7);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(createHash("sha256").update(ids.sort().join("\n") + "\n").digest("hex"), expected.digest);

    stage = "free-match";
    const sample = await tennis.free.sampleMatch();
    scope(sample, expected, { legacy: true });
    const matchId = sample.data.id;
    assert.ok(ids.includes(matchId));
    const detail = await tennis.free.match({ matchId });
    scope(detail, expected);
    assert.equal(detail.data.id, matchId);
    assert.equal(detail.data.edition.id, expected.edition);
    const points = await tennis.free.points({ matchId, limit: 50 });
    scope(points, expected);
    let pointCount = 0;
    let previousSequence = -Infinity;
    for await (const point of points.iterRows({ maxPages: 10 })) {
      assert.ok(Number.isInteger(point.sequence) && point.sequence > previousSequence);
      previousSequence = point.sequence;
      pointCount++;
    }
    assert.equal(pointCount, 238);
    const stats = await tennis.free.stats({ matchId, limit: 50 });
    scope(stats, expected);
    assert.equal(stats.status, 200);

    stage = "free-boundaries";
    for (const method of [tennis.free.match, tennis.free.points, tennis.free.stats]) {
      await denied(() => method({ matchId: expected.outside }), 404, "MATCH_NOT_FOUND");
    }
    await denied(() => tennis.matches.list({ limit: 1 }), 403, "PLAN_REQUIRED");
    await denied(() => tennis.matches.get({ matchId, release: expected.release }), 403, "PLAN_REQUIRED");
    evidence.free = { matches: ids.length, pages, pointCount, statsFirstPage: stats.data.length,
      outside404: 3, paid403: 2, memberSha256: expected.digest };
  }
  console.log(JSON.stringify({ ...evidence, status: "PASS" }));
} catch (error) {
  if (error instanceof APIError) {
    console.error(JSON.stringify({ stage, status: error.status, code: error.code, requestId: error.requestId }));
  } else {
    console.error(JSON.stringify({ stage, error: error?.name ?? "Error" }));
  }
  process.exitCode = 1;
}
