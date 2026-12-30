import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import openapiTS, { astToString } from "openapi-typescript";

const root = new URL("../", import.meta.url);
const backendRepository = "DataForTennis/apitennis-API-backend";
const backendPath = "contracts/openapi.yaml";
const healthRoutes = new Set(["/health/live", "/health/ready"]);
const httpMethods = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const sdkMethods = {
  players: { list: "listPlayers", get: "getPlayer", matches: "listPlayerMatches" },
  tournaments: { list: "listTournaments", get: "getTournament" },
  editions: { list: "listEditions", get: "getEdition" },
  draws: { list: "listDraws", get: "getDraw" },
  datasets: { list: "listDatasets" },
  releases: { list: "listReleases", get: "getRelease" },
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
  free: {
    sampleMatch: "getOnboardingMatch",
    tournament: "getFreeTournament",
    matches: "listFreeTournamentMatches",
    match: "getFreeTournamentMatch",
    points: "listFreeTournamentPoints",
    stats: "listFreeTournamentStats",
  },
};

const postAndDeleteEffects = {
  previewExport: "read",
  resolveIdentity: "read",
  batchPoints: "read",
  createExport: "write",
  cancelExport: "write",
  createStreamTicket: "write",
};

async function loadContract() {
  const [pin, raw] = await Promise.all([
    readFile(new URL("contracts/source.json", root), "utf8"),
    readFile(new URL("contracts/openapi.json", root)),
  ]);
  const source = JSON.parse(pin);
  if (
    source.repository !== backendRepository ||
    source.path !== backendPath ||
    typeof source.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(source.commit) ||
    typeof source.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(source.sha256) ||
    typeof source.version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(source.version)
  ) {
    throw new Error("contracts/source.json must name the backend repository, path, full commit, version, and SHA-256");
  }
  const digest = createHash("sha256").update(raw).digest("hex");
  if (digest !== source.sha256) {
    throw new Error(`contracts/openapi.json SHA-256 mismatch (expected ${source.sha256}, found ${digest})`);
  }
  const contract = JSON.parse(raw.toString("utf8"));
  if (contract.info.version !== source.version) {
    throw new Error("OpenAPI info.version differs from contracts/source.json");
  }
  assertLocalReferences(contract);
  return { contract, source };
}

function assertLocalReferences(value) {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Object.hasOwn(value, "$ref") && (
    typeof value.$ref !== "string" || !value.$ref.startsWith("#/")
  )) {
    throw new Error("Generate from a self-contained OpenAPI snapshot with local references");
  }
  for (const field of Object.values(value)) {
    assertLocalReferences(field);
  }
}

function resolve(contract, schema) {
  if (!schema?.$ref) {
    return schema;
  }
  const target = schema.$ref.slice(2).split("/").reduce((object, token) => {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!object || !Object.hasOwn(object, key)) {
      throw new Error(`Unresolved reference ${schema.$ref}`);
    }
    return object[key];
  }, contract);
  return target;
}

function fieldDescriptor(name, required, schema) {
  if (!["string", "integer", "number", "boolean", "array", "object"].includes(schema?.type)) {
    throw new Error(`Unsupported field schema for ${name}`);
  }
  const field = { name, required: required === true, type: schema.type };
  for (const key of [
    "enum", "minimum", "maximum", "minLength", "maxLength", "pattern",
    "minItems", "maxItems", "uniqueItems", "default", "nullable",
  ]) {
    if (Object.hasOwn(schema, key)) {
      field[key] = schema[key];
    }
  }
  return field;
}

function collectParameters(contract, path, pathItem, operation) {
  const parameters = new Map();
  for (const item of [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])]) {
    const parameter = resolve(contract, item);
    if (!["path", "query", "header"].includes(parameter.in)) {
      throw new Error(`Unsupported ${parameter.in} parameter at ${path}`);
    }
    parameters.set(`${parameter.in}:${parameter.name}`, parameter);
  }
  const grouped = { path: [], query: [], header: [] };
  for (const { name, required, in: location, schema } of parameters.values()) {
    const definition = resolve(contract, schema);
    if (!["string", "integer", "number", "boolean"].includes(definition?.type)) {
      throw new Error(`Unsupported serialization for ${location} parameter ${name} at ${path}`);
    }
    grouped[location].push(fieldDescriptor(name, required, definition));
  }
  const routeParameters = [...path.matchAll(/\{([^}]+)\}/g)].map(([, name]) => name);
  if (
    routeParameters.length !== grouped.path.length ||
    !routeParameters.every((name) =>
      grouped.path.some((parameter) => parameter.name === name && parameter.required),
    )
  ) {
    throw new Error(`Path template does not match required parameters at ${path}`);
  }
  return grouped;
}

function collectBody(contract, operation) {
  if (!operation.requestBody) {
    return [];
  }
  const body = resolve(contract, operation.requestBody);
  const schema = resolve(contract, body.content["application/json"]?.schema);
  if (!body.required || schema?.type !== "object" || !schema.properties) {
    throw new Error(`Unsupported request body for ${operation.operationId}`);
  }
  return Object.entries(schema.properties).map(([name, property]) =>
    fieldDescriptor(name, schema.required?.includes(name), resolve(contract, property)),
  );
}

function collectResponse(contract, operation) {
  const successes = Object.entries(operation.responses).filter(([code]) => /^2\d\d$/.test(code));
  const shapes = new Set();
  for (const [, response] of successes) {
    const { content } = resolve(contract, response);
    const schema = resolve(contract, content?.["application/json"]?.schema);
    const dataType = resolve(contract, schema?.properties?.data)?.type;
    if (
      schema?.type === "object" &&
      ["data", "meta", "page", "error"].every((key) => schema.required?.includes(key)) &&
      ["object", "array"].includes(dataType)
    ) {
      shapes.add(dataType);
    } else if (content && Object.keys(content).length > 0 && Object.values(content).every(({ schema: entry }) =>
      entry?.type === "string" && entry.format === "binary",
    )) {
      shapes.add("download");
    } else {
      throw new Error(`Unsupported success response for ${operation.operationId}`);
    }
  }
  if (shapes.size !== 1) {
    throw new Error(`Expected one success response shape for ${operation.operationId}`);
  }
  return {
    result: [...shapes][0],
    acceptedStatuses: successes.map(([code]) => Number(code)).sort((a, b) => a - b),
  };
}

function paginationFor(id, route, cursorParameters) {
  if (!cursorParameters.some(({ name }) => name === "cursor")) {
    return "none";
  }
  if (route.startsWith("/onboarding/v1/tournament/")) {
    return "free";
  }
  if (id === "listChanges") {
    return "changes";
  }
  if (cursorParameters.some(({ name }) => name === "release")) {
    return "archive";
  }
  if (id === "listReleases") {
    return "plain";
  }
  if (route.startsWith("/v2/live/") || id === "listPredictionMatches" || id === "listPredictionHistory") {
    return "live";
  }
  throw new Error(`Unclassified pagination for ${id}`);
}

function describeOperation(contract, route, pathItem, method, operation) {
  const id = operation.operationId;
  const params = collectParameters(contract, route, pathItem, operation);
  const bodyProperties = collectBody(contract, operation);
  const { result, acceptedStatuses } = collectResponse(contract, operation);
  const bodyCursor = bodyProperties.some(({ name }) => name === "cursor");
  const pagination = paginationFor(id, route, bodyCursor ? bodyProperties : params.query);
  const idempotencyKey = params.header.find(({ name }) => name === "Idempotency-Key");
  const effect = method === "get"
    ? (result === "download" ? "stream" : "read")
    : postAndDeleteEffects[id];
  const security = operation.security ?? contract.security;
  if (!Array.isArray(security) || (security.length > 0 && (
    security.some((rule) => Object.keys(rule).length === 0) ||
    !security.some((rule) => Object.hasOwn(rule, "PrivateKey"))
  ))) {
    throw new Error(`Unsupported direct API authentication for ${id}`);
  }
  if (!effect || typeof operation.summary !== "string" || !operation.summary) {
    throw new Error(`Expected an operation effect and summary for ${id}`);
  }
  if (pagination !== "none" && result !== "array") {
    throw new Error(`Expected paginated array data for ${id}`);
  }
  return {
    method: method.toUpperCase(),
    path: route,
    auth: security.length === 0 ? "none" : "required",
    effect,
    idempotency: idempotencyKey ? (idempotencyKey.required ? "required" : "optional") : "none",
    result,
    pagination,
    cursor: pagination === "none" ? "none" : (bodyCursor ? "body" : "query"),
    pathParameters: params.path,
    queryParameters: params.query,
    headerParameters: params.header,
    hasBody: Boolean(operation.requestBody),
    bodyProperties,
    acceptedStatuses,
    summary: operation.summary,
  };
}

function buildCatalogue(contract) {
  const operations = Object.create(null);
  for (const [route, pathItem] of Object.entries(contract.paths)) {
    for (const method of httpMethods) {
      const operation = pathItem[method];
      if (!operation) {
        continue;
      }
      const id = operation.operationId;
      if (!id || Object.hasOwn(operations, id) || !["get", "post", "delete"].includes(method)) {
        throw new Error(`Unsupported or duplicate operation ${id} (${method.toUpperCase()} ${route})`);
      }
      operations[id] = describeOperation(contract, route, pathItem, method, operation);
    }
  }
  const exposed = Object.values(sdkMethods).flatMap(Object.values);
  const unique = new Set(exposed);
  const missing = exposed.filter((id) => !Object.hasOwn(operations, id));
  const unmapped = Object.keys(operations).filter((id) => !unique.has(id));
  if (unique.size !== exposed.length || missing.length || unmapped.length) {
    throw new Error(`Resource mapping drift (duplicates: ${exposed.length - unique.size}, missing: ${missing.join(", ")}, unmapped: ${unmapped.join(", ")})`);
  }
  const anonymous = Object.keys(operations).filter((id) => operations[id].auth === "none");
  if (anonymous.length !== 1 || anonymous[0] !== "getCoverageSummary") {
    throw new Error("Expected coverage summary to be the only anonymous customer operation");
  }
  return operations;
}

function generateCatalogue(operations, banner) {
  return `${banner}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const field of Object.values(value)) {
      deepFreeze(field);
    }
    Object.freeze(value);
  }
  return value;
}

export const operations = deepFreeze(${JSON.stringify(operations, null, 2)} as const);

export type OperationId = keyof typeof operations;

export const resources = deepFreeze(${JSON.stringify(sdkMethods, null, 2)} as const satisfies
  Readonly<Record<string, Readonly<Record<string, OperationId>>>>);

export type ResourceName = keyof typeof resources;
`;
}

// openapi-typescript 7 treats every referenced response header as required.
// Expand only these local references in the generator input. Keep the public
// contract byte-identical to the backend and preserve explicit required flags.
function withHeaderRequirements(contract) {
  const input = structuredClone(contract);
  const expand = (responses) => {
    for (const response of Object.values(responses ?? {})) {
      for (const [name, header] of Object.entries(response.headers ?? {})) {
        if (!header.$ref) continue;
        const key = /^#\/components\/headers\/([a-zA-Z0-9._-]+)$/.exec(header.$ref)?.[1];
        if (!key || !Object.hasOwn(input.components.headers ?? {}, key)) {
          throw new Error("Unresolved response header: " + name);
        }
        response.headers[name] = input.components.headers[key];
      }
    }
  };
  expand(input.components.responses);
  for (const path of Object.values(input.paths)) {
    for (const method of httpMethods) expand(path[method]?.responses);
  }
  return input;
}

async function run() {
  const args = process.argv.slice(2);
  const isCheck = args.length === 1 && args[0] === "--check";
  if (args.length > 0 && !isCheck) {
    throw new Error("Usage: node scripts/generate-contract.mjs [--check]");
  }
  const { contract, source } = await loadContract();
  const customerContract = {
    ...contract,
    paths: Object.fromEntries(
      Object.entries(contract.paths).filter(([path]) => !healthRoutes.has(path)),
    ),
  };
  const operations = buildCatalogue(customerContract);
  const ast = await openapiTS(withHeaderRequirements(customerContract), {
    defaultNonNullable: false,
    emptyObjectsUnknown: true,
  });
  const banner = [
    "// Generated by scripts/generate-contract.mjs.",
    `// ${source.repository} ${source.commit} ${source.path}`,
    `// OpenAPI contract ${source.version}, SHA-256 ${source.sha256}`,
  ].join("\n");
  const outputs = {
    "src/generated/openapi.ts": `${banner}\n\n${astToString(ast)}`,
    "src/generated/catalogue.ts": generateCatalogue(operations, banner),
  };
  if (isCheck) {
    const drift = [];
    for (const [path, content] of Object.entries(outputs)) {
      const actual = await readFile(new URL(path, root), "utf8").catch((error) => {
        if (error.code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
      if (actual !== content) {
        drift.push(path);
      }
    }
    if (drift.length > 0) {
      throw new Error(`Generated contract drift in ${drift.join(", ")}. Run node scripts/generate-contract.mjs`);
    }
  } else {
    await mkdir(new URL("src/generated/", root), { recursive: true });
    await Promise.all(Object.entries(outputs).map(([path, content]) =>
      writeFile(new URL(path, root), content),
    ));
  }
  console.log(`${isCheck ? "Verified" : "Generated"} ${Object.keys(operations).length} customer operations from OpenAPI ${source.version}.`);
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
